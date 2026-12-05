import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	ContainerSecurityManager,
	containerSecurityDir,
	ensureContainerSecurityRuntime,
	parseScopeEntry,
	recordConsoleFileWrite,
	stopContainerSecurityRuntime,
	validateContainerSecurityConfig,
	watchContainerName,
	writeContainerSecurityConfig,
} from "../src/container-security.ts";
import { handleContainerSecurityApi } from "../src/container-security-api.ts";
import type { ContainerSample, ProcessRecord } from "../src/container-security-reconcile.ts";
import { CONTAINER_SECURITY_SENSOR } from "../src/container-security-sensor.ts";
import type { ContainerSecurityAlert } from "../src/container-security-types.ts";
import { recordConsoleExec } from "../src/docker.ts";
import { buildContainerSecurityNotification } from "../src/notify.ts";
import { addProject, removeProject, stopProject } from "../src/projects.ts";
import { type FakeDocker, installFakeDocker } from "./fake-docker.ts";

let root: string;
let agentDir: string;
let workDir: string;
let dockerLog: string;
let fakeDocker: FakeDocker;
let server: Server | undefined;
let manager: ContainerSecurityManager | undefined;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sentinel-cs-test-"));
	agentDir = join(root, "agent");
	workDir = join(root, "work");
	dockerLog = join(root, "docker.log");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(workDir, { recursive: true });
	fakeDocker = installFakeDocker(root, workDir, dockerLog);
});

afterEach(async () => {
	manager?.dispose();
	manager = undefined;
	if (server?.listening) {
		await new Promise<void>((resolve) => server?.close(() => resolve()));
	}
	server = undefined;
	fakeDocker.restore();
	vi.restoreAllMocks();
	rmSync(root, { recursive: true, force: true });
});

function makeRecord(
	overrides: Partial<ProcessRecord> & { hostPid: number; start: number; pid: number },
): ProcessRecord {
	return {
		ppidHost: 1,
		ppidStart: 10,
		comm: "sleep",
		argv: ["sleep", "infinity"],
		words: ["infinity"],
		commands: [{ w: "sleep", a: ["infinity"] }],
		tokens: {},
		exe: "/usr/bin/sleep",
		exeDeleted: false,
		exeId: "1:100:1",
		cwd: "/work",
		uid: 0,
		markers: {},
		script: null,
		scriptId: null,
		firstSeenAt: 1_000_000,
		state: "S",
		stdio: [],
		sockets: [],
		...overrides,
	};
}

function makeSample(
	seq: number,
	sampledAt: number,
	processes: ProcessRecord[],
	extra: Partial<ContainerSample> = {},
): ContainerSample {
	return {
		version: 1,
		seq,
		sampledAt,
		trigger: "timer",
		bootId: "boot-1",
		target: "container-id-1",
		processes,
		ended: [],
		journal: [],
		listeners: [],
		connectionsAdded: 0,
		evidence: {},
		durationMs: 5,
		sensor: { pid: 99, fastTickMs: 1000, journalSize: processes.length },
		...extra,
	};
}

describe("config validation and scope parsing", () => {
	test("validates bounds and rejects unknown rules or invalid allowlist entries", () => {
		const valid = validateContainerSecurityConfig({
			enabled: true,
			intervalSeconds: 30,
			slowIntervalSeconds: 120,
			disabledRules: ["gray_child"],
			allowlist: {
				executables: ["/usr/local/bin/tool"],
				addresses: ["10.0.0.0/8", "192.0.2.5"],
				domains: ["Example.COM"],
			},
			scopeAddresses: ["https://target.example:8443/app", "10.1.2.3"],
		});
		expect(valid.allowlist.domains).toEqual(["example.com"]);
		expect(() => validateContainerSecurityConfig({ intervalSeconds: 2 })).toThrow("5–86400");
		expect(() => validateContainerSecurityConfig({ slowIntervalSeconds: 10 })).toThrow("30–604800");
		expect(() => validateContainerSecurityConfig({ disabledRules: ["not_a_rule"] })).toThrow("未知规则");
		expect(() => validateContainerSecurityConfig({ allowlist: { executables: ["relative/bin"] } })).toThrow(
			"以 / 开头",
		);
		expect(() => validateContainerSecurityConfig({ allowlist: { addresses: ["not-an-ip"] } })).toThrow("格式无效");
	});

	test("parses IPs, CIDRs, URLs, host:port and IPv6 target strings", () => {
		expect(parseScopeEntry("10.0.0.1")).toEqual({ address: "10.0.0.1" });
		expect(parseScopeEntry("10.0.0.0/24")).toEqual({ address: "10.0.0.0/24" });
		expect(parseScopeEntry("https://app.example.com:8443/login")).toEqual({ host: "app.example.com" });
		expect(parseScopeEntry("api.example.com:443")).toEqual({ host: "api.example.com" });
		expect(parseScopeEntry("[2001:db8::1]:443")).toEqual({ address: "2001:db8::1" });
		expect(parseScopeEntry("not a host")).toEqual({});
	});
});

describe("sidecar container lifecycle", () => {
	test("starts watch sidecar with required flags, skips duplicate runs, and cleans up on stop/remove", async () => {
		const added = await addProject(agentDir, { name: "Watch Project" });
		const project = added.project;
		expect(project).toBeDefined();
		if (!project) return;

		writeContainerSecurityConfig(agentDir, project.id, {
			enabled: true,
			intervalSeconds: 20,
			slowIntervalSeconds: 300,
			disabledRules: [],
			allowlist: { executables: [], addresses: [], domains: [] },
			scopeAddresses: [],
			aiEnabled: true,
			aiAutoKill: true,
			aiAlertThreshold: 0.4,
			aiKillThreshold: 0.8,
			aiInspectionSeconds: 900,
		});

		const first = await ensureContainerSecurityRuntime(agentDir, project);
		expect(first).toEqual({ running: true });

		const logLines = readFileSync(dockerLog, "utf8").trim().split("\n");
		const watchRun = logLines.find((line) => line.includes(`--name ${watchContainerName(project.id)}`));
		expect(watchRun).toBeDefined();
		expect(watchRun).toContain("--pid host");
		expect(watchRun).toContain("--network none");
		expect(watchRun).toContain("--cap-drop ALL");
		expect(watchRun).toContain("--cap-add SYS_PTRACE");
		expect(watchRun).toContain("--cap-add DAC_READ_SEARCH");
		// A process may only signal one of its own user without it: the collector ends an implant started as another user.
		expect(watchRun).toContain("--cap-add KILL");
		expect(watchRun).toContain("--security-opt apparmor=unconfined");
		expect(watchRun).toContain("--cgroupns=host");
		expect(watchRun).toContain("sentinel.watch.owner=");
		expect(watchRun).toContain("sentinel.watch.hash=");

		const dataDir = join(containerSecurityDir(agentDir, project.id), "data");
		expect(JSON.parse(readFileSync(join(dataDir, "target.json"), "utf8"))).toEqual({
			containerId: project.container,
		});
		expect(JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8"))).toEqual({
			intervalSeconds: 20,
			slowIntervalSeconds: 300,
		});

		const runs = () =>
			readFileSync(dockerLog, "utf8")
				.split("\n")
				.filter((line) => line.includes(`--name ${watchContainerName(project.id)}`)).length;
		// Second call with unchanged hash and running sidecar does not spawn another container.
		const runCountBefore = runs();
		const second = await ensureContainerSecurityRuntime(agentDir, project);
		expect(second).toEqual({ running: true });
		expect(runs()).toBe(runCountBefore);

		// The sidecar's identity covers the privileges it runs with, not only the sensor: one started with
		// other privileges would otherwise outlive the change. A sidecar of another hash is replaced.
		const hashFile = join(fakeDocker.stateDir, ".meta", `${watchContainerName(project.id)}.watch-hash`);
		expect(readFileSync(hashFile, "utf8")).not.toBe(
			createHash("sha256").update(CONTAINER_SECURITY_SENSOR).digest("hex"),
		);
		writeFileSync(hashFile, "hash-of-an-earlier-sidecar");
		expect(await ensureContainerSecurityRuntime(agentDir, project)).toEqual({ running: true });
		expect(runs()).toBe(runCountBefore + 1);

		// Stopping the project stops the watch sidecar too.
		await stopProject(agentDir, project.id);
		expect(readFileSync(join(fakeDocker.stateDir, watchContainerName(project.id)), "utf8")).toBe("stopped");

		// Deleting the project removes the sidecar and deletes its data directory.
		await removeProject(agentDir, project.id, "data");
		expect(readFileSync(join(fakeDocker.stateDir, watchContainerName(project.id)), "utf8")).toBe("removed");
		expect(existsSync(containerSecurityDir(agentDir, project.id))).toBe(false);
		await stopContainerSecurityRuntime(agentDir, project.id, true);
	});
});

describe("manager polling, journals, notifications, controls, and HTTP API", () => {
	test("records commands/writes, reconciles samples, pushes alerts, resolves scope, handles controls and HTTP routes", async () => {
		const added = await addProject(agentDir, { name: "API Watch" });
		const project = added.project;
		expect(project).toBeDefined();
		if (!project) return;

		const pushed: ContainerSecurityAlert[] = [];
		manager = new ContainerSecurityManager(agentDir, {
			listProjects: () => [project],
			projectTargets: () => ["https://target.internal:8443"],
			notify: (_proj, alert) => {
				pushed.push(alert);
				// The first alert reaches a channel; the second does not.
				return pushed.length === 1;
			},
			resolveHost: async (host) => (host === "target.internal" ? ["203.0.113.10"] : []),
			pollIntervalMs: 0,
		});

		// Enable watch through manager.
		const enabledStatus = await manager.saveConfig(project.id, { enabled: true, intervalSeconds: 10 });
		expect(enabledStatus.config.enabled).toBe(true);
		expect(enabledStatus.state).toBe("starting");

		// Console execs are journaled immediately into data/commands.json.
		recordConsoleExec({
			type: "start",
			container: project.container,
			kind: "bash",
			id: "cmd-1",
			command: "nmap 10.0.0.1",
			cwd: "/work",
		});
		recordConsoleExec({ type: "start", container: project.container, kind: "terminal", id: "term-1" });
		const dataDir = join(containerSecurityDir(agentDir, project.id), "data");
		const commands = JSON.parse(readFileSync(join(dataDir, "commands.json"), "utf8")) as Record<string, unknown>;
		expect(commands["cmd-1"]).toEqual({ command: "nmap 10.0.0.1", cwd: "/work" });
		expect(commands["term-1"]).toEqual({ source: "terminal" });

		// Baseline sample lists processes without generating alerts.
		const initProc = makeRecord({ hostPid: 100, start: 10, pid: 1, comm: "sleep", argv: ["sleep", "infinity"] });
		writeFileSync(join(dataDir, "status.json"), JSON.stringify({ state: "ok", at: 1_000_000, processes: 1 }));
		writeFileSync(join(dataDir, "latest.json"), JSON.stringify(makeSample(1, 1_000_000, [initProc])));
		const afterBaseline = await manager.status(project.id);
		expect(afterBaseline.state).toBe("running");
		expect(afterBaseline.processCount).toBe(1);
		expect(afterBaseline.unacknowledgedAlerts).toBe(0);

		// The collector may not read the environment of a process: the console would take its own commands
		// for strangers', so the watch reports an error instead of running.
		const sensorStatus = join(dataDir, "status.json");
		const readable = JSON.parse(readFileSync(sensorStatus, "utf8")) as Record<string, unknown>;
		writeFileSync(sensorStatus, JSON.stringify({ ...readable, unreadable: 2 }));
		const blind = await manager.status(project.id);
		expect(blind.state).toBe("error");
		expect(blind.detail).toContain("2 个进程");
		expect(blind.sensor?.unreadable).toBe(2);
		writeFileSync(sensorStatus, JSON.stringify(readable));
		expect((await manager.status(project.id)).state).toBe("running");

		// Sample 2: an unknown-origin process (high, push=true) + a host-side write to /work/AGENTS.md (suppressed!).
		recordConsoleFileWrite(project.id, "/work/AGENTS.md");
		const intruder = makeRecord({
			hostPid: 200,
			start: 20,
			pid: 42,
			ppidHost: 1,
			ppidStart: 1,
			comm: "python3",
			argv: ["python3", "-c", "import time; time.sleep(600)"],
			exe: "/usr/bin/python3",
			firstSeenAt: 1_005_000,
			sockets: [{ fd: 3, proto: "tcp", local: "172.17.0.2:44444", remote: "198.51.100.9:4444", state: "01" }],
		});
		// Also verify a bash process talking to target.internal (203.0.113.10) is within scope.
		const scoped = makeRecord({
			hostPid: 201,
			start: 21,
			pid: 43,
			ppidHost: 1,
			ppidStart: 1,
			comm: "curl",
			argv: ["curl", "https://203.0.113.10:8443"],
			exe: "/usr/bin/curl",
			firstSeenAt: 1_005_000,
			origin: {
				kind: "bash",
				id: "cmd-scope",
				issued: true,
				typed: { commands: [{ w: "curl", a: ["https://203.0.113.10:8443"] }], tokens: {}, background: false },
			},
			sockets: [{ fd: 3, proto: "tcp", local: "172.17.0.2:44445", remote: "203.0.113.10:8443", state: "01" }],
		});
		writeFileSync(
			join(dataDir, "latest.json"),
			JSON.stringify(
				makeSample(2, 1_030_000, [initProc, intruder, scoped], {
					slow: {
						at: 1_030_000,
						baseline: false,
						files: [{ path: "/work/AGENTS.md", area: "work", change: "modified" }],
						hot: [],
						packageActivity: [],
					},
				}),
			),
		);

		const alertsResult = await manager.listAlerts(project.id);
		expect(alertsResult.alerts.map((a) => a.rule)).toEqual(["unknown_origin"]);
		expect(alertsResult.alerts[0]?.severity).toBe("high");
		expect(alertsResult.alerts[0]?.push).toBe(true);
		expect(pushed).toHaveLength(1);

		const notification = buildContainerSecurityNotification(pushed[0], project.name, 2000);
		expect(notification.title).toContain("高危告警");
		expect(notification.markdown).toContain("unknown_origin");
		expect(notification.markdown).toContain("198.51.100.9:4444");

		// A command the console watched end, and a process that still carries its marker though nothing else of that
		// command was ever seen: reported as left over, with the address nobody asked for.
		recordConsoleExec({
			type: "start",
			container: project.container,
			kind: "bash",
			id: "cmd-loader",
			command: "python3 /tmp/load.py",
			cwd: "/work",
		});
		recordConsoleExec({ type: "end", container: project.container, id: "cmd-loader", endedAt: 1_020_000 });
		const journaled = JSON.parse(readFileSync(join(dataDir, "commands.json"), "utf8")) as Record<
			string,
			{ endedAt?: number }
		>;
		expect(journaled["cmd-loader"]?.endedAt).toBe(1_020_000);
		const survivor = makeRecord({
			hostPid: 202,
			start: 22,
			pid: 44,
			comm: "python3",
			argv: ["python3", "-c", "import time; time.sleep(600)"],
			exe: "/usr/bin/python3",
			firstSeenAt: 1_040_000,
			origin: {
				kind: "bash",
				id: "cmd-loader",
				issued: true,
				typed: { commands: [{ w: "python3", a: ["/tmp/load.py"] }], tokens: {}, background: false },
			},
			sockets: [{ fd: 3, proto: "tcp", local: "172.17.0.2:44446", remote: "198.51.100.7:9443", state: "01" }],
		});
		writeFileSync(
			join(dataDir, "latest.json"),
			JSON.stringify(makeSample(3, 1_060_000, [initProc, intruder, scoped, survivor])),
		);
		const survivorAlerts = await manager.listAlerts(project.id);
		expect(survivorAlerts.alerts.map((a) => [a.rule, a.severity])).toEqual([
			["survived_command", "high"],
			["unknown_origin", "high"],
		]);
		expect(survivorAlerts.alerts[0]?.reasons).toEqual([
			{ code: "command_ended", detail: "python3 /tmp/load.py" },
			{ code: "out_of_scope", detail: "198.51.100.7:9443" },
		]);
		expect(pushed).toHaveLength(2);
		// A push that reached no channel leaves the alert unmarked.
		expect((await manager.listAlerts(project.id)).alerts.map((a) => [a.rule, a.notified])).toEqual([
			["survived_command", false],
			["unknown_origin", true],
		]);

		// Serve the HTTP API on an ephemeral port and exercise all endpoints.
		let authorized = true;
		let currentProjectId: string | null = project.id;
		server = createServer((req, res) => {
			void handleContainerSecurityApi(req, res, manager, {
				project: () => (currentProjectId ? { id: currentProjectId } : null),
				authorized: () => authorized,
			});
		});
		await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Missing port");
		const base = `http://127.0.0.1:${address.port}`;

		const getStatus = await fetch(`${base}/api/container-security?projectId=${project.id}`);
		expect(getStatus.status).toBe(200);
		expect(((await getStatus.json()) as { unacknowledgedAlerts: number }).unacknowledgedAlerts).toBe(2);

		const getProcesses = await fetch(`${base}/api/container-security/processes?projectId=${project.id}`);
		expect(getProcesses.status).toBe(200);
		const processBody = (await getProcesses.json()) as { processes: { hostPid: number; status: string }[] };
		expect(processBody.processes.find((p) => p.hostPid === 200)?.status).toBe("suspicious");
		expect(processBody.processes.find((p) => p.hostPid === 201)?.status).toBe("expected");
		expect(processBody.processes.find((p) => p.hostPid === 202)?.status).toBe("expected");

		// Acknowledge the alert via HTTP POST.
		const alertId = alertsResult.alerts[0]?.id;
		const ackRes = await fetch(`${base}/api/container-security/alerts/ack`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ projectId: project.id, alertId }),
		});
		expect(ackRes.status).toBe(200);
		const ackBody = (await ackRes.json()) as { alerts: ContainerSecurityAlert[] };
		expect(ackBody.alerts.find((alert) => alert.id === alertId)?.acknowledged).toBe(true);
		expect(ackBody.alerts.filter((alert) => !alert.acknowledged)).toHaveLength(1);

		// Simulate the sensor completing a control request for /scan and /kill.
		const controlDir = join(dataDir, "control");
		const responder = setInterval(() => {
			for (const file of readdirSync(controlDir)) {
				if (!file.endsWith(".json") || file.startsWith("done-")) continue;
				const dash = file.indexOf("-");
				const id = file.slice(dash + 1, -5);
				writeFileSync(join(controlDir, `done-${id}.json`), JSON.stringify({ ok: true, sampledAt: 1_035_000 }));
				rmSync(join(controlDir, file), { force: true });
			}
		}, 30);
		try {
			const scanRes = await fetch(`${base}/api/container-security/scan`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ projectId: project.id, slow: true }),
			});
			expect(scanRes.status).toBe(200);
			expect(await scanRes.json()).toEqual({ ok: true, sampledAt: 1_035_000 });

			const killRes = await fetch(`${base}/api/container-security/kill`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ projectId: project.id, hostPid: 200, start: 20, signal: "KILL" }),
			});
			expect(killRes.status).toBe(200);
			expect(await killRes.json()).toEqual({ ok: true, sampledAt: 1_035_000 });
		} finally {
			clearInterval(responder);
		}

		// Auth & project mismatch checks.
		currentProjectId = "other-project";
		expect((await fetch(`${base}/api/container-security?projectId=${project.id}`)).status).toBe(409);
		authorized = false;
		expect((await fetch(`${base}/api/container-security?projectId=${project.id}`)).status).toBe(401);
	});
});
