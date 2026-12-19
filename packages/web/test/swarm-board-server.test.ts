/**
 * The board snapshot over the console's own protocol: a run's findings and
 * attributed assets reach the browser through `engine_board`.
 *
 * No Docker and no provider are needed: the project is created against the fake
 * docker, the engine and its member are written straight into the engine store
 * the console opened, and findings/assets into the hub and inventory stores.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import WebSocket from "ws";
import { memberSourceLabel } from "../src/agent-source.ts";
import { AssetLibraryStore } from "../src/asset-library.ts";
import { EngineStore, engineDbPath } from "../src/engine-store.ts";
import type { SentinelClientMessage, SentinelServerMessage, SentinelSwarmBoardSnapshot } from "../src/protocol.ts";
import { startSentinelServer } from "../src/server.ts";
import { VulnerabilityStore } from "../src/vulnerabilities.ts";
import { type FakeDocker, installFakeDocker } from "./fake-docker.ts";

let tempRoot = "";
let agentDir = "";
let fakeDocker: FakeDocker | undefined;
let closeServer: (() => void) | undefined;
let ws: WebSocket | undefined;
let library: AssetLibraryStore | undefined;
let hub: VulnerabilityStore | undefined;

const incoming: SentinelServerMessage[] = [];
const waiters: Array<{
	predicate: (message: SentinelServerMessage) => boolean;
	resolve: (message: SentinelServerMessage) => void;
}> = [];

function dispatch(message: SentinelServerMessage): void {
	const index = waiters.findIndex((waiter) => waiter.predicate(message));
	if (index >= 0) {
		const [waiter] = waiters.splice(index, 1);
		waiter.resolve(message);
		return;
	}
	incoming.push(message);
}

function waitFor(
	predicate: (message: SentinelServerMessage) => boolean,
	timeoutMs = 20000,
): Promise<SentinelServerMessage> {
	const buffered = incoming.findIndex(predicate);
	if (buffered >= 0) {
		const [message] = incoming.splice(buffered, 1);
		return Promise.resolve(message);
	}
	return new Promise((resolve, reject) => {
		const waiter = { predicate, resolve: () => {} } as (typeof waiters)[number];
		const timer = setTimeout(() => {
			const position = waiters.indexOf(waiter);
			if (position >= 0) waiters.splice(position, 1);
			reject(new Error(`Timed out. Buffered: ${incoming.map((message) => message.type).join(", ")}`));
		}, timeoutMs);
		waiter.resolve = (message) => {
			clearTimeout(timer);
			resolve(message);
		};
		waiters.push(waiter);
	});
}

function send(message: SentinelClientMessage): void {
	ws?.send(JSON.stringify(message));
}

beforeAll(async () => {
	tempRoot = mkdtempSync(join(tmpdir(), "sentinel-swarm-board-server-"));
	agentDir = join(tempRoot, "agent");
	mkdirSync(agentDir, { recursive: true });
	fakeDocker = installFakeDocker(tempRoot, join(tempRoot, "projects"));
	const started = await startSentinelServer({
		cwd: join(tempRoot, "workspace"),
		agentDir,
		host: "127.0.0.1",
		port: 0,
		auth: false,
	});
	closeServer = started.close;
	ws = new WebSocket(started.url.replace("http://", "ws://").concat("/ws"));
	ws.on("message", (data) => dispatch(JSON.parse(String(data)) as SentinelServerMessage));
	await new Promise<void>((resolve, reject) => {
		ws?.once("open", () => resolve());
		ws?.once("error", (error) => reject(error));
	});
	library = new AssetLibraryStore(join(agentDir, "asset-library.db"));
	hub = new VulnerabilityStore(join(agentDir, "vulnerabilities.db"));
});

afterAll(() => {
	ws?.close();
	closeServer?.();
	fakeDocker?.restore();
	library?.close();
	hub?.close();
	rmSync(tempRoot, { recursive: true, force: true });
});

test("engine_board carries the run's findings and member-attributed assets", async () => {
	send({ type: "add_project", name: "画板产出测试" });
	const project = await waitFor(
		(message) => message.type === "projects" && message.projects.some((entry) => entry.name === "画板产出测试"),
	).then((message) =>
		(message as { projects: { id: string; name: string }[] }).projects.find((entry) => entry.name === "画板产出测试"),
	);
	expect(project).toBeDefined();
	send({ type: "switch_project", id: project?.id ?? "" });
	await waitFor((message) => message.type === "projects" && message.activeProjectId === (project?.id ?? ""));
	const projectId = project?.id ?? "";

	// Seed an engine and one member directly, the way an already-running run sits on disk.
	const store = new EngineStore(engineDbPath(agentDir));
	const engine = store.createEngine({
		projectId,
		projectName: "画板产出测试",
		name: "画板产出工程",
		targets: [{ target: "https://example.com" }],
		doctrines: [],
		limits: { concurrency: 2, roundLimit: 1, tokenLimit: null, timeLimitMin: null, maxRetries: 0 },
		gateMode: "auto",
		status: "paused",
	});
	const member = store.createMember({ engineId: engine.id, role: "executor", name: "recon", handle: "recon" });
	store.close();
	const source = memberSourceLabel(`@${member.name}`);

	const vuln = hub?.create({
		projectId,
		projectName: "画板产出测试",
		source,
		engineId: engine.id,
		taskId: member.id,
		title: "登录接口路径穿越",
		severity: "high",
		cvss: 7.5,
		target: "https://example.com/login",
		description: "登录接口可读取任意文件",
		packet: "GET /login?file=../../etc/passwd",
	});
	// A finding from another run stays off this run's board.
	hub?.create({
		projectId,
		projectName: "画板产出测试",
		source: "主代理",
		engineId: "engine-other",
		taskId: "member-other",
		title: "别的工程的漏洞",
		severity: "low",
		cvss: 2,
		target: "https://other.example.com",
		description: "d",
		packet: "GET /",
	});
	const own = library?.upsert({
		projectId,
		projectName: "画板产出测试",
		source,
		engineId: engine.id,
		taskId: member.id,
		identity: { url: "https://example.com/login" },
		title: "登录页",
	}).asset;
	// An asset first reported by an earlier run, tested by this run's member.
	const shared = library?.upsert({
		projectId,
		projectName: "画板产出测试",
		source: "主代理",
		engineId: "engine-old",
		taskId: "member-old",
		identity: { ip: "10.0.0.5" },
		title: "后台主机",
	}).asset;
	if (shared) {
		library?.appendEntry(shared.id, { author: "agent", source, outcome: "suspicious", text: "登录失败响应长度不同" });
	}
	// An asset nobody in this run touched stays off the board.
	const untouched = library?.upsert({
		projectId,
		projectName: "画板产出测试",
		source: "主代理",
		identity: { domain: "unrelated.example.com" },
	}).asset;

	send({ type: "engine_board", id: engine.id });
	const reply = await waitFor(
		(message) =>
			message.type === "engine_board" &&
			(message as { board: SentinelSwarmBoardSnapshot }).board.engineId === engine.id,
	);
	const board = (reply as Extract<SentinelServerMessage, { type: "engine_board" }>).board;

	expect(board.vulns.map((item) => item.id)).toEqual([vuln?.id]);
	expect(board.vulns[0]).toMatchObject({ label: vuln?.label, engineId: engine.id, taskId: member.id, source });
	expect(board.assets.map((item) => item.asset.id).sort()).toEqual([own?.id ?? "", shared?.id ?? ""].sort());
	expect(board.assets.find((item) => item.asset.id === own?.id)?.memberIds).toEqual([member.id]);
	expect(board.assets.find((item) => item.asset.id === shared?.id)?.memberIds).toEqual([member.id]);
	expect(board.assets.some((item) => item.asset.id === untouched?.id)).toBe(false);
});

test("engine_local_board returns one executor's boards and nothing for other members", async () => {
	send({ type: "add_project", name: "小黑板只读测试" });
	const project = await waitFor(
		(message) => message.type === "projects" && message.projects.some((entry) => entry.name === "小黑板只读测试"),
	).then((message) =>
		(message as { projects: { id: string; name: string }[] }).projects.find(
			(entry) => entry.name === "小黑板只读测试",
		),
	);
	expect(project).toBeDefined();
	send({ type: "switch_project", id: project?.id ?? "" });
	await waitFor((message) => message.type === "projects" && message.activeProjectId === (project?.id ?? ""));

	const store = new EngineStore(engineDbPath(agentDir));
	const engine = store.createEngine({
		projectId: project?.id ?? "",
		projectName: "小黑板只读测试",
		name: "小黑板只读工程",
		targets: [{ target: "https://example.com" }],
		doctrines: [],
		limits: { concurrency: 2, roundLimit: 1, tokenLimit: null, timeLimitMin: null, maxRetries: 0 },
		gateMode: "auto",
		status: "paused",
	});
	const alice = store.createMember({ engineId: engine.id, role: "executor", name: "alice", handle: "alice" });
	const bob = store.createMember({ engineId: engine.id, role: "executor", name: "bob", handle: "bob" });
	const coordinator = store.createMember({
		engineId: engine.id,
		role: "coordinator",
		name: "lead",
		handle: "lead",
	});
	const assignment = store.createAssignment({
		engineId: engine.id,
		title: "登录面排查",
		objective: "验证登录接口的认证边界",
		target: null,
		ownerMemberId: alice.id,
		ownerName: alice.name,
	});
	store.upsertLocalBoardItem({
		engineId: engine.id,
		memberId: alice.id,
		assignmentId: assignment.id,
		goal: "确认登录接口边界",
		origin: `assignment:${assignment.id}，负责人:@alice`,
		kind: "fact",
		key: "login-endpoint",
		content: "POST /api/login",
	});
	store.upsertLocalBoardItem({
		engineId: engine.id,
		memberId: alice.id,
		assignmentId: assignment.id,
		goal: "确认登录接口边界",
		origin: `assignment:${assignment.id}，负责人:@alice`,
		kind: "dead_end",
		key: "default-creds",
		content: "admin/admin rejected",
	});
	store.close();

	send({ type: "engine_local_board", memberId: alice.id });
	const reply = await waitFor((message) => message.type === "engine_local_board" && message.memberId === alice.id);
	const boards = (reply as Extract<SentinelServerMessage, { type: "engine_local_board" }>).boards;
	expect(boards).toHaveLength(1);
	expect(boards[0]).toMatchObject({
		engineId: engine.id,
		memberId: alice.id,
		assignmentId: assignment.id,
		goal: "确认登录接口边界",
	});
	expect(boards[0]?.facts).toMatchObject([{ key: "login-endpoint", content: "POST /api/login" }]);
	expect(boards[0]?.deadEnds).toMatchObject([{ key: "default-creds", content: "admin/admin rejected" }]);
	expect(boards[0]?.intents).toEqual([]);
	expect(boards[0]?.hints).toEqual([]);

	// Another member, the coordinator, and an unknown member get an empty list, never somebody else's board.
	for (const memberId of [bob.id, coordinator.id, "member-missing"]) {
		send({ type: "engine_local_board", memberId });
		const other = await waitFor((message) => message.type === "engine_local_board" && message.memberId === memberId);
		expect((other as Extract<SentinelServerMessage, { type: "engine_local_board" }>).boards).toEqual([]);
	}
});
