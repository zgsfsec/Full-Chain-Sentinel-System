/**
 * Executor model: migration of legacy projects, owner-scoped auxiliary data,
 * /work/<hash> path mapping and cleanup when an executor or project is removed.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getSessionDirPath } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test, vi } from "vitest";
import { applyProjectContainerHosts, readProjectHostEntries, saveProjectHostEntries } from "../src/container-hosts.ts";
import {
	ContainerSecurityManager,
	containerSecurityDir,
	validateContainerSecurityConfig,
	writeContainerSecurityConfig,
} from "../src/container-security.ts";
import { handleContainerSecurityApi } from "../src/container-security-api.ts";
import type { ContainerSecurityAlert } from "../src/container-security-types.ts";
import {
	containerNameFor,
	containerPathFor,
	containerWorkPath,
	projectsRoot,
	rewriteProjectWorkPaths,
	workDirNameFor,
} from "../src/docker.ts";
import {
	findExecutor,
	listExecutors,
	removeExecutor,
	type SentinelExecutorRecord,
	writeExecutorRecords,
} from "../src/executors.ts";
import { writeNetworkSecurity } from "../src/network-security.ts";
import { handleNetworkToolsApi } from "../src/network-tools-api.ts";
import { createProjectNetwork } from "../src/project-network.ts";
import {
	addProject,
	listOwnerTargets,
	listProjects,
	migrateProjectsToExecutors,
	removeProject,
	setProjectExecutor,
} from "../src/projects.ts";
import { projectProxyConfigPath, saveProxy } from "../src/proxy.ts";
import { switchProjectNode } from "../src/proxy-switch.ts";
import { buildReportBundle } from "../src/report-bundle.ts";
import { ReportStore } from "../src/reports.ts";
import { singboxContainerNameFor } from "../src/singbox.ts";
import { type FakeDocker, installFakeDocker } from "./fake-docker.ts";

const roots: string[] = [];
const servers: Server[] = [];
const managers: ContainerSecurityManager[] = [];
let fake: FakeDocker | undefined;

afterEach(async () => {
	for (const manager of managers.splice(0)) manager.dispose();
	fake?.restore();
	fake = undefined;
	for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	vi.restoreAllMocks();
});

function tempRoot(prefix: string): string {
	const root = mkdtempSync(join(tmpdir(), prefix));
	roots.push(root);
	return root;
}

function writeJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify(value));
}

async function listen(server: Server): Promise<string> {
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing test port");
	return `http://127.0.0.1:${address.port}`;
}

function zipFiles(zip: Buffer): Map<string, Buffer> {
	const files = new Map<string, Buffer>();
	const end = zip.length - 22;
	let cursor = zip.readUInt32LE(end + 16);
	for (let index = 0; index < zip.readUInt16LE(end + 10); index++) {
		expect(zip.readUInt32LE(cursor)).toBe(0x02014b50);
		const local = zip.readUInt32LE(cursor + 42);
		const nameSize = zip.readUInt16LE(cursor + 28);
		const name = zip.subarray(cursor + 46, cursor + 46 + nameSize).toString("utf8");
		const start = local + 30 + zip.readUInt16LE(local + 26);
		files.set(name, zip.subarray(start, start + zip.readUInt32LE(local + 22)));
		cursor += 46 + nameSize + zip.readUInt16LE(cursor + 30) + zip.readUInt16LE(cursor + 32);
	}
	return files;
}

test("the built-in local executor creates a project work directory without Docker", async () => {
	const root = tempRoot("sentinel-local-project-");
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	vi.stubEnv("SENTINEL_PROJECTS_DIR", join(root, "projects"));
	const created = await addProject(agentDir, { name: "Local project", executorId: "local" });
	expect(created.error).toBeUndefined();
	expect(created.project).toMatchObject({
		name: "Local project",
		executorId: "local",
		executorKind: "local",
		executorName: "本机",
		container: "",
	});
	expect(existsSync(created.project!.workDir)).toBe(true);
	expect(created.project?.workDir.startsWith(join(root, "projects"))).toBe(true);
	expect(listOwnerTargets(agentDir)).toEqual([]);
	expect((await removeProject(agentDir, created.project!.id, "container")).error).toBe("本机执行器不支持此操作");
});

test("migrates legacy projects into auto executors, moving work and session directories", async () => {
	const root = tempRoot("sentinel-executor-migration-");
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const log = join(root, "docker.log");
	fake = installFakeDocker(root, join(root, "work"), log);
	const rootDir = projectsRoot();
	const slug1 = join(rootDir, "alpha");
	const slug2 = join(rootDir, "beta");
	const missingOld = join(rootDir, "missing");
	const existingName = workDirNameFor("p5");
	const p5Old = join(rootDir, "gamma");
	mkdirSync(slug1, { recursive: true });
	writeFileSync(join(slug1, "report.txt"), "data-1");
	const sessionDir = getSessionDirPath(slug1, agentDir);
	mkdirSync(sessionDir, { recursive: true });
	writeFileSync(
		join(sessionDir, "s1.jsonl"),
		`${JSON.stringify({ type: "session", id: "s1", cwd: slug1 })}\n${JSON.stringify({ type: "message", content: "hello" })}\n`,
	);
	mkdirSync(slug2, { recursive: true });
	mkdirSync(p5Old, { recursive: true });
	writeFileSync(join(p5Old, "x.txt"), "x");
	const createdAt = "2025-01-01T00:00:00.000Z";
	writeJson(join(agentDir, "projects.json"), {
		projects: [
			{
				id: "p1",
				name: "Alpha",
				workDir: slug1,
				container: containerNameFor("p1"),
				gateway: true,
				proxyId: "prof-1",
				proxyNode: "日本",
				manualStop: true,
				createdAt,
			},
			{ id: "p2", name: "Beta", workDir: slug2, container: containerNameFor("p2"), createdAt },
			{ id: "p3", name: "Missing", workDir: missingOld, container: containerNameFor("p3"), createdAt },
			{ id: "p4", name: "Boundary", workDir: "/work", container: containerNameFor("p4"), createdAt },
			{
				id: "p5",
				name: "Existing name",
				workDir: p5Old,
				workDirName: existingName,
				container: containerNameFor("p5"),
				createdAt,
			},
		],
	});
	expect(existingName).toHaveLength(8);

	expect(await migrateProjectsToExecutors(agentDir)).toEqual({ migrated: 5 });

	const executors = listExecutors(agentDir);
	expect(executors.map((entry) => entry.id).sort()).toEqual(["local", "p1", "p2", "p3", "p4", "p5"]);
	expect(executors.filter((entry) => entry.id !== "local").every((entry) => entry.auto === true)).toBe(true);
	expect(findExecutor(agentDir, "p1")).toMatchObject({
		name: "Alpha",
		gateway: true,
		proxyId: "prof-1",
		proxyNode: "日本",
		manualStop: true,
		createdAt,
	});

	const raw = JSON.parse(readFileSync(join(agentDir, "projects.json"), "utf8")) as {
		projects: Array<Record<string, unknown>>;
	};
	for (const project of raw.projects) {
		expect(project.executorId).toBe(project.id);
		expect(project.container).toBeUndefined();
		expect(project.gateway).toBeUndefined();
		expect(project.proxyId).toBeUndefined();
		expect(project.proxyNode).toBeUndefined();
		expect(project.manualStop).toBeUndefined();
	}
	const p1 = raw.projects.find((project) => project.id === "p1")!;
	expect(p1.workDirName).toMatch(/^[0-9a-f]{8}$/);
	const newP1 = join(rootDir, String(p1.workDirName));
	expect(p1.workDir).toBe(newP1);
	expect(readFileSync(join(newP1, "report.txt"), "utf8")).toBe("data-1");
	expect(existsSync(slug1)).toBe(false);

	const newSession = getSessionDirPath(newP1, agentDir);
	const lines = readFileSync(join(newSession, "s1.jsonl"), "utf8").split("\n");
	expect((JSON.parse(lines[0]!) as { cwd: string }).cwd).toBe(newP1);
	expect(JSON.parse(lines[1]!)).toEqual({ type: "message", content: "hello" });

	const p3 = raw.projects.find((project) => project.id === "p3")!;
	expect(existsSync(String(p3.workDir))).toBe(true);
	const p4 = raw.projects.find((project) => project.id === "p4")!;
	expect(String(p4.workDir)).toBe(join(rootDir, String(p4.workDirName)));
	expect(existsSync(String(p4.workDir))).toBe(true);
	const p5 = raw.projects.find((project) => project.id === "p5")!;
	expect(p5.workDirName).toBe(existingName);
	expect(readFileSync(join(String(p5.workDir), "x.txt"), "utf8")).toBe("x");

	const hydrated = listProjects(agentDir).projects.find((project) => project.id === "p1")!;
	expect(hydrated.container).toBe(containerNameFor("p1"));
	expect(hydrated.executorName).toBe("Alpha");
	const logText = readFileSync(log, "utf8");
	for (const id of ["p1", "p2", "p3", "p4", "p5"]) {
		expect(logText).toContain(`rm -f ${containerNameFor(id)}`);
	}

	const before = readFileSync(join(agentDir, "projects.json"), "utf8");
	expect(await migrateProjectsToExecutors(agentDir)).toEqual({ migrated: 0 });
	expect(readFileSync(join(agentDir, "projects.json"), "utf8")).toBe(before);
});

test("maps logical /work paths to each project's directory inside a shared executor", () => {
	expect(containerPathFor("/work/a/b.txt", "/work/abcd1234")).toBe("/work/abcd1234/a/b.txt");
	expect(containerPathFor("/work", "/work/abcd1234")).toBe("/work/abcd1234");
	expect(containerPathFor("/etc/hosts", "/work/abcd1234")).toBe("/etc/hosts");
	expect(containerPathFor("/work/a/b.txt", "/work")).toBe("/work/a/b.txt");

	expect(containerWorkPath("/host/projects/abcd1234/sub", "/host/projects/abcd1234", "/work/abcd1234")).toBe(
		"/work/abcd1234/sub",
	);
	expect(containerWorkPath("/host/projects/abcd1234", "/host/projects/abcd1234", "/work/abcd1234")).toBe(
		"/work/abcd1234",
	);
	expect(containerWorkPath(undefined, "/host/projects/abcd1234", "/work/abcd1234")).toBe("/work/abcd1234");
	expect(containerWorkPath("/host/other", "/host/projects/abcd1234", "/work/abcd1234")).toBe("/work/abcd1234");

	expect(rewriteProjectWorkPaths("cd /work && cat /work/a /work/abcd1234/b", "/work/abcd1234")).toBe(
		"cd /work/abcd1234 && cat /work/abcd1234/a /work/abcd1234/b",
	);
	expect(rewriteProjectWorkPaths("printf /work2 /work-other", "/work/abcd1234")).toBe("printf /work2 /work-other");
	expect(rewriteProjectWorkPaths("cat /work/a", "/work")).toBe("cat /work/a");
});

test("hosts API stores shared-executor entries under the executor id and answers the request project", async () => {
	const root = tempRoot("sentinel-hosts-api-");
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	fake = installFakeDocker(root, join(root, "work"));
	const executorId = "exec-shared-123456";
	const record: SentinelExecutorRecord = {
		id: executorId,
		name: "共享执行器",
		gateway: false,
		createdAt: new Date().toISOString(),
	};
	writeExecutorRecords(agentDir, { executors: [record] });
	const createdAt = new Date().toISOString();
	writeJson(join(agentDir, "projects.json"), {
		projects: [
			{
				id: "p1",
				name: "P1",
				executorId,
				workDir: join(root, "w1"),
				workDirName: "11111111",
				createdAt,
			},
			{
				id: "p2",
				name: "P2",
				executorId,
				workDir: join(root, "w2"),
				workDirName: "22222222",
				createdAt,
			},
		],
	});
	mkdirSync(fake.stateDir, { recursive: true });
	writeFileSync(join(fake.stateDir, containerNameFor(executorId)), "stopped");

	let current = { id: "p1" };
	const server = createServer((request, response) => {
		void handleNetworkToolsApi(
			request,
			response,
			new URL(request.url ?? "/", "http://localhost").pathname,
			agentDir,
			{ project: () => current, authorized: () => true },
		);
	});
	const base = await listen(server);
	const entry = { ip: "10.0.0.1", host: "target.example" };
	const saved = await fetch(`${base}/api/network-tools/hosts`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ projectId: "p1", entries: [entry] }),
	});
	expect(saved.status).toBe(200);
	expect(await saved.json()).toMatchObject({ projectId: "p1", running: false, entries: [entry] });
	expect(readProjectHostEntries(agentDir, executorId)).toEqual([entry]);
	expect(readProjectHostEntries(agentDir, "p1")).toEqual([]);

	current = { id: "p2" };
	const shared = await fetch(`${base}/api/network-tools/hosts?projectId=p2`);
	expect(shared.status).toBe(200);
	expect(await shared.json()).toMatchObject({ projectId: "p2", running: false, entries: [entry] });

	const applied: string[] = [];
	const result = await applyProjectContainerHosts(
		agentDir,
		{ id: executorId, container: containerNameFor(executorId) },
		{
			exec: async (_container, _script, args) => {
				applied.push(...args);
				return { code: 0, stdout: "", stderr: "" };
			},
		},
	);
	expect(result).toEqual({ ok: true });
	expect(applied).toContain("10.0.0.1 target.example");
});

test("container security API answers shared-executor data with the requested project id", async () => {
	const root = tempRoot("sentinel-security-api-");
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const executorId = "exec-shared-abcdef";
	writeExecutorRecords(agentDir, {
		executors: [{ id: executorId, name: "共享执行器", gateway: false, createdAt: new Date().toISOString() }],
	});
	const createdAt = new Date().toISOString();
	writeJson(join(agentDir, "projects.json"), {
		projects: [
			{
				id: "p1",
				name: "P1",
				executorId,
				workDir: join(root, "w1"),
				workDirName: "11111111",
				createdAt,
			},
			{
				id: "p2",
				name: "P2",
				executorId,
				workDir: join(root, "w2"),
				workDirName: "22222222",
				createdAt,
			},
		],
	});
	writeContainerSecurityConfig(agentDir, executorId, validateContainerSecurityConfig({ enabled: false }));
	const alert: ContainerSecurityAlert = {
		id: "a1",
		projectId: executorId,
		rule: "unknown_origin",
		severity: "high",
		push: true,
		subject: "1:1",
		subjectText: "sleep",
		processes: [],
		reasons: [],
		connections: [],
		at: 1,
		acknowledged: false,
		acknowledgedAt: null,
		notified: false,
	};
	const alertDir = containerSecurityDir(agentDir, executorId);
	mkdirSync(alertDir, { recursive: true });
	writeFileSync(join(alertDir, "alerts.json"), JSON.stringify([alert]));
	const manager = new ContainerSecurityManager(agentDir, {
		listProjects: () => [
			{
				id: executorId,
				name: "共享执行器",
				container: containerNameFor(executorId),
				workDir: join(root, "w1"),
			},
		],
		pollIntervalMs: 0,
	});
	managers.push(manager);
	let current = { id: "p1" };
	const server = createServer((request, response) => {
		void handleContainerSecurityApi(
			request,
			response,
			manager,
			{ project: () => current, authorized: () => true },
			agentDir,
		);
	});
	const base = await listen(server);

	const status = await fetch(`${base}/api/container-security?projectId=p1`);
	expect(status.status).toBe(200);
	expect(await status.json()).toMatchObject({ projectId: "p1", state: "disabled" });

	const alerts = await fetch(`${base}/api/container-security/alerts?projectId=p1`);
	expect(alerts.status).toBe(200);
	const list = (await alerts.json()) as { projectId: string; alerts: ContainerSecurityAlert[] };
	expect(list.projectId).toBe("p1");
	expect(list.alerts[0]?.projectId).toBe("p1");

	current = { id: "p2" };
	const other = (await (await fetch(`${base}/api/container-security/alerts?projectId=p2`)).json()) as {
		projectId: string;
		alerts: ContainerSecurityAlert[];
	};
	expect(other.projectId).toBe("p2");
	expect(other.alerts[0]?.projectId).toBe("p2");
});

test("host-side project network and node switching resolve owner config and sidecar paths", async () => {
	const root = tempRoot("sentinel-owner-network-");
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const executorId = "exec-proxy-xyz123";
	const saved = saveProxy(agentDir, {
		name: "机场",
		mode: "subscription",
		subscriptionUrl: "https://example.com/sub",
		subscriptionUserAgent: "sing-box",
		subscriptionIntervalHours: 0,
		nodeTag: "香港",
		simple: { type: "socks5", server: "", port: 0, username: "", password: "", tls: false },
		wireguard: { config: "", dns: "", killSwitch: true },
		openvpn: { config: "", dns: "", username: "", password: "", killSwitch: true },
		routePrivateDirect: true,
	});
	if (!saved.proxy) throw new Error(saved.error ?? "代理保存失败");
	const proxyFile = JSON.parse(readFileSync(join(agentDir, "proxies.json"), "utf8")) as {
		proxies: Array<{ nodes: unknown[] }>;
	};
	proxyFile.proxies[0]!.nodes = [
		{
			tag: "香港",
			name: "香港",
			protocol: "trojan",
			outbound: { type: "trojan", tag: "香港", server: "a", server_port: 1 },
		},
		{
			tag: "日本",
			name: "日本",
			protocol: "trojan",
			outbound: { type: "trojan", tag: "日本", server: "b", server_port: 2 },
		},
	];
	writeFileSync(join(agentDir, "proxies.json"), JSON.stringify(proxyFile), { mode: 0o600 });
	writeExecutorRecords(agentDir, {
		executors: [
			{
				id: executorId,
				name: "共享执行器",
				gateway: false,
				proxyId: saved.proxy.id,
				createdAt: new Date().toISOString(),
			},
		],
	});
	writeJson(join(agentDir, "projects.json"), {
		projects: [
			{
				id: "p1",
				name: "P1",
				executorId,
				workDir: join(root, "w1"),
				workDirName: "11111111",
				createdAt: new Date().toISOString(),
			},
		],
	});
	writeNetworkSecurity(agentDir, executorId, {
		enabled: true,
		mode: "allowlist",
		allowPrivate: false,
		agentAdditions: "approval",
		allow: [],
	});
	const ensureReady = vi.fn(async () => true);
	const checkSidecar = vi.fn(async () => ({ exists: true, joined: true, netnsStale: false, configStale: false }));
	const prepare = createProjectNetwork(agentDir, "p1", { ensureReady, checkSidecar });
	const project = await prepare(new AbortController().signal);
	expect(project?.container).toBe(containerNameFor(executorId));
	expect(checkSidecar).toHaveBeenCalledWith(
		containerNameFor(executorId),
		singboxContainerNameFor(executorId),
		projectProxyConfigPath(agentDir, executorId),
	);

	const calls: Array<[string, string]> = [];
	const listed = listProjects(agentDir).projects[0]!;
	const switched = await switchProjectNode(agentDir, listed, "日本", async (sidecar, configPath) => {
		calls.push([sidecar, configPath]);
		return undefined;
	});
	expect(switched).toEqual({ applied: false });
	expect(calls).toEqual([[singboxContainerNameFor(executorId), projectProxyConfigPath(agentDir, executorId)]]);
});

test("removing executors and projects clears their hosts entries while shared executors keep theirs", async () => {
	const root = tempRoot("sentinel-executor-cleanup-");
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	fake = installFakeDocker(root, join(root, "work"));
	const createdAt = new Date().toISOString();

	const soloId = "exec-solo-123456";
	writeExecutorRecords(agentDir, {
		executors: [{ id: soloId, name: "Solo", gateway: true, createdAt }],
	});
	writeJson(join(agentDir, "projects.json"), { projects: [] });
	const soloEntry = { ip: "10.0.0.1", host: "solo.example" };
	saveProjectHostEntries(agentDir, soloId, [soloEntry]);
	expect((await removeExecutor(agentDir, soloId)).removed?.id).toBe(soloId);
	expect(listExecutors(agentDir).map((entry) => entry.id)).toEqual(["local"]);
	expect(readProjectHostEntries(agentDir, soloId)).toEqual([]);

	const legacyId = "legacy-project-1";
	writeJson(join(agentDir, "projects.json"), {
		projects: [
			{
				id: legacyId,
				name: "旧项目",
				workDir: join(root, "legacy-work"),
				container: containerNameFor(legacyId),
				createdAt,
			},
		],
	});
	const legacyEntry = { ip: "10.0.0.2", host: "legacy.example" };
	saveProjectHostEntries(agentDir, legacyId, [legacyEntry]);
	expect((await removeProject(agentDir, legacyId)).removed?.id).toBe(legacyId);
	expect(readProjectHostEntries(agentDir, legacyId)).toEqual([]);

	const autoId = "exec-auto-123456";
	writeExecutorRecords(agentDir, {
		executors: [{ id: autoId, name: "Auto", gateway: true, auto: true, createdAt }],
	});
	writeJson(join(agentDir, "projects.json"), {
		projects: [
			{
				id: "p-auto",
				name: "自动项目",
				executorId: autoId,
				workDir: join(root, "auto-work"),
				workDirName: "33333333",
				createdAt,
			},
		],
	});
	const autoEntry = { ip: "10.0.0.3", host: "auto.example" };
	saveProjectHostEntries(agentDir, autoId, [autoEntry]);
	expect((await removeProject(agentDir, "p-auto")).removed?.id).toBe("p-auto");
	expect(findExecutor(agentDir, autoId)).toBeUndefined();
	expect(readProjectHostEntries(agentDir, autoId)).toEqual([]);

	const sharedId = "exec-shared-cleanup";
	writeExecutorRecords(agentDir, {
		executors: [{ id: sharedId, name: "Shared", gateway: true, createdAt }],
	});
	writeJson(join(agentDir, "projects.json"), {
		projects: [
			{
				id: "p-shared-1",
				name: "共享 1",
				executorId: sharedId,
				workDir: join(root, "shared-1"),
				workDirName: "44444444",
				createdAt,
			},
			{
				id: "p-shared-2",
				name: "共享 2",
				executorId: sharedId,
				workDir: join(root, "shared-2"),
				workDirName: "55555555",
				createdAt,
			},
		],
	});
	const sharedEntry = { ip: "10.0.0.4", host: "shared.example" };
	saveProjectHostEntries(agentDir, sharedId, [sharedEntry]);
	expect((await removeProject(agentDir, "p-shared-1")).removed?.id).toBe("p-shared-1");
	expect(findExecutor(agentDir, sharedId)).toBeDefined();
	expect(readProjectHostEntries(agentDir, sharedId)).toEqual([sharedEntry]);

	expect(await setProjectExecutor(agentDir, "p-shared-2", sharedId)).toMatchObject({
		project: { id: "p-shared-2", executorId: sharedId },
	});
});

test.skipIf(process.getuid?.() === 0)(
	"legacy report fallback collects files from the project's container root in a shared executor",
	async () => {
		const root = tempRoot("sentinel-report-root-");
		const agentDir = join(root, "agent");
		mkdirSync(agentDir, { recursive: true });
		const fakeWork = join(root, "fake-work");
		mkdirSync(join(fakeWork, "abcd1234"), { recursive: true });
		writeFileSync(join(fakeWork, "abcd1234", "reproduce.py"), "from-container");
		writeFileSync(join(fakeWork, "reproduce.py"), "wrong-root");
		fake = installFakeDocker(root, fakeWork);
		const workDir = join(projectsRoot(), "abcd1234");
		mkdirSync(workDir, { recursive: true });
		const hostFile = join(workDir, "reproduce.py");
		writeFileSync(hostFile, "host-read");
		chmodSync(hostFile, 0o000);
		const createdAt = new Date().toISOString();
		writeExecutorRecords(agentDir, {
			executors: [{ id: "ex1", name: "共享执行器", gateway: false, createdAt }],
		});
		writeJson(join(agentDir, "projects.json"), {
			projects: [
				{
					id: "p1",
					name: "P1",
					executorId: "ex1",
					workDir,
					workDirName: "abcd1234",
					createdAt,
				},
			],
		});
		const store = new ReportStore(join(agentDir, "reports.db"));
		try {
			const report = store.save({
				provenance: { projectId: "p1", projectName: "P1", source: "session", sessionId: "s1" },
				key: "legacy",
				title: "旧报告",
				markdown: "[脚本](reproduce.py)",
				images: [],
			});
			const files = zipFiles(await buildReportBundle(store, report));
			const collected = [...files.entries()].find(([name]) => name.endsWith("/reproduce.py"));
			expect(collected?.[1].toString()).toBe("from-container");
		} finally {
			chmodSync(hostFile, 0o600);
			store.close();
		}
	},
);
