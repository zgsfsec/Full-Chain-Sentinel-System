/**
 * Private per-executor local blackboard: CRUD/bounds, isolation, persistence,
 * workspace mirror, prompt injection (start/wake/conclude/compaction), sub-agent
 * read-only view, and fork_from copy-on-write inheritance.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSessionEvent, SessionManager, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test, vi } from "vitest";
import { EngineManager, type RuntimeAcquireMemberSession } from "../src/engine.ts";
import { EngineStore } from "../src/engine-store.ts";
import type {
	SentinelEngine,
	SentinelEngineCreateInput,
	SentinelEngineEvent,
	SentinelEngineLimits,
	SentinelProjectInfo,
	SentinelSwarmLocalBoard,
	SentinelSwarmMember,
	SentinelSwarmPost,
} from "../src/protocol.ts";
import { engineWorkspaceSegment, type MemberSessionOptions } from "../src/sentinel-session.ts";
import {
	buildForkLocalBoardSnapshot,
	formatLocalBoardDigest,
	LOCAL_BOARD_LIMITS,
	LOCAL_BOARD_MAX_ITEM_CHARS,
} from "../src/swarm-local-board.ts";
import { createLocalBoardTool } from "../src/swarm-tools.ts";

const LIMITS: SentinelEngineLimits = {
	concurrency: 2,
	roundLimit: 3,
	tokenLimit: null,
	timeLimitMin: null,
	maxRetries: 0,
};

function input(overrides: Partial<SentinelEngineCreateInput> = {}): SentinelEngineCreateInput {
	return {
		name: "本地小黑板测试",
		reportTemplateId: "builtin-pentest",
		targets: "10.0.0.5",
		doctrines: ["attack-defense-web"],
		presetOptional: true,
		limits: LIMITS,
		gateMode: "auto",
		...overrides,
	};
}

async function call(
	tool: ToolDefinition,
	params: Record<string, unknown>,
): Promise<{ text: string; isError: boolean }> {
	const result = await tool.execute("tool-1", params, undefined, undefined, {} as never);
	return {
		text: result.content.map((item) => (item.type === "text" ? item.text : "")).join(""),
		isError: result.isError === true,
	};
}

function toolNamed(tools: ToolDefinition[], name: string): ToolDefinition {
	const tool = tools.find((item) => item.name === name);
	if (!tool) throw new Error(`tool ${name} is not defined`);
	return tool;
}

async function drain(): Promise<void> {
	for (let index = 0; index < 80; index += 1) await Promise.resolve();
}

class FakeSession {
	readonly id: string;
	readonly prompts: string[] = [];
	readonly customMessages: Array<{ customType: string; content: string }> = [];
	readonly messages: unknown[] = [];
	isIdle = true;
	isStreaming = false;
	usage = { tokens: { input: 1, output: 1, total: 2 }, cost: 0 };
	private readonly holdPrompts: boolean;
	private finishers: Array<() => void> = [];
	private handlers = new Set<(event: AgentSessionEvent) => void>();

	constructor(id: string, options: { holdPrompts: boolean }) {
		this.id = id;
		this.holdPrompts = options.holdPrompts;
	}

	subscribe(handler: (event: AgentSessionEvent) => void): () => void {
		this.handlers.add(handler);
		return () => this.handlers.delete(handler);
	}

	getSessionStats() {
		return this.usage;
	}

	async prompt(text: string): Promise<void> {
		this.prompts.push(text);
		this.isIdle = false;
		this.isStreaming = true;
		if (this.holdPrompts) await new Promise<void>((resolve) => this.finishers.push(resolve));
	}

	async abort(): Promise<void> {
		for (const finish of this.finishers.splice(0)) finish();
	}

	async sendCustomMessage(message: { customType: string; content: string }): Promise<void> {
		this.customMessages.push({ customType: message.customType, content: message.content });
	}

	dispose(): void {}

	finish(): void {
		this.messages.push({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "" }] });
		this.finishers.shift()?.();
	}

	settle(): void {
		this.isIdle = true;
		this.isStreaming = false;
		this.messages.push({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] });
		for (const handler of [...this.handlers]) {
			handler({ type: "agent_settled", aborted: false } as AgentSessionEvent);
		}
	}

	emit(event: unknown): void {
		for (const handler of [...this.handlers]) handler(event as AgentSessionEvent);
	}
}

interface EngineLiveInternals {
	engine: SentinelEngine;
	coordinator?: FakeSession;
}

interface ManagerInternals {
	store: EngineStore;
	live: Map<string, EngineLiveInternals>;
	buildTimeoutConcludePrompt(engine: SentinelEngine, member: SentinelSwarmMember): string;
	coordinatorPort(entry: EngineLiveInternals): unknown;
}

function project(dir: string): SentinelProjectInfo {
	return { id: "p1", name: "测试项目", container: "", cwd: dir, executorKind: "local" };
}

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
});

interface Harness {
	dir: string;
	manager: EngineManager;
	internals: ManagerInternals;
	tasks: MemberSessionOptions[];
	posts: SentinelSwarmPost[];
	engineId: string;
	coordinator: FakeSession;
	attachCoordinator(): void;
	board(): SentinelEngine;
	post(body: string): Promise<void>;
	settle(name: string): Promise<void>;
	session(name: string): FakeSession;
	member(name: string): SentinelSwarmMember;
	use(name: string, tool: string, params?: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
}

async function setup(): Promise<Harness> {
	const dir = mkdtempSync(join(tmpdir(), "sentinel-swarm-local-board-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(
		join(dir, "projects.json"),
		JSON.stringify({ projects: [{ ...project(dir), workDir: dir, createdAt: "" }] }),
	);
	const tasks: MemberSessionOptions[] = [];
	const posts: SentinelSwarmPost[] = [];
	const sessions = new Map<string, FakeSession>();
	const hooks = {
		onChange: vi.fn(),
		onCoordinatorEvent: vi.fn(),
		onMemberEvent: vi.fn(),
		onPost: vi.fn((_engineId: string, post: SentinelSwarmPost) => posts.push(post)),
		archiveReport: vi.fn(async () => {}),
		beforeStart: vi.fn(async () => ({ ok: true as const })),
	};
	const acquire: RuntimeAcquireMemberSession = async (options) => {
		tasks.push(options);
		let session = sessions.get(options.memberId);
		if (!session) {
			session = new FakeSession(`session-${options.memberId}`, { holdPrompts: false });
			sessions.set(options.memberId, session);
		}
		const own = session;
		return {
			session,
			manager: { getSessionId: () => own.id } as unknown as SessionManager,
			release: () => {},
		};
	};
	const manager = new EngineManager(dir, hooks, acquire);
	cleanups.push(() => manager.dispose());
	const internals = manager as unknown as ManagerInternals;
	const coordinator = new FakeSession("session-coordinator", { holdPrompts: true });
	let release: () => void = () => {};
	hooks.beforeStart.mockImplementationOnce(
		() =>
			new Promise<{ ok: true }>((resolve) => {
				release = () => resolve({ ok: true });
			}),
	);
	const changes = hooks.onChange.mock.calls.length;
	const created = manager.createEngine(project(dir), input());
	await vi.waitFor(() => expect(hooks.onChange.mock.calls.length).toBeGreaterThan(changes));
	const stored = (hooks.onChange.mock.calls[changes]?.[0] ?? manager.listEngines()[0]) as SentinelEngine | undefined;
	if (!stored) throw new Error("Missing engine");
	const entry = internals.live.get(stored.id);
	if (!entry) throw new Error("Missing live engine");
	entry.coordinator = coordinator;
	release();
	await vi.waitFor(() => expect(coordinator.prompts.length).toBeGreaterThan(0));
	coordinator.finish();
	await created;
	await drain();

	const member = (name: string): SentinelSwarmMember => {
		const found = internals.store.listMembers(stored.id).find((item) => item.name === name);
		if (!found) throw new Error(`Missing member ${name}`);
		return found;
	};
	const session = (name: string): FakeSession => {
		const found = sessions.get(member(name).id);
		if (!found) throw new Error(`@${name} was never woken`);
		return found;
	};
	const h: Harness = {
		dir,
		manager,
		internals,
		tasks,
		posts,
		engineId: stored.id,
		coordinator,
		attachCoordinator: () => {
			entry.coordinator = coordinator;
		},
		board: () => manager.getEngine(stored.id) ?? stored,
		post: async (body) => {
			const port = internals.coordinatorPort(entry) as {
				post(input: { body: string }): Promise<{ post?: SentinelSwarmPost }>;
			};
			await port.post({ body });
			await drain();
		},
		settle: async (name) => {
			session(name).settle();
			await drain();
		},
		session,
		member,
		use: async (name, tool, params = {}) => {
			const options = [...tasks].reverse().find((ask) => ask.memberId === member(name).id);
			if (!options) throw new Error(`@${name} has no session`);
			const result = await call(toolNamed(options.memberTools, tool), params);
			await drain();
			return result;
		},
	};
	return h;
}

async function addWaiting(
	h: Harness,
	name: string,
	role: "executor" | "verifier" = "executor",
	extra: Record<string, unknown> = {},
): Promise<void> {
	const port = h.internals.coordinatorPort(h.internals.live.get(h.engineId) as EngineLiveInternals) as {
		addMember(input: Record<string, unknown>): Promise<{ error?: string; member?: SentinelSwarmMember }>;
		assign(input: Record<string, unknown>): Promise<{ error?: string; assignment?: { id: string } }>;
	};
	const { fork_from: forkFrom, ...rest } = extra;
	const res = await port.addMember({
		name,
		role,
		brief: `${name} 负责排查目标。`,
		...rest,
		...(forkFrom ? { forkFrom } : {}),
	});
	if (res.error) throw new Error(res.error);
	await drain();
	await h.settle(name);
}

async function assignTo(h: Harness, owner: string, title = `${owner} 的分工`): Promise<string> {
	const port = h.internals.coordinatorPort(h.internals.live.get(h.engineId) as EngineLiveInternals) as {
		assign(input: Record<string, unknown>): Promise<{ error?: string; assignment?: { id: string } }>;
	};
	const res = await port.assign({
		title,
		objective: "验证认证边界并留存证据",
		owner,
		target: null,
		scopeRules: "",
		criteria: ["提供复现请求与响应"],
		requiresReview: true,
	});
	if (res.error || !res.assignment) throw new Error(res.error ?? "assign failed");
	await drain();
	await h.settle(owner);
	return res.assignment.id;
}

describe("local board store", () => {
	test("CRUD, bounds, long-blob rejection, and reopen persistence", () => {
		const dir = mkdtempSync(join(tmpdir(), "sentinel-local-board-store-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const path = join(dir, "engines.db");
		const store = new EngineStore(path);
		const base = { engineId: "e1", memberId: "m1", assignmentId: "a1", goal: "排查登录", origin: "assignment:a1" };
		const created = store.ensureLocalBoard(base);
		expect(created.created).toBe(true);
		expect(created.board.facts).toEqual([]);

		const afterFact = store.upsertLocalBoardItem({ ...base, kind: "fact", key: "endpoint", content: "POST /login" });
		expect(afterFact.revision).toBe(2);
		const updated = store.upsertLocalBoardItem({
			...base,
			kind: "fact",
			key: "endpoint",
			content: "POST /api/login",
		});
		expect(updated.facts).toHaveLength(1);
		expect(updated.facts[0]?.content).toBe("POST /api/login");
		expect(updated.revision).toBe(3);
		expect(() =>
			store.upsertLocalBoardItem({
				...base,
				kind: "fact",
				key: "blob",
				content: "x".repeat(LOCAL_BOARD_MAX_ITEM_CHARS + 1),
			}),
		).toThrow(/工作区文件/);

		for (let index = 0; index < LOCAL_BOARD_LIMITS.dead_end; index += 1) {
			store.upsertLocalBoardItem({ ...base, kind: "dead_end", key: `d${index}`, content: `dead ${index}` });
		}
		expect(() =>
			store.upsertLocalBoardItem({ ...base, kind: "dead_end", key: "overflow", content: "one too many" }),
		).toThrow(/已达上限/);
		// Updating an existing key at the cap still works.
		expect(
			store.upsertLocalBoardItem({ ...base, kind: "dead_end", key: "d0", content: "still dead" }).deadEnds[0]
				?.content,
		).toBe("still dead");

		const removed = store.removeLocalBoardItem({ ...base, kind: "dead_end", key: "d0" });
		expect(removed.changed).toBe(true);
		expect(removed.board.deadEnds).toHaveLength(LOCAL_BOARD_LIMITS.dead_end - 1);
		expect(store.removeLocalBoardItem({ ...base, kind: "dead_end", key: "missing" }).changed).toBe(false);

		const cleared = store.clearLocalBoard({ ...base, kind: "fact" });
		expect(cleared.facts).toEqual([]);
		expect(cleared.deadEnds.length).toBeGreaterThan(0);
		const goalBoard = store.setLocalBoardGoal({ ...base, nextGoal: "聚焦登录绕过" });
		expect(goalBoard.goal).toBe("聚焦登录绕过");

		store.close();
		const reopened = new EngineStore(path);
		cleanups.push(() => reopened.close());
		const persisted = reopened.getLocalBoard("e1", "m1", "a1");
		expect(persisted).toBeDefined();
		expect(persisted?.goal).toBe("聚焦登录绕过");
		expect(persisted?.revision).toBe(goalBoard.revision);
		expect(persisted?.deadEnds).toHaveLength(LOCAL_BOARD_LIMITS.dead_end - 1);
	});

	test("assignment and member scoping is separate rows", () => {
		const dir = mkdtempSync(join(tmpdir(), "sentinel-local-board-scope-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const store = new EngineStore(join(dir, "engines.db"));
		cleanups.push(() => store.close());
		const a = store.upsertLocalBoardItem({
			engineId: "e1",
			memberId: "m1",
			assignmentId: "a1",
			goal: "g1",
			origin: "o1",
			kind: "fact",
			key: "k",
			content: "one",
		});
		expect(a.facts).toHaveLength(1);
		expect(store.getLocalBoard("e1", "m1", "a2")).toBeUndefined();
		expect(store.getLocalBoard("e1", "m2", "a1")).toBeUndefined();
	});

	test("fork snapshot merge is independent and bounded", () => {
		const parent = [
			{
				engineId: "e1",
				memberId: "parent",
				assignmentId: "a1",
				goal: "parent goal",
				origin: "o",
				facts: [{ key: "f1", content: "old", createdAt: 1, updatedAt: 1 }],
				intents: [{ key: "i1", content: "try sso", createdAt: 1, updatedAt: 1 }],
				deadEnds: [],
				hints: [],
				revision: 2,
				createdAt: 1,
				updatedAt: 2,
			},
		] satisfies SentinelSwarmLocalBoard[];
		const snapshot = buildForkLocalBoardSnapshot({
			engineId: "e1",
			memberId: "child",
			sourceMemberName: "parent",
			sourceBoards: parent,
		});
		expect(snapshot.origin).toBe("fork:@parent");
		expect(snapshot.facts[0]?.content).toBe("old");
		expect(snapshot.intents[0]?.content).toBe("try sso");
		snapshot.facts[0] = { ...snapshot.facts[0]!, content: "mutated" };
		expect(parent[0]?.facts[0]?.content).toBe("old");
	});

	test("digest stays within its character budget", () => {
		const board: SentinelSwarmLocalBoard = {
			engineId: "e1",
			memberId: "m1",
			assignmentId: "a1",
			goal: "g",
			origin: "o",
			facts: Array.from({ length: 20 }, (_, i) => ({
				key: `f${i}`,
				content: `fact ${i} ${"x".repeat(120)} => next-${i}a, next-${i}b`,
				createdAt: 1,
				updatedAt: 1,
			})),
			intents: Array.from({ length: 20 }, (_, i) => ({
				key: `i${i}`,
				content: `intent i${i} ${"y".repeat(120)}`,
				createdAt: 1,
				updatedAt: 1,
			})),
			deadEnds: Array.from({ length: 15 }, (_, i) => ({
				key: `d${i}`,
				content: `dead_end d${i} ${"z".repeat(100)}`,
				createdAt: 1,
				updatedAt: 1,
			})),
			hints: Array.from({ length: 10 }, (_, i) => ({
				key: `h${i}`,
				content: `hint ${i}`,
				createdAt: 1,
				updatedAt: 1,
			})),
			revision: 5,
			createdAt: 1,
			updatedAt: 2,
		};
		const digest = formatLocalBoardDigest(board, { mirrorPath: "/work/.swarm/local-board.md", maxChars: 1400 });
		expect(digest.length).toBeLessThanOrEqual(1400);
		expect(digest).toContain("/work/.swarm/local-board.md");
		expect(digest).toContain("未完成意图");
		expect(digest).toContain("已排除死路");
		expect(digest).toContain("已确认事实");
		// Leads tail and compact key index survive even when the board is full.
		expect(digest).toContain("=> next-");
		expect(digest).toContain("键：");
		// Usage line is reserved and never cut off.
		expect(digest).toContain("收尾/压缩前先刷新");
	});

	test("repeated key content collapses to a key-only compact line", () => {
		const board: SentinelSwarmLocalBoard = {
			engineId: "e1",
			memberId: "m1",
			assignmentId: "a1",
			goal: "g",
			origin: "o",
			facts: [
				{
					key: "GET-/api/start",
					content: "probe GET /api/start => GET /api/a, GET /api/b",
					createdAt: 1,
					updatedAt: 1,
				},
			],
			intents: Array.from({ length: 10 }, (_, i) => ({
				key: `GET-/api/workspace/branch-${i}`,
				content: `probe GET /api/workspace/branch-${i}`,
				createdAt: 1,
				updatedAt: 1,
			})),
			deadEnds: Array.from({ length: 15 }, (_, i) => ({
				key: `GET-/api/workspace/decoy-${i}`,
				content: `dead end: GET /api/workspace/decoy-${i}`,
				createdAt: 1,
				updatedAt: 1,
			})),
			hints: [],
			revision: 1,
			createdAt: 1,
			updatedAt: 1,
		};
		const digest = formatLocalBoardDigest(board, { mirrorPath: "/work/.swarm/local-board.md", maxChars: 1400 });
		expect(digest.length).toBeLessThanOrEqual(1400);
		// Deduplicated lines are `- KEY` (no repeated "probe"/"dead end" payload).
		expect(digest).toContain("- GET-/api/workspace/branch-0\n");
		expect(digest).not.toContain("probe GET");
		expect(digest).toContain("- GET-/api/workspace/decoy-0");
		expect(digest).not.toContain("dead end: GET");
		expect(digest).toContain("=> GET /api/a, GET /api/b");
	});

	test("tiny digest budget still keeps mirror path and usage, and shows keys", () => {
		const board: SentinelSwarmLocalBoard = {
			engineId: "e1",
			memberId: "m1",
			assignmentId: "a1",
			goal: "G".repeat(280),
			origin: "O".repeat(380),
			facts: [
				{ key: "f1", content: "fact one => next-a", createdAt: 1, updatedAt: 1 },
				{ key: "f2", content: "fact two => next-b", createdAt: 1, updatedAt: 1 },
			],
			intents: Array.from({ length: 6 }, (_, i) => ({
				key: `i${i}`,
				content: `intent ${i} ${"y".repeat(200)}`,
				createdAt: 1,
				updatedAt: 1,
			})),
			deadEnds: Array.from({ length: 6 }, (_, i) => ({
				key: `d${i}`,
				content: `dead_end ${i} ${"z".repeat(200)}`,
				createdAt: 1,
				updatedAt: 1,
			})),
			hints: [],
			revision: 1,
			createdAt: 1,
			updatedAt: 1,
		};
		const tiny = formatLocalBoardDigest(board, {
			mirrorPath: "/work/engines/engine-1/members/ws/.swarm/local-board.md",
			note: "N".repeat(180),
			maxChars: 240,
		});
		expect(tiny.length).toBeLessThanOrEqual(240);
		expect(tiny).toContain("/work/engines/engine-1/members/ws/.swarm/local-board.md");
		expect(tiny).toContain("local_board");
		expect(tiny).toContain("键：");
		const medium = formatLocalBoardDigest(board, {
			mirrorPath: "/work/.swarm/local-board.md",
			maxChars: 600,
		});
		expect(medium.length).toBeLessThanOrEqual(600);
		expect(medium).toContain("/work/.swarm/local-board.md");
		// Even at low budget, some intent/dead_end keys stay visible via compact key lines.
		expect(medium).toMatch(/i\d/);
		expect(medium).toMatch(/d\d/);
	});

	test("batch upsert applies atomically and counts as one revision", async () => {
		const dir = mkdtempSync(join(tmpdir(), "sentinel-local-board-batch-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const store = new EngineStore(join(dir, "engines.db"));
		cleanups.push(() => store.close());
		const base = { engineId: "e1", memberId: "m1", assignmentId: "a1", goal: "g", origin: "o" };
		const board = store.upsertLocalBoardItems({
			...base,
			items: [
				{ kind: "fact", key: "a", content: "fact a" },
				{ kind: "intent", key: "b", content: "intent b" },
				{ kind: "dead_end", key: "c", content: "dead c" },
			],
		});
		expect(board.facts).toHaveLength(1);
		expect(board.intents).toHaveLength(1);
		expect(board.deadEnds).toHaveLength(1);
		expect(board.revision).toBe(2);

		let calls = 0;
		const tool = createLocalBoardTool({
			readLocalBoard: () => ({ board }),
			upsertLocalBoardItem: () => {
				calls += 1;
				return { board };
			},
			upsertLocalBoardItems: () => {
				calls += 1;
				return { board };
			},
			concludeLocalBoardIntent: () => {
				calls += 1;
				return { board };
			},
			removeLocalBoardItem: () => ({ board }),
			clearLocalBoard: () => ({ board }),
			setLocalBoardGoal: () => ({ board }),
		});
		const result = await call(tool, {
			action: "upsert",
			items: [
				{ kind: "fact", key: "a", content: "fact a2" },
				{ kind: "hint", key: "d", content: "hint d" },
			],
		});
		expect(result.isError).toBe(false);
		expect(calls).toBe(1);
	});

	test("conclude closes an intent and writes the resulting fact in one transaction", () => {
		const dir = mkdtempSync(join(tmpdir(), "sentinel-local-board-conclude-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const store = new EngineStore(join(dir, "engines.db"));
		cleanups.push(() => store.close());
		const base = { engineId: "e1", memberId: "m1", assignmentId: "a1", goal: "g", origin: "o" };
		const withIntent = store.upsertLocalBoardItem({
			...base,
			kind: "intent",
			key: "probe-sso",
			content: "try SSO callback state reuse",
		});
		expect(withIntent.revision).toBe(2);
		const concluded = store.concludeLocalBoardIntent({
			...base,
			intentKey: "probe-sso",
			factKey: "sso-state-reuse",
			content: "state reuse grants admin session",
		});
		expect(concluded.intents).toEqual([]);
		expect(concluded.facts).toMatchObject([{ key: "sso-state-reuse", content: "state reuse grants admin session" }]);
		// One atomic call counts as one revision bump, not one per item.
		expect(concluded.revision).toBe(3);

		// Default fact key is the intent key.
		store.upsertLocalBoardItem({ ...base, kind: "intent", key: "check-logout", content: "logout token" });
		const defaultKey = store.concludeLocalBoardIntent({
			...base,
			intentKey: "check-logout",
			content: "token still valid after logout",
		});
		expect(defaultKey.facts.some((item) => item.key === "check-logout")).toBe(true);

		// A missing intent fails and leaves the board unchanged.
		const before = store.getLocalBoard("e1", "m1", "a1");
		expect(() => store.concludeLocalBoardIntent({ ...base, intentKey: "missing", content: "nope" })).toThrow(
			/不存在/,
		);
		expect(store.getLocalBoard("e1", "m1", "a1")).toEqual(before);

		// A fact-cap rejection rolls the intent removal back too.
		store.clearLocalBoard({ ...base });
		for (let index = 0; index < LOCAL_BOARD_LIMITS.fact; index += 1) {
			store.upsertLocalBoardItem({ ...base, kind: "fact", key: `f${index}`, content: `fact ${index}` });
		}
		store.upsertLocalBoardItem({ ...base, kind: "intent", key: "overflow", content: "still open" });
		const full = store.getLocalBoard("e1", "m1", "a1");
		expect(() => store.concludeLocalBoardIntent({ ...base, intentKey: "overflow", content: "new fact" })).toThrow(
			/已达上限/,
		);
		expect(store.getLocalBoard("e1", "m1", "a1")).toEqual(full);
	});
});

describe("local board engine integration", () => {
	test("isolates boards per member/assignment, mirrors to workspace, and injects prompt summaries", async () => {
		const h = await setup();
		await addWaiting(h, "alice");
		expect(
			h.tasks.find((ask) => ask.memberId === h.member("alice").id)?.memberTools.map((tool) => tool.name),
		).toContain("local_board");
		const aliceAssignment = await assignTo(h, "alice", "alice 第一项");
		const aliceOptions = [...h.tasks].reverse().find((ask) => ask.memberId === h.member("alice").id);
		expect(aliceOptions?.subagentLocalBoardPrompt).toContain("执行者私有小黑板");
		expect(aliceOptions?.subagentLocalBoardTools?.some((tool) => tool.name === "local_board")).toBe(true);

		const assignmentBefore = h.internals.store.getAssignment(aliceAssignment);
		expect(assignmentBefore?.ownerName).toBe("alice");
		const postsBefore = h.posts.length;
		const deliveriesBefore = h.internals.store.listEngineDeliveries(h.engineId).length;

		// Alice wakes on the assignment, records entries while working.
		expect(h.session("alice").prompts.at(-1)).toContain("【执行者私有小黑板");
		const upsert = await h.use("alice", "local_board", {
			action: "upsert",
			kind: "fact",
			key: "login-endpoint",
			content: "POST /api/login returns 401 without token",
		});
		expect(upsert.isError).toBe(false);
		expect(upsert.text).toContain("已写入 [fact:login-endpoint]");
		await h.use("alice", "local_board", {
			action: "upsert",
			kind: "intent",
			key: "sso-bypass",
			content: "test SSO callback state reuse for admin session",
		});
		await h.use("alice", "local_board", {
			action: "upsert",
			kind: "dead_end",
			key: "default-creds",
			content: "admin/admin, root/root, test/test all rejected",
		});
		await h.use("alice", "local_board", {
			action: "upsert",
			kind: "hint",
			key: "error-leak",
			content: "stack trace mentions /internal/debug on 500",
		});

		// No global broadcast, lock, delivery, or wake from local board writes.
		expect(h.posts.length).toBe(postsBefore);
		expect(h.internals.store.listEngineDeliveries(h.engineId).length).toBe(deliveriesBefore);
		expect(h.internals.store.listResourceLocks(h.engineId)).toEqual([]);
		await h.settle("alice");

		const board = h.internals.store.getLocalBoard(h.engineId, h.member("alice").id, aliceAssignment);
		expect(board?.facts).toHaveLength(1);
		expect(board?.intents[0]?.key).toBe("sso-bypass");
		expect(board?.deadEnds[0]?.key).toBe("default-creds");
		expect(board?.hints[0]?.key).toBe("error-leak");

		const mirror = join(
			h.dir,
			"engines",
			engineWorkspaceSegment(h.engineId),
			"members",
			"alice",
			".swarm",
			"local-board.md",
		);
		// alice has no explicit workspace in this test, so the mirror lives under the project .swarm dir
		// keyed by the opaque member id (not the guessable handle).
		const sharedMirror = join(h.dir, ".swarm", "local-boards", h.member("alice").id, "local-board.md");
		expect(existsSync(mirror) || existsSync(sharedMirror)).toBe(true);
		const mirrorText = readFileSync(existsSync(mirror) ? mirror : sharedMirror, "utf8");
		expect(mirrorText).toContain("POST /api/login returns 401 without token");
		expect(mirrorText).toContain("sso-bypass");
		expect(mirrorText).toContain("dead_end");

		// Next wake prompt carries the compact digest and mirror path.
		await h.post("@alice 继续排查");
		const wakePrompt = h.session("alice").prompts.at(-1) ?? "";
		expect(wakePrompt).toContain("sso-bypass");
		expect(wakePrompt).toContain("default-creds");
		expect(wakePrompt).toContain("login-endpoint");
		expect(wakePrompt).toContain("local-board.md");
		expect(wakePrompt.length).toBeLessThan(6000);
		await h.settle("alice");

		// Another executor cannot read or write Alice's board through her assignment id.
		await addWaiting(h, "bob");
		const bobAssignment = await assignTo(h, "bob", "bob 的分工");
		const crossRead = await h.use("bob", "local_board", { action: "get", assignment_id: aliceAssignment });
		expect(crossRead.isError).toBe(true);
		expect(crossRead.text).toContain("不属于你");
		const crossWrite = await h.use("bob", "local_board", {
			action: "upsert",
			assignment_id: aliceAssignment,
			kind: "fact",
			key: "steal",
			content: "nope",
		});
		expect(crossWrite.isError).toBe(true);
		const bobOwn = await h.use("bob", "local_board", { action: "get", assignment_id: bobAssignment });
		expect(bobOwn.isError).toBe(false);
		expect(bobOwn.text).not.toContain("login-endpoint");

		// A second assignment for Alice gets its own empty board (no cross-assignment reuse).
		await h.settle("bob");
		const aliceSecond = await assignTo(h, "alice", "alice 第二项");
		const secondBoard = await h.use("alice", "local_board", { action: "get", assignment_id: aliceSecond });
		expect(secondBoard.isError).toBe(false);
		expect(secondBoard.text).not.toContain("login-endpoint");
		const firstAgain = await h.use("alice", "local_board", { action: "get", assignment_id: aliceAssignment });
		expect(firstAgain.text).toContain("login-endpoint");

		// The operator read returns this member's boards by assignment, and only this member's.
		const aliceBoards = h.manager.localBoardsForMember(h.member("alice").id);
		expect(aliceBoards.map((item) => item.assignmentId).sort()).toEqual([aliceAssignment, aliceSecond].sort());
		const firstBoardView = aliceBoards.find((item) => item.assignmentId === aliceAssignment);
		expect(firstBoardView?.facts.map((item) => item.key)).toEqual(["login-endpoint"]);
		expect(firstBoardView?.intents.map((item) => item.key)).toEqual(["sso-bypass"]);
		expect(firstBoardView?.deadEnds.map((item) => item.key)).toEqual(["default-creds"]);
		expect(firstBoardView?.hints.map((item) => item.key)).toEqual(["error-leak"]);
		const bobBoards = h.manager.localBoardsForMember(h.member("bob").id);
		expect(bobBoards.every((item) => item.memberId === h.member("bob").id)).toBe(true);
		expect(bobBoards.some((item) => item.assignmentId === aliceAssignment)).toBe(false);
		expect(bobBoards.some((item) => item.facts.some((fact) => fact.key === "login-endpoint"))).toBe(false);
		const coordinatorMember = h.internals.store.listMembers(h.engineId).find((item) => item.role === "coordinator");
		expect(h.manager.localBoardsForMember(coordinatorMember?.id ?? "")).toEqual([]);
		expect(h.manager.localBoardsForMember("member-does-not-exist")).toEqual([]);

		// Coordinator and verifier never mount local_board.
		const coordinatorPort = h.internals.coordinatorPort(h.internals.live.get(h.engineId) as EngineLiveInternals);
		void coordinatorPort;
		await addWaiting(h, "vera", "verifier");
		const veraTools = [...h.tasks].reverse().find((ask) => ask.memberId === h.member("vera").id)?.memberTools ?? [];
		expect(veraTools.map((tool) => tool.name)).not.toContain("local_board");
	});

	test("an executor concludes an intent into a fact through local_board, visible to the operator", async () => {
		const h = await setup();
		await addWaiting(h, "alice");
		const assignment = await assignTo(h, "alice", "alice 结案测试");
		const openIntent = await h.use("alice", "local_board", {
			action: "upsert",
			kind: "intent",
			key: "probe-sso",
			content: "test SSO state reuse",
		});
		expect(openIntent.isError).toBe(false);
		const result = await h.use("alice", "local_board", {
			action: "conclude",
			key: "probe-sso",
			fact_key: "sso-reuse",
			content: "state reuse grants admin session",
		});
		expect(result.isError).toBe(false);
		expect(result.text).toContain("已结案意图 [intent:probe-sso] → 事实 [fact:sso-reuse]");
		expect(result.text).toContain("rev 3");

		const board = h.manager
			.localBoardsForMember(h.member("alice").id)
			.find((item) => item.assignmentId === assignment);
		expect(board?.intents).toEqual([]);
		expect(board?.facts).toMatchObject([{ key: "sso-reuse", content: "state reuse grants admin session" }]);

		// The mirror is refreshed with the resulting fact and without the closed intent.
		const mirror = join(h.dir, ".swarm", "local-boards", h.member("alice").id, "local-board.md");
		expect(existsSync(mirror)).toBe(true);
		const mirrorText = readFileSync(mirror, "utf8");
		expect(mirrorText).toContain("sso-reuse");
		expect(mirrorText).not.toContain("probe-sso");

		// Concluding a missing intent fails without changing the board.
		const missing = await h.use("alice", "local_board", {
			action: "conclude",
			key: "no-such-intent",
			content: "should not be written",
		});
		expect(missing.isError).toBe(true);
		expect(missing.text).toContain("不存在");
		const afterMissing = h.manager
			.localBoardsForMember(h.member("alice").id)
			.find((item) => item.assignmentId === assignment);
		expect(afterMissing?.facts).toEqual(board?.facts);
	});

	test("fork_from inherits a copy-on-write snapshot consumed by the first assignment", async () => {
		const h = await setup();
		await addWaiting(h, "parent");
		const parentAssignment = await assignTo(h, "parent", "parent 分工");
		await h.use("parent", "local_board", {
			action: "upsert",
			assignment_id: parentAssignment,
			kind: "fact",
			key: "shared-fact",
			content: "parent confirmed /admin/debug",
		});
		await h.use("parent", "local_board", {
			action: "upsert",
			assignment_id: parentAssignment,
			kind: "intent",
			key: "parent-intent",
			content: "probe PUT /admin/debug",
		});
		await h.settle("parent");

		await addWaiting(h, "child", "executor", { fork_from: "parent" });
		// The pending fork copy is an internal scope, never an assignment board shown to the operator.
		expect(h.manager.localBoardsForMember(h.member("child").id)).toEqual([]);
		const childAssignment = await assignTo(h, "child", "child 第一项");
		expect(h.manager.localBoardsForMember(h.member("child").id).map((item) => item.assignmentId)).toEqual([
			childAssignment,
		]);
		const inherited = await h.use("child", "local_board", { action: "get", assignment_id: childAssignment });
		expect(inherited.isError).toBe(false);
		expect(inherited.text).toContain("parent confirmed /admin/debug");
		expect(inherited.text).toContain("probe PUT /admin/debug");

		await h.use("child", "local_board", {
			action: "upsert",
			assignment_id: childAssignment,
			kind: "fact",
			key: "shared-fact",
			content: "child changed this copy",
		});
		await h.use("child", "local_board", {
			action: "upsert",
			assignment_id: childAssignment,
			kind: "fact",
			key: "child-only",
			content: "child-only fact",
		});
		const parentBoard = h.internals.store.getLocalBoard(h.engineId, h.member("parent").id, parentAssignment);
		expect(parentBoard?.facts.find((item) => item.key === "shared-fact")?.content).toBe(
			"parent confirmed /admin/debug",
		);
		expect(parentBoard?.facts.some((item) => item.key === "child-only")).toBe(false);
		const childBoard = h.internals.store.getLocalBoard(h.engineId, h.member("child").id, childAssignment);
		expect(childBoard?.origin).toContain("fork 继承自 @parent");

		await h.settle("child");
		const childSecond = await assignTo(h, "child", "child 第二项");
		const second = await h.use("child", "local_board", { action: "get", assignment_id: childSecond });
		expect(second.isError).toBe(false);
		expect(second.text).not.toContain("parent confirmed /admin/debug");
	});

	test("sub-agent read-only view, compaction re-injection, and conclude prompt flush reminder", async () => {
		const h = await setup();
		await addWaiting(h, "alice", "executor", { workspace: "alice-ws" });
		const assignment = await assignTo(h, "alice", "alice 的分工");
		await h.use("alice", "local_board", {
			action: "upsert",
			assignment_id: assignment,
			kind: "fact",
			key: "ws-fact",
			content: "workspace mirror fact",
		});
		await h.use("alice", "local_board", {
			action: "upsert",
			assignment_id: assignment,
			kind: "dead_end",
			key: "ws-dead",
			content: "legacy path 404",
		});
		await h.settle("alice");
		await h.post("@alice 继续排查并执行子任务");
		// Alice is now working on the new wake, so the latest acquire already carries the refreshed digest.

		// Workspace mirror exists inside the isolated workspace.
		const workspaceMirror = join(
			h.dir,
			"engines",
			engineWorkspaceSegment(h.engineId),
			"members",
			"alice-ws",
			".swarm",
			"local-board.md",
		);
		expect(existsSync(workspaceMirror)).toBe(true);
		expect(readFileSync(workspaceMirror, "utf8")).toContain("workspace mirror fact");

		// Sub-agent wiring recorded on the latest acquire: digest + read-only tool.
		const options = [...h.tasks].reverse().find((ask) => ask.memberId === h.member("alice").id);
		expect(options?.subagentLocalBoardPrompt).toContain("ws-fact");
		expect(options?.subagentLocalBoardPrompt).toContain(".swarm/local-board.md");
		const readOnlyTool = toolNamed(options?.subagentLocalBoardTools ?? [], "local_board");
		const readOnlyGet = await call(readOnlyTool, { action: "get" });
		expect(readOnlyGet.isError).toBe(false);
		expect(readOnlyGet.text).toContain("workspace mirror fact");
		const readOnlyWrite = await call(readOnlyTool, {
			action: "upsert",
			kind: "fact",
			key: "x",
			content: "y",
		});
		expect(readOnlyWrite.isError).toBe(true);
		expect(readOnlyWrite.text).toContain("只读");

		// Compaction events inject the local-board digest back into the session.
		const working = h.session("alice");
		working.emit({ type: "compaction_start", reason: "threshold" });
		working.emit({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: true });
		await drain();
		const injected = working.customMessages.find((message) => message.customType === "swarm-local-board-digest");
		expect(injected).toBeDefined();
		expect(injected?.content).toContain("ws-fact");
		expect(injected?.content).toContain("legacy path 404");
		const events = h.internals.store.listEvents(h.member("alice").id);
		expect(
			events.some(
				(event: SentinelEngineEvent) => event.kind === "status" && (event.note ?? "").includes("上下文压缩"),
			),
		).toBe(true);
		await h.settle("alice");

		// Timeout conclude prompt includes both digest and explicit flush instruction.
		const concludePrompt = h.internals.buildTimeoutConcludePrompt(h.board(), h.member("alice"));
		expect(concludePrompt).toContain("local_board");
		expect(concludePrompt).toContain("ws-fact");
		expect(concludePrompt).toContain("flush");
		expect(concludePrompt).toContain(".swarm/local-board.md");
	});

	test("read-only tool factory rejects writes even without a readOnly wrapper port", async () => {
		let called = 0;
		const port = {
			readLocalBoard: () => {
				called += 1;
				return { board: undefined, error: "none" };
			},
			upsertLocalBoardItem: () => {
				called += 1;
				return { error: "should not be called" };
			},
			concludeLocalBoardIntent: () => {
				called += 1;
				return { error: "should not be called" };
			},
			removeLocalBoardItem: () => {
				called += 1;
				return { error: "should not be called" };
			},
			clearLocalBoard: () => {
				called += 1;
				return { error: "should not be called" };
			},
			setLocalBoardGoal: () => {
				called += 1;
				return { error: "should not be called" };
			},
		};
		const readOnly = createLocalBoardTool(port, { readOnly: true });
		const result = await call(readOnly, { action: "upsert", kind: "fact", key: "k", content: "v" });
		expect(result.isError).toBe(true);
		const conclude = await call(readOnly, { action: "conclude", key: "intent-k", content: "fact v" });
		expect(conclude.isError).toBe(true);
		expect(conclude.text).toContain("只读");
		expect(called).toBe(0);
	});
});
