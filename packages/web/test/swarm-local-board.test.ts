/**
 * Private per-executor local blackboard: CRUD/bounds, isolation, persistence,
 * workspace mirror, prompt injection (start/wake/conclude/compaction), sub-agent
 * read-only view, and fork_from copy-on-write inheritance.
 */

import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSessionEvent, SessionManager, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test, vi } from "vitest";
import { EngineManager, type RuntimeAcquireMemberSession } from "../src/engine.ts";
import { EngineStore } from "../src/engine-store.ts";
import {
	createExploreIntentsTool,
	type IntentChildRunRequest,
	type SwarmIntentDispatchPort,
} from "../src/intent-dispatch-tool.ts";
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
	applyLocalBoardBatch,
	buildForkLocalBoardSnapshot,
	cloneForkSnapshotForAssignment,
	cloneLocalBoardForCarryForward,
	concludeLocalBoardIntentOnBoard,
	createEmptyLocalBoard,
	formatLocalBoardDigest,
	formatLocalBoardDigestParts,
	formatLocalBoardPointer,
	LOCAL_BOARD_FORK_SCOPE,
	LOCAL_BOARD_LIMITS,
	LOCAL_BOARD_MAX_INTENT_REQUIRES,
	LOCAL_BOARD_MAX_ITEM_CHARS,
	normalizeStoredLocalBoardItems,
	removeLocalBoardItemOnBoard,
	upsertLocalBoardItemOnBoard,
} from "../src/swarm-local-board.ts";
import type { LocalBoardCheckpointInput, LocalBoardCheckpointResult } from "../src/swarm-member-runner.ts";
import { createLocalBoardTool, type SwarmLocalBoardPort } from "../src/swarm-tools.ts";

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
		// These tests exercise verifier local-board behavior, so keep verifiers on explicitly.
		verifiersEnabled: true,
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

function localBoardRowCount(store: EngineStore): number {
	const db = (store as unknown as { db: { prepare(sql: string): { get(): { count: number } } } }).db;
	return db.prepare("SELECT COUNT(*) AS count FROM swarm_local_boards").get().count;
}

async function drain(): Promise<void> {
	for (let index = 0; index < 80; index += 1) await Promise.resolve();
}

class FakeSession {
	readonly id: string;
	readonly prompts: string[] = [];
	readonly customMessages: Array<{
		customType: string;
		content: string;
		display?: boolean;
		details?: unknown;
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" };
	}> = [];
	failNextCustomMessages = 0;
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

	async sendCustomMessage(
		message: { customType: string; content: string; display?: boolean; details?: unknown },
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void> {
		if (this.failNextCustomMessages > 0) {
			this.failNextCustomMessages -= 1;
			throw new Error("custom message failed");
		}
		this.customMessages.push({
			customType: message.customType,
			content: message.content,
			display: message.display,
			details: message.details,
			...(options ? { options } : {}),
		});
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
	createLocalBoardCheckpointHook(
		entry: EngineLiveInternals,
		memberId: string,
	): (input: LocalBoardCheckpointInput) => LocalBoardCheckpointResult | undefined;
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

async function setup(overrides: Partial<SentinelEngineCreateInput> = {}): Promise<Harness> {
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
	const created = manager.createEngine(project(dir), input(overrides));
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

async function assignTo(
	h: Harness,
	owner: string,
	title = `${owner} 的分工`,
	options: { parallelIntents?: boolean } = {},
): Promise<string> {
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
		...(options.parallelIntents ? { parallelIntents: true } : {}),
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
		// v4 default evicts the least-recently-updated item instead of refusing.
		const overflowed = store.upsertLocalBoardItem({
			...base,
			kind: "dead_end",
			key: "overflow",
			content: "one too many",
		});
		expect(overflowed.deadEnds).toHaveLength(LOCAL_BOARD_LIMITS.dead_end);
		expect(overflowed.deadEnds.some((item) => item.key === "d0")).toBe(false);
		expect(overflowed.deadEnds.some((item) => item.key === "overflow")).toBe(true);
		// Updating an existing key at the cap still works and does not evict.
		const updatedDead = store.upsertLocalBoardItem({
			...base,
			kind: "dead_end",
			key: "d1",
			content: "still dead",
		});
		expect(updatedDead.deadEnds.find((item) => item.key === "d1")?.content).toBe("still dead");
		expect(updatedDead.deadEnds).toHaveLength(LOCAL_BOARD_LIMITS.dead_end);

		const removed = store.removeLocalBoardItem({ ...base, kind: "dead_end", key: "d1" });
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
		expect(snapshot.facts[0]?.source).toBe("fork");
		expect(snapshot.intents[0]?.content).toBe("try sso");
		expect(snapshot.intents[0]?.source).toBe("fork");
		const cloned = cloneForkSnapshotForAssignment(snapshot, {
			memberId: "child",
			assignmentId: "a2",
			goal: "child goal",
			origin: "assignment:a2",
			sourceMemberName: "parent",
		});
		expect(cloned.facts[0]?.source).toBe("fork");
		expect(cloned.intents[0]?.source).toBe("fork");
		snapshot.facts[0] = { ...snapshot.facts[0]!, content: "mutated" };
		expect(parent[0]?.facts[0]?.content).toBe("old");
		expect(cloned.facts[0]?.content).toBe("old");
	});

	test("same-member carry-forward deep-copies items/requires and keeps the source independent", () => {
		const source = createEmptyLocalBoard({
			engineId: "e1",
			memberId: "m1",
			assignmentId: "a1",
			goal: "old goal",
			origin: "assignment:a1，负责人:@alice",
			now: 1,
		});
		const withItems = upsertLocalBoardItemOnBoard(
			upsertLocalBoardItemOnBoard(
				source,
				{
					kind: "intent",
					key: "wait",
					content: "wait on fact",
					status: "blocked",
					requires: ["f2"],
				},
				2,
			),
			{ kind: "fact", key: "f1", content: "fact one", source: "auto" },
			3,
		);
		const carried = cloneLocalBoardForCarryForward(withItems, {
			memberId: "m1",
			assignmentId: "a2",
			goal: "[a2] new goal",
			origin: "assignment:a2，负责人:@alice",
			now: 4,
		});
		expect(carried.goal).toBe("[a2] new goal");
		expect(carried.origin).toContain("carry-forward 继承自分工 a1");
		expect(carried.origin).toContain("源 origin: assignment:a1");
		expect(carried.facts[0]).toMatchObject({ key: "f1", content: "fact one", source: "auto" });
		expect(carried.intents[0]).toMatchObject({ key: "wait", status: "blocked", requires: ["f2"] });
		carried.intents[0]!.requires!.push("f3");
		carried.facts[0]!.content = "changed";
		expect(withItems.intents[0]?.requires).toEqual(["f2"]);
		expect(withItems.facts[0]?.content).toBe("fact one");
	});

	test("updating an existing intent without requires/status preserves blocked requirements and auto-unblocks on fact write", () => {
		let board = createEmptyLocalBoard({
			engineId: "e1",
			memberId: "m1",
			assignmentId: "a1",
			goal: "g",
			origin: "o",
			now: 1,
		});
		board = upsertLocalBoardItemOnBoard(
			board,
			{ kind: "intent", key: "wait", content: "v1", status: "blocked", requires: ["F1"] },
			2,
		);
		const single = upsertLocalBoardItemOnBoard(board, { kind: "intent", key: "wait", content: "v2" }, 3);
		expect(single.intents[0]).toMatchObject({
			key: "wait",
			content: "v2",
			status: "blocked",
			requires: ["F1"],
		});
		const batch = applyLocalBoardBatch(
			single,
			[
				{ op: "upsert", kind: "intent", key: "wait", content: "v3" },
				{ op: "upsert", kind: "fact", key: "f1", content: "resolved" },
			],
			4,
		);
		expect(batch.results.every((item) => item.ok)).toBe(true);
		expect(batch.board.intents.find((item) => item.key === "wait")).toMatchObject({
			content: "v3",
			status: "open",
			requires: [],
		});
		// Explicit requires (even empty) still overwrite as requested.
		const cleared = upsertLocalBoardItemOnBoard(
			board,
			{ kind: "intent", key: "wait", content: "v2", requires: [] },
			5,
		);
		expect(cleared.intents[0]?.requires).toEqual([]);
	});

	test("digest never slices a mirror path and accounts for facts under tight budgets", () => {
		const mirrorPath = `/very/long/path/${"x".repeat(120)}/.swarm/local-board.md`;
		const base = createEmptyLocalBoard({
			engineId: "e1",
			memberId: "m1",
			assignmentId: "a1",
			goal: "g",
			origin: "o",
			now: 1,
		});
		const emptyParts = formatLocalBoardDigestParts(base, {
			maxChars: 240,
			mirrorPath,
			note: "N".repeat(180),
		});
		expect(emptyParts.text).toContain(mirrorPath);
		expect(emptyParts.chars).toBe(emptyParts.text.length);

		const smallBoard: SentinelSwarmLocalBoard = {
			...base,
			revision: 2,
			facts: [{ key: "f1", content: "fact content", createdAt: 2, updatedAt: 2 }],
			intents: [{ key: "i1", content: "intent content", status: "open", requires: [], createdAt: 2, updatedAt: 2 }],
			deadEnds: [{ key: "d1", content: "dead end content", createdAt: 2, updatedAt: 2 }],
			hints: [{ key: "h1", content: "hint content", createdAt: 2, updatedAt: 2 }],
		};
		const parts = formatLocalBoardDigestParts(smallBoard, {
			maxChars: 240,
			mirrorPath,
			note: "N".repeat(180),
		});
		expect(parts.text).toContain(mirrorPath);
		expect(parts.text).not.toContain("N".repeat(40));
		expect(parts.chars).toBe(parts.text.length);

		const manyFacts: SentinelSwarmLocalBoard = {
			...base,
			revision: 3,
			facts: Array.from({ length: 40 }, (_, i) => ({
				key: `fact-${i}`,
				content: `fact content ${i}`,
				createdAt: i + 1,
				updatedAt: i + 1,
			})),
			intents: Array.from({ length: 15 }, (_, i) => ({
				key: `intent-${i}`,
				content: `intent content ${i}`,
				status: "open" as const,
				requires: [],
				createdAt: i + 1,
				updatedAt: i + 1,
			})),
			deadEnds: Array.from({ length: 15 }, (_, i) => ({
				key: `dead-${i}`,
				content: `dead end content ${i}`,
				createdAt: i + 1,
				updatedAt: i + 1,
			})),
			hints: Array.from({ length: 10 }, (_, i) => ({
				key: `hint-${i}`,
				content: `hint content ${i}`,
				createdAt: i + 1,
				updatedAt: i + 1,
			})),
		};
		const tight = formatLocalBoardDigestParts(manyFacts, {
			maxChars: 240,
			mirrorPath,
			note: "N".repeat(180),
		});
		expect(tight.text).toContain(mirrorPath);
		expect(tight.chars).toBe(tight.text.length);
		expect(tight.included.fact.length + tight.overflow.fact.length).toBe(40);
		expect(new Set([...tight.included.fact, ...tight.overflow.fact]).size).toBe(40);
		expect(tight.included.intent.length + tight.overflow.intent.length).toBe(15);
		expect(tight.included.dead_end.length + tight.overflow.dead_end.length).toBe(15);
		expect(tight.included.hint.length + tight.overflow.hint.length).toBe(10);
	});

	test("non-empty digest prefers mirror over title-only at 200/180/160 budgets", () => {
		const mirrorPath = `/${"m".repeat(157)}`;
		expect(mirrorPath.length).toBe(158);
		const board: SentinelSwarmLocalBoard = {
			...createEmptyLocalBoard({
				engineId: "e1",
				memberId: "m1",
				assignmentId: "assign-123",
				goal: "g",
				origin: "o",
				now: 1,
			}),
			revision: 7,
			facts: [{ key: "f1", content: "fact content", createdAt: 2, updatedAt: 2 }],
			intents: [{ key: "i1", content: "intent content", status: "open", requires: [], createdAt: 2, updatedAt: 2 }],
			deadEnds: [{ key: "d1", content: "dead end content", createdAt: 2, updatedAt: 2 }],
			hints: [{ key: "h1", content: "hint content", createdAt: 2, updatedAt: 2 }],
		};
		for (const maxChars of [200, 180]) {
			const parts = formatLocalBoardDigestParts(board, { maxChars, mirrorPath });
			expect(parts.text).toContain(mirrorPath);
			expect(parts.chars).toBe(parts.text.length);
			expect(parts.text.length).toBeLessThanOrEqual(maxChars);
		}
		// mirrorLine itself is 161 chars (>160): keep the complete mirror path rather than slicing it.
		const tight = formatLocalBoardDigestParts(board, { maxChars: 160, mirrorPath });
		expect(tight.text).toContain(mirrorPath);
		expect(tight.text.length).toBeGreaterThanOrEqual(161);
	});

	test("wake pointer keeps mirror path, counts, top intent/dead end", () => {
		const base = createEmptyLocalBoard({
			engineId: "e1",
			memberId: "m1",
			assignmentId: "a1",
			goal: "g",
			origin: "o",
			now: 1,
		});
		const mirrorPath = `/long/${"m".repeat(80)}/local-board.md`;
		const emptyPointer = formatLocalBoardPointer({ board: undefined, mirrorPath });
		expect(emptyPointer).toContain(mirrorPath);
		const pointer = formatLocalBoardPointer({
			board: {
				...base,
				revision: 5,
				facts: [{ key: "f1", content: "fact", createdAt: 1, updatedAt: 1 }],
				intents: [
					{ key: "i-top", content: "try sso", status: "blocked", requires: ["f1"], createdAt: 2, updatedAt: 3 },
				],
				deadEnds: [{ key: "d-top", content: "404 path", createdAt: 2, updatedAt: 4 }],
			},
			mirrorPath,
			otherBoardsCount: 2,
		});
		expect(pointer).toContain("【私有小黑板 · 未变更】a1 · rev 5");
		expect(pointer).toContain("F/I/D/H=1/1/1/0");
		expect(pointer).toContain("当前意图:i-top[阻塞]: try sso");
		expect(pointer).toContain("最近死路:d-top: 404 path");
		expect(pointer).toContain("另有 2 个分工板");
		expect(pointer).toContain(mirrorPath);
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
		expect(tiny).toContain("【私有小黑板");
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

		// A full fact bucket evicts the oldest fact instead of failing the conclude.
		store.clearLocalBoard({ ...base });
		for (let index = 0; index < LOCAL_BOARD_LIMITS.fact; index += 1) {
			store.upsertLocalBoardItem({ ...base, kind: "fact", key: `f${index}`, content: `fact ${index}` });
		}
		store.upsertLocalBoardItem({ ...base, kind: "intent", key: "overflow", content: "still open" });
		const full = store.getLocalBoard("e1", "m1", "a1");
		const evicted = store.concludeLocalBoardIntent({ ...base, intentKey: "overflow", content: "new fact" });
		expect(evicted.intents).toEqual([]);
		expect(evicted.facts).toHaveLength(LOCAL_BOARD_LIMITS.fact);
		expect(evicted.facts.some((item) => item.key === "f0")).toBe(false);
		expect(evicted.facts.find((item) => item.key === "overflow")?.content).toBe("new fact");
		expect(evicted.revision).toBe((full?.revision ?? 0) + 1);
	});

	test("v4 eviction is LRU by updatedAt, refreshes on update, and supports explicit reject policy", () => {
		let board = createEmptyLocalBoard({
			engineId: "e1",
			memberId: "m1",
			assignmentId: "a1",
			goal: "g",
			origin: "o",
			now: 1,
		});
		const options = { limits: { fact: 2 }, overflow: "evict" as const };
		board = upsertLocalBoardItemOnBoard(board, { kind: "fact", key: "a", content: "A" }, 10, options);
		board = upsertLocalBoardItemOnBoard(board, { kind: "fact", key: "b", content: "B" }, 20, options);
		board = upsertLocalBoardItemOnBoard(board, { kind: "fact", key: "a", content: "A2" }, 30, options);
		expect(board.facts.map((item) => item.key)).toEqual(["a", "b"]);
		board = upsertLocalBoardItemOnBoard(board, { kind: "fact", key: "c", content: "C" }, 40, options);
		expect(board.facts.map((item) => item.key)).toEqual(["a", "c"]);
		expect(board.facts.find((item) => item.key === "a")?.content).toBe("A2");
		const beforeReject = board;
		expect(() =>
			upsertLocalBoardItemOnBoard(beforeReject, { kind: "fact", key: "d", content: "D" }, 50, {
				limits: { fact: 2 },
				overflow: "reject",
			}),
		).toThrow(/上限/);
		expect(beforeReject.facts.map((item) => item.key)).toEqual(["a", "c"]);
		expect(LOCAL_BOARD_LIMITS).toEqual({ fact: 100, intent: 40, dead_end: 150, hint: 24 });
	});

	test("structured intents validate, auto-close on fact/dead_end writes, and auto-unblock on required facts", () => {
		let board = createEmptyLocalBoard({
			engineId: "e1",
			memberId: "m1",
			assignmentId: "a1",
			goal: "g",
			origin: "o",
			now: 1,
		});
		board = upsertLocalBoardItemOnBoard(board, { kind: "intent", key: "Probe-SSO", content: "try state" }, 2);
		board = upsertLocalBoardItemOnBoard(
			board,
			{
				kind: "intent",
				key: "waiting",
				content: "blocked direction",
				status: "blocked",
				requires: ["Need-Fact", "need-fact", "other"],
			},
			3,
		);
		const waiting = board.intents.find((item) => item.key === "waiting");
		expect(waiting).toMatchObject({ status: "blocked", requires: ["Need-Fact", "other"] });

		expect(() =>
			upsertLocalBoardItemOnBoard(board, { kind: "fact", key: "f", content: "x", status: "blocked" }, 4),
		).toThrow(/仅适用于 intent/);
		expect(() =>
			upsertLocalBoardItemOnBoard(board, { kind: "fact", key: "f", content: "x", requires: ["a"] }, 4),
		).toThrow(/仅适用于 intent/);
		expect(() =>
			upsertLocalBoardItemOnBoard(board, { kind: "intent", key: "i", content: "x", status: "done" as never }, 4),
		).toThrow(/status/);
		expect(() =>
			upsertLocalBoardItemOnBoard(board, { kind: "intent", key: "i", content: "x", source: "robot" as never }, 4),
		).toThrow(/source/);
		expect(() =>
			upsertLocalBoardItemOnBoard(
				board,
				{
					kind: "intent",
					key: "too-many",
					content: "x",
					requires: Array.from({ length: LOCAL_BOARD_MAX_INTENT_REQUIRES + 1 }, (_, i) => `f${i}`),
				},
				4,
			),
		).toThrow(/最多 8/);

		let next = upsertLocalBoardItemOnBoard(board, { kind: "fact", key: "probe-sso", content: "resolved" }, 5);
		expect(next.intents.some((item) => item.key === "Probe-SSO")).toBe(false);
		next = upsertLocalBoardItemOnBoard(next, { kind: "fact", key: "need-fact", content: "have it" }, 6);
		const partial = next.intents.find((item) => item.key === "waiting");
		expect(partial).toMatchObject({ status: "blocked", requires: ["other"] });
		next = upsertLocalBoardItemOnBoard(next, { kind: "fact", key: "other", content: "have it too" }, 7);
		const unlocked = next.intents.find((item) => item.key === "waiting");
		expect(unlocked).toMatchObject({ status: "open", requires: [] });

		next = upsertLocalBoardItemOnBoard(next, { kind: "intent", key: "dead-key", content: "try path" }, 8);
		next = upsertLocalBoardItemOnBoard(next, { kind: "dead_end", key: "dead-key", content: "404" }, 9);
		expect(next.intents.some((item) => item.key === "dead-key")).toBe(false);
		next = upsertLocalBoardItemOnBoard(
			next,
			{ kind: "intent", key: "auto-sourced", content: "captured", source: "auto" },
			10,
		);
		expect(next.intents.find((item) => item.key === "auto-sourced")?.source).toBe("auto");
	});

	test("legacy intent rows missing status/requires normalize to open with empty requires", () => {
		const dir = mkdtempSync(join(tmpdir(), "sentinel-local-board-legacy-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const store = new EngineStore(join(dir, "engines.db"));
		cleanups.push(() => store.close());
		const base = { engineId: "e1", memberId: "m1", assignmentId: "a1", goal: "g", origin: "o" };
		store.upsertLocalBoardItem({ ...base, kind: "intent", key: "legacy", content: "old intent" });
		const db = (store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): void } } }).db;
		db.prepare(
			"UPDATE swarm_local_boards SET intents = ? WHERE engine_id = ? AND member_id = ? AND assignment_id = ?",
		).run(JSON.stringify([{ key: "legacy", content: "old intent", createdAt: 1, updatedAt: 1 }]), "e1", "m1", "a1");
		const board = store.getLocalBoard("e1", "m1", "a1");
		expect(board?.intents[0]).toMatchObject({ key: "legacy", status: "open", requires: [] });
		expect(
			normalizeStoredLocalBoardItems("intent", [{ key: "x", content: "y", createdAt: 1, updatedAt: 1 }]),
		).toEqual([{ key: "x", content: "y", createdAt: 1, updatedAt: 1, status: "open", requires: [] }]);
		// A legacy intent auto-closes when a same-key fact is written.
		const afterFact = store.upsertLocalBoardItem({ ...base, kind: "fact", key: "legacy", content: "resolved" });
		expect(afterFact.intents).toEqual([]);
	});

	test("conclude with explicit reject policy throws and leaves the board untouched", () => {
		let board = createEmptyLocalBoard({
			engineId: "e1",
			memberId: "m1",
			assignmentId: "a1",
			goal: "g",
			origin: "o",
			now: 1,
		});
		board = upsertLocalBoardItemOnBoard(board, { kind: "fact", key: "f1", content: "fact" }, 2, {
			limits: { fact: 1 },
		});
		board = upsertLocalBoardItemOnBoard(board, { kind: "intent", key: "i1", content: "intent" }, 3, {
			limits: { fact: 1 },
		});
		const before = board;
		expect(() =>
			concludeLocalBoardIntentOnBoard(before, { intentKey: "i1", factKey: "f2", content: "new fact" }, 4, {
				limits: { fact: 1 },
				overflow: "reject",
			}),
		).toThrow(/上限/);
		expect(before.facts.map((item) => item.key)).toEqual(["f1"]);
		expect(before.intents.map((item) => item.key)).toEqual(["i1"]);
	});

	test("applyLocalBoardBatch skips invalid items, bumps one revision, and reports evicted entries", () => {
		const initial = createEmptyLocalBoard({
			engineId: "e1",
			memberId: "m1",
			assignmentId: "a1",
			goal: "g",
			origin: "o",
			now: 1,
		});
		const first = applyLocalBoardBatch(
			initial,
			[
				{
					op: "upsert",
					kind: "intent",
					key: "i1",
					content: "blocked direction",
					status: "blocked",
					requires: ["f1"],
				},
				{ op: "upsert", kind: "fact", key: "f1", content: "fact one => next" },
				{ op: "upsert", kind: "fact", key: "bad-empty", content: "" },
				{ op: "upsert", kind: "fact", key: "bad-status", content: "x", status: "blocked" },
				{ op: "remove", key: "missing-kind" },
				{ op: "conclude", key: "missing-intent", content: "nope" },
				{ op: "upsert", kind: "hint", key: "h1", content: "hint one" },
			],
			10,
			{ limits: { fact: 1 } },
		);
		expect(first.results.map((item) => item.ok)).toEqual([true, true, false, false, false, false, true]);
		expect(first.results[2]?.error).toContain("content");
		expect(first.results[3]?.error).toContain("仅适用于 intent");
		expect(first.results[4]?.error).toContain("remove 需要 kind");
		expect(first.results[5]?.error).toContain("不存在");
		expect(first.applied).toBe(3);
		expect(first.board.revision).toBe(initial.revision + 1);
		expect(first.board.facts.map((item) => item.key)).toEqual(["f1"]);
		expect(first.board.intents.find((item) => item.key === "i1")).toMatchObject({ status: "open", requires: [] });
		expect(first.board.hints.map((item) => item.key)).toEqual(["h1"]);

		const second = applyLocalBoardBatch(
			first.board,
			[
				{ op: "upsert", kind: "intent", key: "i2", content: "to close" },
				{ op: "upsert", kind: "fact", key: "f2", content: "fact two" },
				{ op: "conclude", key: "i2", content: "concluded fact", factKey: "f3" },
				{ op: "remove", kind: "hint", key: "h1" },
			],
			20,
			{ limits: { fact: 1 } },
		);
		expect(second.results.every((item) => item.ok)).toBe(true);
		expect(second.evicted).toEqual([
			{ index: 1, kind: "fact", key: "f1" },
			{ index: 2, kind: "fact", key: "f2" },
		]);
		expect(second.applied).toBe(4);
		expect(second.board.revision).toBe(first.board.revision + 1);
		expect(second.board.facts.map((item) => item.key)).toEqual(["f3"]);
		expect(second.board.intents.some((item) => item.key === "i2")).toBe(false);
		expect(second.board.hints).toEqual([]);
	});

	test("applyLocalBoardBatch remove without kind matches keys across kinds in fact/intent/dead_end/hint order", () => {
		const empty = createEmptyLocalBoard({
			engineId: "e1",
			memberId: "m1",
			assignmentId: "a1",
			goal: "g",
			origin: "o",
			now: 1,
		});
		const seeded: SentinelSwarmLocalBoard = {
			...empty,
			facts: [
				{ key: "dup", content: "fact dup", createdAt: 1, updatedAt: 1 },
				{ key: "only-fact", content: "keep me", createdAt: 1, updatedAt: 1 },
			],
			intents: [{ key: "dup", content: "intent dup", createdAt: 1, updatedAt: 1 }],
			deadEnds: [{ key: "only-dead", content: "dead end", createdAt: 1, updatedAt: 1 }],
			hints: [{ key: "dup", content: "hint dup", createdAt: 1, updatedAt: 1 }],
		};
		const first = applyLocalBoardBatch(
			seeded,
			[
				{ op: "remove", key: "dup" },
				{ op: "remove", key: "dup" },
				{ op: "remove", key: "only-dead" },
				{ op: "remove", key: "missing" },
			],
			10,
		);
		expect(first.results.map((item) => item.ok)).toEqual([true, true, true, false]);
		expect(first.results[3]?.error).toContain("remove 需要 kind");
		expect(first.applied).toBe(3);
		expect(first.board.revision).toBe(empty.revision + 1);
		expect(first.board.facts.map((item) => item.key)).toEqual(["only-fact"]);
		expect(first.board.intents).toEqual([]);
		expect(first.board.deadEnds).toEqual([]);
		expect(first.board.hints.map((item) => item.key)).toEqual(["dup"]);

		const second = applyLocalBoardBatch(first.board, [{ op: "remove", key: "dup" }], 20);
		expect(second.results.map((item) => item.ok)).toEqual([true]);
		expect(second.board.hints).toEqual([]);
	});

	test("v4 digest renders header, recency, content+leads, blocked intents, structured parts and empty short line", () => {
		const empty = createEmptyLocalBoard({
			engineId: "e1",
			memberId: "m1",
			assignmentId: "assign-empty",
			goal: "SECRET-GOAL",
			origin: "SECRET-ORIGIN",
			now: 1,
		});
		const emptyParts = formatLocalBoardDigestParts(empty, {
			mirrorPath: "/work/.swarm/local-board.md",
			maxChars: 1600,
		});
		expect(emptyParts.text.startsWith("【私有小黑板】空")).toBe(true);
		expect(emptyParts.text).toContain("/work/.swarm/local-board.md");
		expect(emptyParts.text).not.toContain("SECRET-GOAL");
		expect(emptyParts.text.length).toBeLessThan(200);

		const board: SentinelSwarmLocalBoard = {
			...empty,
			assignmentId: "assign-123",
			goal: "SECRET-GOAL should not appear",
			origin: "SECRET-ORIGIN",
			revision: 7,
			facts: [
				{ key: "old-fact", content: "old value => old-next", createdAt: 1, updatedAt: 10 },
				{
					key: "new-fact",
					content: "fresh token prefix /admin/export => next-hop-1, next-hop-2",
					createdAt: 2,
					updatedAt: 20,
				},
			],
			intents: [
				{
					key: "blocked-intent",
					content: "waiting on fact",
					status: "blocked",
					requires: ["login-endpoint", "token"],
					createdAt: 1,
					updatedAt: 30,
				},
				{
					key: "open-intent",
					content: "probe open direction",
					status: "open",
					requires: [],
					createdAt: 1,
					updatedAt: 25,
				},
			],
			deadEnds: [{ key: "dead-path", content: "/uploads returns 404", createdAt: 1, updatedAt: 5 }],
			hints: [{ key: "hint-one", content: "header leaks server", createdAt: 1, updatedAt: 3 }],
		};
		const parts = formatLocalBoardDigestParts(board, {
			mirrorPath: "/work/.swarm/local-board.md",
			note: "NOTE ".repeat(30),
			maxChars: 1600,
		});
		expect(parts.text).toContain("【私有小黑板 assign-123 · rev 7】");
		expect(parts.text).toContain("镜像:/work/.swarm/local-board.md");
		expect(parts.text).not.toContain("SECRET-GOAL");
		expect(parts.text).not.toContain("SECRET-ORIGIN");
		expect(parts.text).toContain("new-fact: fresh token prefix /admin/export => next-hop-1, next-hop-2");
		expect(parts.text).toContain("old-fact: old value => old-next");
		expect(parts.text.indexOf("new-fact")).toBeLessThan(parts.text.indexOf("old-fact"));
		expect(parts.text.indexOf("open-intent")).toBeLessThan(parts.text.indexOf("blocked-intent"));
		expect(parts.text).toContain("- blocked-intent [阻塞 需 login-endpoint,token]: waiting on fact");
		expect(parts.text).toContain("- dead-path: /uploads returns 404");
		expect(parts.text).toContain("- hint-one: header leaks server");
		expect(parts.included.fact).toEqual(["new-fact", "old-fact"]);
		expect(parts.chars).toBe(parts.text.length);

		const longFactBoard: SentinelSwarmLocalBoard = {
			...empty,
			facts: [
				{
					key: "long-fact",
					content: `${"P".repeat(150)} => ${"L".repeat(150)}`,
					createdAt: 1,
					updatedAt: 1,
				},
			],
		};
		const longLine = formatLocalBoardDigestParts(longFactBoard, { maxChars: 1600 })
			.text.split("\n")
			.find((line) => line.startsWith("- long-fact"));
		expect(longLine).toBeDefined();
		expect(longLine?.length ?? 0).toBeLessThanOrEqual(180);
		expect(longLine).toContain("=>");
	});

	test("v4 digest clips the fact key index, points to overflow, and bounds the text", () => {
		const base = createEmptyLocalBoard({
			engineId: "e1",
			memberId: "m1",
			assignmentId: "a1",
			goal: "g",
			origin: "o",
			now: 1,
		});
		const manyFacts: SentinelSwarmLocalBoard = {
			...base,
			facts: Array.from({ length: 20 }, (_, i) => ({
				key: `long-fact-key-${String(i).padStart(2, "0")}-${"x".repeat(24)}`,
				content: `detail ${i}`,
				createdAt: i + 1,
				updatedAt: i + 1,
			})),
		};
		const parts = formatLocalBoardDigestParts(manyFacts, { maxChars: 700, mirrorPath: "/m" });
		expect(parts.chars).toBeLessThanOrEqual(700);
		const indexLine = parts.text.split("\n").find((line) => line.startsWith("- 键："));
		expect(indexLine).toBeDefined();
		// Per-key clipping keeps `…` inside the line and reports the hidden tail.
		expect(indexLine).toContain("…");
		expect(parts.text).toMatch(/另有 \d+ 条（(?:local_board action=)?get kind=fact）/);
		expect(parts.included.fact.length).toBeGreaterThan(0);
		expect(parts.overflow.fact.length).toBeGreaterThan(0);
		expect(parts.included.fact.length + parts.overflow.fact.length).toBe(20);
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
		expect(aliceOptions?.subagentLocalBoardPrompt).toContain("私有小黑板");
		expect(aliceOptions?.subagentLocalBoardTools?.some((tool) => tool.name === "local_board")).toBe(true);

		const assignmentBefore = h.internals.store.getAssignment(aliceAssignment);
		expect(assignmentBefore?.ownerName).toBe("alice");
		const postsBefore = h.posts.length;
		const deliveriesBefore = h.internals.store.listEngineDeliveries(h.engineId).length;

		// Alice wakes on the assignment, records entries while working.
		expect(h.session("alice").prompts.at(-1)).toContain("【私有小黑板");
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

		// Next wake prompt carries the compact digest and mirror path; the wake also
		// flushes the lazy mirror with the pending writes.
		await h.post("@alice 继续排查");
		const wakePrompt = h.session("alice").prompts.at(-1) ?? "";
		expect(wakePrompt).toContain("sso-bypass");
		expect(wakePrompt).toContain("default-creds");
		expect(wakePrompt).toContain("login-endpoint");
		expect(wakePrompt).toContain("local-board.md");
		expect(wakePrompt.length).toBeLessThan(6000);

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

		// A second assignment for Alice carries forward a copy-on-write seed of her
		// most recent non-empty board, while remaining an independent copy.
		await h.settle("bob");
		const aliceSecond = await assignTo(h, "alice", "alice 第二项");
		const secondBoard = await h.use("alice", "local_board", { action: "get", assignment_id: aliceSecond });
		expect(secondBoard.isError).toBe(false);
		expect(secondBoard.text).toContain("login-endpoint");
		expect(secondBoard.text).toContain("carry-forward 继承自分工");
		const secondStored = h.internals.store.getLocalBoard(h.engineId, h.member("alice").id, aliceSecond);
		expect(secondStored?.goal).toContain("alice 第二项");
		expect(secondStored?.origin).toContain(`carry-forward 继承自分工 ${aliceAssignment}`);
		expect(secondStored?.origin).toContain(`源 origin: assignment:${aliceAssignment}`);
		await h.use("alice", "local_board", {
			action: "upsert",
			assignment_id: aliceSecond,
			kind: "fact",
			key: "second-only",
			content: "only on second copy",
		});
		const firstAgain = await h.use("alice", "local_board", { action: "get", assignment_id: aliceAssignment });
		expect(firstAgain.text).toContain("login-endpoint");
		expect(firstAgain.text).not.toContain("second-only");
		const secondAfter = h.internals.store.getLocalBoard(h.engineId, h.member("alice").id, aliceSecond);
		expect(secondAfter?.facts.some((item) => item.key === "second-only")).toBe(true);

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

		// Mirror writes are lazy: a wake flushes the dirty board to the mirror.
		await h.post("@alice 刷新镜像");
		await h.settle("alice");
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
		const inheritedBoard = h.internals.store.getLocalBoard(h.engineId, h.member("child").id, childAssignment);
		expect(inheritedBoard?.facts.find((item) => item.key === "shared-fact")?.source).toBe("fork");
		expect(inheritedBoard?.intents.find((item) => item.key === "parent-intent")?.source).toBe("fork");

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
		// Snapshot was consumed by the first write, so this assignment carries forward
		// the child's own most recent non-empty board as an independent copy.
		expect(second.text).toContain("child changed this copy");
		expect(second.text).toContain("child-only fact");
		expect(second.text).toContain(`carry-forward 继承自分工 ${childAssignment}`);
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

		// A compaction resets the session context: even an unchanged board gets a full digest re-injected.
		const working = h.session("alice");
		working.emit({ type: "compaction_start", reason: "threshold" });
		working.emit({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: true });
		await drain();
		const firstCompactionDigests = working.customMessages.filter(
			(message) => message.customType === "swarm-local-board-digest",
		);
		expect(firstCompactionDigests).toHaveLength(1);
		expect(firstCompactionDigests[0]?.content).toContain("ws-fact");
		expect(firstCompactionDigests[0]?.content).toContain("legacy path 404");

		// A board write changes the digest; next compaction re-injects the fresh digest.
		await h.use("alice", "local_board", {
			action: "upsert",
			assignment_id: assignment,
			kind: "fact",
			key: "post-wake-fact",
			content: "written after wake",
		});
		working.emit({ type: "compaction_start", reason: "threshold" });
		working.emit({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: true });
		await drain();
		const injected = working.customMessages
			.filter((message) => message.customType === "swarm-local-board-digest")
			.at(-1);
		expect(injected).toBeDefined();
		expect(injected?.content).toContain("ws-fact");
		expect(injected?.content).toContain("legacy path 404");
		expect(injected?.content).toContain("post-wake-fact");
		// The session is streaming, so the digest is injected as steer.
		expect(injected?.options).toEqual({ deliverAs: "steer" });

		// Another compaction always re-injects after the context reset.
		const injectedCount = working.customMessages.filter(
			(message) => message.customType === "swarm-local-board-digest",
		).length;
		working.emit({ type: "compaction_start", reason: "threshold" });
		working.emit({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: true });
		await drain();
		expect(working.customMessages.filter((message) => message.customType === "swarm-local-board-digest").length).toBe(
			injectedCount + 1,
		);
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

	test("wake post binds the active assignment, renders it primary, and appends a secondary-board index", async () => {
		const h = await setup();
		await addWaiting(h, "alice");
		const first = await assignTo(h, "alice", "第一项任务");
		const second = await assignTo(h, "alice", "第二项任务");
		await h.use("alice", "local_board", {
			action: "upsert",
			assignment_id: first,
			kind: "fact",
			key: "first-fact",
			content: "alpha finding",
		});
		await h.use("alice", "local_board", {
			action: "upsert",
			assignment_id: second,
			kind: "fact",
			key: "second-fact",
			content: "beta finding",
		});
		await h.settle("alice");

		// Re-notify the owner on the older assignment; its assignmentId post binds the wake.
		const port = h.internals.coordinatorPort(h.internals.live.get(h.engineId) as EngineLiveInternals) as unknown as {
			updateAssignment(input: { assignmentId: string; owner?: string }): Promise<{ error?: string }>;
		};
		const updated = await port.updateAssignment({ assignmentId: first, owner: "alice" });
		expect(updated.error).toBeUndefined();
		await drain();
		const wakePrompt = h.session("alice").prompts.at(-1) ?? "";
		expect(wakePrompt).toContain(`当前分工：${first}「第一项任务」`);
		expect(wakePrompt).toContain(`【私有小黑板 ${first} · rev`);
		expect(wakePrompt).toContain("first-fact");
		expect(wakePrompt).toContain(`- ${second}「第二项任务」 rev `);
		expect(wakePrompt).toContain("最新:second-fact");
		expect(wakePrompt.length).toBeLessThan(6000);

		// Default local_board target resolves the bound assignment, not the newest by seq.
		const implicit = await h.use("alice", "local_board", {
			action: "upsert",
			kind: "fact",
			key: "implicit-fact",
			content: "written to active board",
		});
		expect(implicit.isError).toBe(false);
		expect(
			h.internals.store
				.getLocalBoard(h.engineId, h.member("alice").id, first)
				?.facts.some((item) => item.key === "implicit-fact"),
		).toBe(true);
		expect(
			h.internals.store
				.getLocalBoard(h.engineId, h.member("alice").id, second)
				?.facts.some((item) => item.key === "implicit-fact"),
		).toBe(false);

		// System prompt is a pointer only; the wake prompt owns the digest.
		const options = [...h.tasks].reverse().find((ask) => ask.memberId === h.member("alice").id);
		expect(options?.appendPrompt).toContain("本轮摘要见本轮用户提示");
		expect(options?.appendPrompt).not.toContain("first-fact");
		expect(options?.appendPrompt).not.toContain(`【私有小黑板 ${first} · rev`);
		expect(options?.subagentLocalBoardPrompt).toContain("first-fact");
		await h.settle("alice");
	});

	test("forked member clones the snapshot into each new assignment until its first write", async () => {
		const h = await setup();
		await addWaiting(h, "parent");
		const parentAssignment = await assignTo(h, "parent", "parent 分工");
		await h.use("parent", "local_board", {
			action: "upsert",
			assignment_id: parentAssignment,
			kind: "fact",
			key: "parent-fact",
			content: "inherited knowledge",
		});
		await h.use("parent", "local_board", {
			action: "upsert",
			assignment_id: parentAssignment,
			kind: "intent",
			key: "parent-block",
			content: "waits on fact",
			status: "blocked",
			requires: ["parent-fact", "missing-fact"],
		});
		await h.settle("parent");

		await addWaiting(h, "child", "executor", { fork_from: "parent" });
		const childFirst = await assignTo(h, "child", "child 一");
		const childSecond = await assignTo(h, "child", "child 二");
		const firstView = await h.use("child", "local_board", { action: "get", assignment_id: childFirst });
		expect(firstView.text).toContain("parent-fact");
		expect(firstView.text).toContain("parent-block");
		const secondView = await h.use("child", "local_board", { action: "get", assignment_id: childSecond });
		expect(secondView.text).toContain("parent-fact");
		const secondBoard = h.internals.store.getLocalBoard(h.engineId, h.member("child").id, childSecond);
		expect(secondBoard?.goal).toContain("child 二");
		expect(secondBoard?.origin).toContain("fork 继承自 @parent");
		expect(secondBoard?.intents.find((item) => item.key === "parent-block")).toMatchObject({
			status: "blocked",
			requires: ["parent-fact", "missing-fact"],
		});

		// First own write consumes the pending snapshot; later assignments no longer carry
		// the fork snapshot but still carry forward this member's latest non-empty board.
		await h.use("child", "local_board", {
			action: "upsert",
			assignment_id: childSecond,
			kind: "fact",
			key: "child-write",
			content: "own fact",
		});
		expect(h.internals.store.getLocalBoard(h.engineId, h.member("child").id, LOCAL_BOARD_FORK_SCOPE)).toBeUndefined();
		const childThird = await assignTo(h, "child", "child 三");
		const thirdView = await h.use("child", "local_board", { action: "get", assignment_id: childThird });
		expect(thirdView.isError).toBe(false);
		expect(thirdView.text).toContain("parent-fact");
		expect(thirdView.text).toContain("child-write");
		const thirdBoard = h.internals.store.getLocalBoard(h.engineId, h.member("child").id, childThird);
		expect(thirdBoard?.origin).toContain(`carry-forward 继承自分工 ${childSecond}`);
		await h.use("child", "local_board", {
			action: "upsert",
			assignment_id: childThird,
			kind: "fact",
			key: "third-only",
			content: "third copy fact",
		});
		const secondAfterWrite = h.internals.store.getLocalBoard(h.engineId, h.member("child").id, childSecond);
		expect(secondAfterWrite?.facts.some((item) => item.key === "third-only")).toBe(false);
	});

	test("owner transfer copies the source board to the new owner while keeping the source for audit", async () => {
		const h = await setup();
		await addWaiting(h, "alice");
		await addWaiting(h, "bob");
		const assignment = await assignTo(h, "alice", "transfer task");
		await h.use("alice", "local_board", {
			action: "upsert",
			assignment_id: assignment,
			kind: "fact",
			key: "f-transfer",
			content: "source fact",
		});
		await h.use("alice", "local_board", {
			action: "upsert",
			assignment_id: assignment,
			kind: "intent",
			key: "i-transfer",
			content: "waiting intent",
			status: "blocked",
			requires: ["f-transfer", "other-fact"],
		});
		const port = h.internals.coordinatorPort(h.internals.live.get(h.engineId) as EngineLiveInternals) as unknown as {
			updateAssignment(input: { assignmentId: string; owner?: string }): Promise<{ error?: string }>;
		};
		const updated = await port.updateAssignment({ assignmentId: assignment, owner: "bob" });
		expect(updated.error).toBeUndefined();
		await drain();
		await h.settle("bob");

		const aliceBoard = h.internals.store.getLocalBoard(h.engineId, h.member("alice").id, assignment);
		const bobBoard = h.internals.store.getLocalBoard(h.engineId, h.member("bob").id, assignment);
		expect(bobBoard?.facts.find((item) => item.key === "f-transfer")?.content).toBe("source fact");
		expect(bobBoard?.facts.find((item) => item.key === "f-transfer")?.source).toBe("fork");
		expect(bobBoard?.intents.find((item) => item.key === "i-transfer")).toMatchObject({
			status: "blocked",
			requires: ["f-transfer", "other-fact"],
			source: "fork",
		});
		expect(bobBoard?.origin).toContain("transfer 继承自");
		expect(bobBoard?.goal).toContain("transfer task");
		expect(aliceBoard?.facts.some((item) => item.key === "f-transfer")).toBe(true);

		// The copy is independent: new owner writes do not mutate the source row.
		await h.use("bob", "local_board", {
			action: "upsert",
			assignment_id: assignment,
			kind: "fact",
			key: "bob-only",
			content: "bob fact",
		});
		const aliceAfter = h.internals.store.getLocalBoard(h.engineId, h.member("alice").id, assignment);
		expect(aliceAfter?.facts.some((item) => item.key === "bob-only")).toBe(false);
	});

	test("submitArtifact and finding capture store auto facts while Arm A stays empty", async () => {
		const h = await setup();
		await addWaiting(h, "alice");
		const assignment = await assignTo(h, "alice", "auto capture");
		await h.use("alice", "local_board", {
			action: "upsert",
			assignment_id: assignment,
			kind: "intent",
			key: `artifact-${assignment}`,
			content: "prepare submission",
		});
		const submit = await h.use("alice", "swarm_submit_artifact", {
			assignment_id: assignment,
			summary: "confirmed admin bypass",
			conclusion: "evidence shows bypass",
			evidence_refs: [{ kind: "file", ref: "/work/evidence.txt", label: "response" }],
			kind: "finding",
		});
		expect(submit.isError).toBe(false);
		const board = h.internals.store.getLocalBoard(h.engineId, h.member("alice").id, assignment);
		const artifactFact = board?.facts.find((item) => item.key === `artifact-${assignment}`);
		expect(artifactFact?.source).toBe("auto");
		expect(artifactFact?.content).toContain("v1 finding: confirmed admin bypass");
		expect(artifactFact?.content).toContain("evidence:/work/evidence.txt");
		expect(board?.intents.some((item) => item.key === `artifact-${assignment}`)).toBe(false);

		const options = [...h.tasks].reverse().find((ask) => ask.memberId === h.member("alice").id);
		expect(typeof options?.onLocalBoardCapture).toBe("function");
		options?.onLocalBoardCapture?.({ key: "vuln-xss-label", content: "XSS [high/open] reflected" });
		const afterVuln = h.internals.store.getLocalBoard(h.engineId, h.member("alice").id, assignment);
		const vulnFact = afterVuln?.facts.find((item) => item.key === "vuln-xss-label");
		expect(vulnFact?.source).toBe("auto");
		expect(vulnFact?.content).toBe("XSS [high/open] reflected");
		await h.settle("alice");

		const armA = await setup({ capabilities: { localBoard: false } });
		await addWaiting(armA, "alice");
		const armAAssignment = await assignTo(armA, "alice", "arm A assignment");
		const armAOptions = [...armA.tasks].reverse().find((ask) => ask.memberId === armA.member("alice").id);
		expect(armAOptions?.onLocalBoardCapture).toBeUndefined();
		const armASubmit = await armA.use("alice", "swarm_submit_artifact", {
			assignment_id: armAAssignment,
			summary: "nothing",
			conclusion: "no finding",
			evidence_refs: [],
		});
		expect(armASubmit.isError).toBe(false);
		expect(localBoardRowCount(armA.internals.store)).toBe(0);
		await armA.settle("alice");
	});

	test("mirror writes are lazy, JSON updatedAt is stable, and unchanged syncs are memoized", async () => {
		const h = await setup();
		await addWaiting(h, "alice");
		const assignment = await assignTo(h, "alice", "mirror lazy");
		const sharedMirror = join(h.dir, ".swarm", "local-boards", h.member("alice").id, "local-board.md");
		const sharedJson = join(h.dir, ".swarm", "local-boards", h.member("alice").id, "local-board.json");
		expect(existsSync(sharedMirror)).toBe(true);
		expect(existsSync(sharedJson)).toBe(true);

		// A tool write updates storage immediately but marks the mirror dirty lazily.
		const before = readFileSync(sharedMirror, "utf8");
		await h.use("alice", "local_board", {
			action: "upsert",
			assignment_id: assignment,
			kind: "fact",
			key: "lazy-fact",
			content: "only on flush",
		});
		expect(readFileSync(sharedMirror, "utf8")).toBe(before);
		expect(readFileSync(sharedMirror, "utf8")).not.toContain("lazy-fact");

		// The next wake flushes the pending write.
		await h.post("@alice 刷新镜像");
		const mirrorText = readFileSync(sharedMirror, "utf8");
		expect(mirrorText).toContain("lazy-fact");
		const board = h.internals.store.getLocalBoard(h.engineId, h.member("alice").id, assignment);
		const mirrorJson = JSON.parse(readFileSync(sharedJson, "utf8")) as {
			updatedAt: number;
			boards: Array<{ updatedAt: number; revision: number }>;
		};
		expect(mirrorJson.updatedAt).toBe(board?.updatedAt);
		expect(mirrorJson.boards[0]?.updatedAt).toBe(board?.updatedAt);
		expect(mirrorJson.boards[0]?.revision).toBe(board?.revision);
		const jsonBefore = readFileSync(sharedJson, "utf8");
		await h.settle("alice");

		// Unchanged metadata/board content skips rewriting the mirror entirely.
		const fixed = new Date(1_700_000_000_000);
		utimesSync(sharedMirror, fixed, fixed);
		utimesSync(sharedJson, fixed, fixed);
		const mirrorMtime = statSync(sharedMirror).mtimeMs;
		const jsonMtime = statSync(sharedJson).mtimeMs;
		await h.post("@alice 再次唤醒");
		expect(statSync(sharedMirror).mtimeMs).toBe(mirrorMtime);
		expect(statSync(sharedJson).mtimeMs).toBe(jsonMtime);
		expect(readFileSync(sharedJson, "utf8")).toBe(jsonBefore);
		await h.settle("alice");
	});

	test("local_board tool supports partial batches, batch remove/conclude, structured intents, and filtered get", async () => {
		const h = await setup();
		await addWaiting(h, "alice");
		const assignment = await assignTo(h, "alice", "tool v4");
		const blocked = await h.use("alice", "local_board", {
			action: "upsert",
			kind: "intent",
			key: "wait-f1",
			content: "proceed once f1 found",
			status: "blocked",
			requires: ["F1", "f1"],
		});
		expect(blocked.isError).toBe(false);
		const board1 = h.internals.store.getLocalBoard(h.engineId, h.member("alice").id, assignment);
		expect(board1?.intents.find((item) => item.key === "wait-f1")).toMatchObject({
			status: "blocked",
			requires: ["F1"],
		});
		const revBefore = board1?.revision ?? 0;
		const batch = await h.use("alice", "local_board", {
			action: "upsert",
			items: [
				{ kind: "fact", key: "f1", content: "fact one => next-hop" },
				{ kind: "fact", key: "bad", content: "" },
				{ kind: "fact", key: "bad2", content: "x", status: "blocked" },
				{ kind: "intent", key: "auto-close-me", content: "open direction" },
				{ kind: "fact", key: "auto-close-me", content: "closes same-key intent" },
			],
		});
		expect(batch.isError).toBe(false);
		expect(batch.text).toContain("已写入 3，跳过 2");
		expect(batch.text).toContain("items[1]");
		expect(batch.text).toContain("items[2]");
		const board2 = h.internals.store.getLocalBoard(h.engineId, h.member("alice").id, assignment);
		expect(board2?.revision).toBe(revBefore + 1);
		expect(board2?.facts.map((item) => item.key).sort()).toEqual(["auto-close-me", "f1"]);
		expect(board2?.intents.find((item) => item.key === "wait-f1")).toMatchObject({
			status: "open",
			requires: [],
		});
		expect(board2?.intents.some((item) => item.key === "auto-close-me")).toBe(false);

		const removeNoKind = await h.use("alice", "local_board", { action: "remove", key: "f1" });
		expect(removeNoKind.isError).toBe(true);
		expect(removeNoKind.text).toContain("kind");
		expect(removeNoKind.text).toContain("items");

		// Ensure f2 lands in a strictly newer millisecond than the earlier facts.
		await new Promise((resolve) => setTimeout(resolve, 5));
		await h.use("alice", "local_board", {
			action: "upsert",
			items: [
				{ kind: "fact", key: "f2", content: "fact two" },
				{ kind: "dead_end", key: "d1", content: "dead one" },
			],
		});
		const latestBoard = h.internals.store.getLocalBoard(h.engineId, h.member("alice").id, assignment);
		const rev = latestBoard?.revision ?? 0;
		const filtered = await h.use("alice", "local_board", { action: "get", kind: "fact", limit: 1 });
		expect(filtered.isError).toBe(false);
		expect(filtered.text).toContain("事实（3）：");
		expect(filtered.text).not.toContain("死路");
		expect(filtered.text.split("\n").filter((line) => line.startsWith("- [fact:")).length).toBe(1);
		expect(filtered.text).toContain("[fact:f2]");
		const noChange = await h.use("alice", "local_board", { action: "get", since_revision: rev });
		expect(noChange.text).toContain("无新变更");
		const full = await h.use("alice", "local_board", { action: "get", since_revision: rev - 1 });
		expect(full.text).not.toContain("无新变更");

		const mixed = await h.use("alice", "local_board", {
			action: "upsert",
			items: [
				{ op: "remove", kind: "dead_end", key: "d1" },
				{ op: "upsert", kind: "intent", key: "batch-intent", content: "finish me" },
				{ op: "conclude", key: "batch-intent", content: "done fact", fact_key: "done-fact" },
			],
		});
		expect(mixed.isError).toBe(false);
		expect(mixed.text).toContain("已写入 3，跳过 0");
		const boardAfter = h.internals.store.getLocalBoard(h.engineId, h.member("alice").id, assignment);
		expect(boardAfter?.deadEnds).toEqual([]);
		expect(boardAfter?.intents.some((item) => item.key === "batch-intent")).toBe(false);
		expect(boardAfter?.facts.some((item) => item.key === "done-fact")).toBe(true);
		await h.settle("alice");
	});

	test("local_board batch inherits top-level kind, removes kindless keys across kinds, and reports per-item errors", async () => {
		const h = await setup();
		await addWaiting(h, "alice");
		const assignment = await assignTo(h, "alice", "batch kind ergonomics");

		const topLevel = await h.use("alice", "local_board", {
			action: "upsert",
			kind: "fact",
			items: [
				{ key: "top-one", content: "first top-level fact" },
				{ key: "top-two", content: "second top-level fact" },
			],
		});
		expect(topLevel.isError).toBe(false);
		expect(topLevel.text).toContain("已写入 2，跳过 0");
		let board = h.internals.store.getLocalBoard(h.engineId, h.member("alice").id, assignment);
		expect(board?.facts.map((item) => item.key).sort()).toEqual(["top-one", "top-two"]);

		await h.use("alice", "local_board", {
			action: "upsert",
			items: [
				{ kind: "dead_end", key: "dead-key", content: "dead end" },
				{ kind: "intent", key: "intent-key", content: "open intent" },
				{ kind: "hint", key: "hint-key", content: "hint entry" },
			],
		});
		const revBefore = h.internals.store.getLocalBoard(h.engineId, h.member("alice").id, assignment)?.revision ?? 0;
		const mixed = await h.use("alice", "local_board", {
			action: "upsert",
			items: [
				{ op: "remove", key: "dead-key" },
				{ op: "upsert", kind: "fact", key: "after-remove", content: "added in mixed batch" },
				{ op: "remove", key: "intent-key" },
			],
		});
		expect(mixed.isError).toBe(false);
		expect(mixed.text).toContain("已写入 3，跳过 0");
		board = h.internals.store.getLocalBoard(h.engineId, h.member("alice").id, assignment);
		expect(board?.revision).toBe(revBefore + 1);
		expect(board?.deadEnds.some((item) => item.key === "dead-key")).toBe(false);
		expect(board?.intents.some((item) => item.key === "intent-key")).toBe(false);
		expect(board?.facts.some((item) => item.key === "after-remove")).toBe(true);

		const inheritedRemove = await h.use("alice", "local_board", {
			action: "remove",
			kind: "hint",
			items: [{ key: "hint-key" }],
		});
		expect(inheritedRemove.isError).toBe(false);
		expect(inheritedRemove.text).toContain("已写入 1，跳过 0");

		const partial = await h.use("alice", "local_board", {
			action: "upsert",
			items: [
				{ key: "no-kind", content: "missing kind everywhere" },
				{ kind: "fact", key: "no-content" },
				{ kind: "fact", key: "valid-after-errors", content: "valid item still applies" },
				{ op: "remove", key: "no-such-key" },
			],
		});
		expect(partial.isError).toBe(false);
		expect(partial.text).toContain("已写入 1，跳过 3");
		expect(partial.text).toContain("items[0]:");
		expect(partial.text).toContain("items[1]:");
		expect(partial.text).toContain("items[3]:");
		expect(partial.text).toContain("upsert 缺少 kind");
		board = h.internals.store.getLocalBoard(h.engineId, h.member("alice").id, assignment);
		expect(board?.facts.some((item) => item.key === "no-kind")).toBe(false);
		expect(board?.facts.some((item) => item.key === "no-content")).toBe(false);
		expect(board?.facts.some((item) => item.key === "valid-after-errors")).toBe(true);

		const noneOk = await h.use("alice", "local_board", {
			action: "upsert",
			items: [
				{ key: "n1", content: "no kind one" },
				{ key: "n2", content: "no kind two" },
			],
		});
		expect(noneOk.isError).toBe(true);
		expect(noneOk.text).toContain("已写入 0，跳过 2");
		expect(noneOk.text).toContain("items[0]:");
		expect(noneOk.text).toContain("items[1]:");
		await h.settle("alice");
	});

	test("local_board batch fallback port inherits top-level kind and removes kindless keys across kinds", async () => {
		let board = createEmptyLocalBoard({
			engineId: "e1",
			memberId: "m1",
			assignmentId: "a1",
			goal: "g",
			origin: "o",
			now: 1,
		});
		const calls: string[] = [];
		const port: SwarmLocalBoardPort = {
			readLocalBoard: () => ({ board }),
			upsertLocalBoardItem: (input) => {
				calls.push(`upsert:${input.kind}:${input.key}`);
				board = upsertLocalBoardItemOnBoard(board, input, 2);
				return { board };
			},
			concludeLocalBoardIntent: (input) => {
				calls.push(`conclude:${input.intentKey}`);
				board = concludeLocalBoardIntentOnBoard(board, input, 2);
				return { board };
			},
			removeLocalBoardItem: (input) => {
				calls.push(`remove:${input.kind}:${input.key}`);
				const result = removeLocalBoardItemOnBoard(board, input, 2);
				board = result.board;
				return { board, changed: result.changed };
			},
			clearLocalBoard: () => ({ board }),
			setLocalBoardGoal: () => ({ board }),
		};
		const tool = createLocalBoardTool(port);
		const seeded = await call(tool, {
			action: "upsert",
			kind: "dead_end",
			items: [
				{ key: "dead-a", content: "dead a" },
				{ key: "dead-b", content: "dead b" },
			],
		});
		expect(seeded.isError).toBe(false);
		expect(seeded.text).toContain("已写入 2，跳过 0");
		expect(calls).toEqual(["upsert:dead_end:dead-a", "upsert:dead_end:dead-b"]);

		calls.length = 0;
		const removed = await call(tool, {
			action: "upsert",
			items: [
				{ op: "remove", key: "dead-a" },
				{ op: "remove", key: "missing" },
				{ op: "remove", kind: "dead_end", key: "dead-b" },
			],
		});
		expect(removed.isError).toBe(false);
		expect(removed.text).toContain("已写入 2，跳过 1");
		expect(removed.text).toContain("items[1]:");
		expect(calls).toEqual([
			"remove:fact:dead-a",
			"remove:intent:dead-a",
			"remove:dead_end:dead-a",
			"remove:fact:missing",
			"remove:intent:missing",
			"remove:dead_end:missing",
			"remove:hint:missing",
			"remove:dead_end:dead-b",
		]);
		expect(board.deadEnds).toEqual([]);
	});

	test("compaction injection retries once, reports persistent failure, and picks steer vs triggerTurn", async () => {
		const h = await setup();
		await addWaiting(h, "alice", "executor", { workspace: "alice-ws" });
		const assignment = await assignTo(h, "alice", "compaction retry");
		await h.post("@alice 开始排查");
		const working = h.session("alice");

		// Streaming session: first send fails, retry succeeds with deliverAs steer.
		await h.use("alice", "local_board", {
			action: "upsert",
			assignment_id: assignment,
			kind: "fact",
			key: "retry-fact",
			content: "injected after retry",
		});
		working.failNextCustomMessages = 1;
		working.emit({ type: "compaction_start", reason: "threshold" });
		working.emit({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: false });
		await vi.waitFor(() =>
			expect(working.customMessages.some((message) => message.customType === "swarm-local-board-digest")).toBe(true),
		);
		const firstInjected = working.customMessages.find((message) => message.customType === "swarm-local-board-digest");
		expect(firstInjected?.content).toContain("retry-fact");
		expect(firstInjected?.options).toEqual({ deliverAs: "steer" });

		// Non-streaming session uses triggerTurn:false.
		working.isStreaming = false;
		await h.use("alice", "local_board", {
			action: "upsert",
			assignment_id: assignment,
			kind: "fact",
			key: "non-stream-fact",
			content: "injected while idle",
		});
		working.emit({ type: "compaction_start", reason: "threshold" });
		working.emit({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: false });
		await vi.waitFor(() => expect(working.customMessages.length).toBeGreaterThanOrEqual(2));
		const secondInjected = working.customMessages.at(-1);
		expect(secondInjected?.content).toContain("non-stream-fact");
		expect(secondInjected?.options).toEqual({ triggerTurn: false });

		// Two failures exhaust the single retry and surface a status note.
		await h.use("alice", "local_board", {
			action: "upsert",
			assignment_id: assignment,
			kind: "fact",
			key: "fail-fact",
			content: "injection will fail",
		});
		const beforeCount = working.customMessages.length;
		working.failNextCustomMessages = 2;
		working.emit({ type: "compaction_start", reason: "threshold" });
		working.emit({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: false });
		await vi.waitFor(() => {
			const events = h.internals.store.listEvents(h.member("alice").id);
			expect(
				events.some(
					(event: SentinelEngineEvent) =>
						event.kind === "status" && (event.note ?? "").includes("重注入私有小黑板失败"),
				),
			).toBe(true);
		});
		expect(working.customMessages.length).toBe(beforeCount);
		await h.settle("alice");
	});

	test("local_board tool description leads with fact/dead-end salience, batches, leads and conclude", () => {
		const port = {
			readLocalBoard: () => ({ board: undefined, error: "none" }),
			upsertLocalBoardItem: () => ({ error: "none" }),
			concludeLocalBoardIntent: () => ({ error: "none" }),
			removeLocalBoardItem: () => ({ error: "none" }),
			clearLocalBoard: () => ({ error: "none" }),
			setLocalBoardGoal: () => ({ error: "none" }),
		};
		const tool = createLocalBoardTool(port);
		const description = tool.description ?? "";
		expect(description).toMatch(/^Record confirmed facts and dead ends immediately/);
		expect(description).toContain("items");
		expect(description).toContain("=> next1, next2");
		expect(description).toContain("conclude");
		expect(description).toContain("status (open|blocked)");
		expect(description).toContain("auto-closes a same-key intent");
	});

	test("checkpoint hook includes bounded digest, pending notice, and short nudge when unchanged", async () => {
		const h = await setup();
		await addWaiting(h, "alice");
		const assignment = await assignTo(h, "alice", "checkpoint hook");
		await h.use("alice", "local_board", {
			action: "upsert",
			assignment_id: assignment,
			kind: "fact",
			key: "seed-fact",
			content: "seed value => next-hop",
		});
		await h.post("@alice 开始排查");
		const working = h.session("alice");
		await vi.waitFor(() => expect(working.isStreaming).toBe(true));
		const entry = h.internals.live.get(h.engineId) as EngineLiveInternals;
		const hook = h.internals.createLocalBoardCheckpointHook(entry, h.member("alice").id);

		// Unchanged since the wake digest -> short nudge + mirror path, no repeated digest.
		const unchanged = hook({
			toolEndsSinceLocalBoard: 12,
			toolEndsSinceCheckpoint: 12,
			elapsedMs: 60_000,
			checkpointsSent: 0,
			writesThisTurn: 0,
		});
		expect(unchanged).toBeDefined();
		expect(unchanged?.text).toContain("【私有小黑板检查点 #1】");
		expect(unchanged?.text).toContain("12 次工具调用");
		expect(unchanged?.text).toContain("约 1 分钟");
		expect(unchanged?.text).toContain("无新变更");
		expect(unchanged?.text).toContain("local-board.md");
		expect(unchanged?.text).not.toContain(`【私有小黑板 ${assignment} · rev`);
		expect(unchanged?.text.length).toBeLessThanOrEqual(700);
		expect(unchanged?.signature).toBeDefined();

		// Board write during the turn + a pending mid-turn notification -> fresh digest + notice.
		await h.use("alice", "local_board", {
			action: "upsert",
			assignment_id: assignment,
			kind: "fact",
			key: "fresh-fact",
			content: "fresh value => next-two",
		});
		const port = h.internals.coordinatorPort(entry) as {
			post(input: { body: string }): Promise<{ post?: SentinelSwarmPost }>;
		};
		await port.post({ body: "@alice 黑板新通知" });
		await drain();
		const changed = hook({
			toolEndsSinceLocalBoard: 12,
			toolEndsSinceCheckpoint: 12,
			elapsedMs: 240_000,
			checkpointsSent: 1,
			writesThisTurn: 0,
		});
		expect(changed).toBeDefined();
		expect(changed?.text).toContain("【私有小黑板检查点 #2】");
		expect(changed?.text).toContain("约 4 分钟");
		expect(changed?.text).toContain(`【私有小黑板 ${assignment} · rev`);
		expect(changed?.text).toContain("fresh-fact");
		expect(changed?.text).toContain("seed-fact");
		expect(changed?.text).toContain("local-board.md");
		expect(changed?.text).toContain("当前有 1 条黑板新通知尚未送达");
		expect(changed?.text).toContain(`swarm_read_board(after_seq=${h.member("alice").lastPostSeq ?? 0})`);
		expect(changed?.text.length).toBeLessThanOrEqual(700);
		expect(changed?.details).toMatchObject({
			kind: "mid-turn-local-board-checkpoint",
			checkpoint: 2,
			unchanged: false,
		});
		// Checkpoint notices never claim or ack pending deliveries.
		expect(h.internals.store.listPendingDeliveries(h.member("alice").id).length).toBeGreaterThanOrEqual(1);

		// Unchanged after the changed checkpoint -> short nudge again.
		const repeat = hook({
			toolEndsSinceLocalBoard: 12,
			toolEndsSinceCheckpoint: 12,
			elapsedMs: 120_000,
			checkpointsSent: 2,
			writesThisTurn: 0,
		});
		expect(repeat?.text).toContain("无新变更");
		expect(repeat?.text).not.toContain("fresh-fact");
		expect(repeat?.text.length).toBeLessThanOrEqual(700);
		await h.settle("alice");
	});

	test("executor checkpoint wiring sends a steer after 12 tool ends; env kill switch and Arm A send nothing", async () => {
		const h = await setup();
		await addWaiting(h, "alice");
		const assignment = await assignTo(h, "alice", "checkpoint wiring");
		await h.post("@alice 开始排查");
		const working = h.session("alice");
		await vi.waitFor(() => expect(working.isStreaming).toBe(true));
		await h.use("alice", "local_board", {
			action: "upsert",
			assignment_id: assignment,
			kind: "fact",
			key: "mid-fact",
			content: "mid value => next-hop",
		});
		for (let i = 0; i < 11; i += 1) {
			working.emit({
				type: "tool_execution_end",
				toolCallId: `w${i}`,
				toolName: "bash",
				result: { content: [] },
				isError: false,
			});
		}
		expect(working.customMessages.some((message) => message.customType === "swarm-local-board-checkpoint")).toBe(
			false,
		);
		working.emit({
			type: "tool_execution_end",
			toolCallId: "w11",
			toolName: "bash",
			result: { content: [] },
			isError: false,
		});
		await drain();
		const checkpoint = working.customMessages.find(
			(message) => message.customType === "swarm-local-board-checkpoint",
		);
		expect(checkpoint).toBeDefined();
		expect(checkpoint?.display).toBe(false);
		expect(checkpoint?.options).toEqual({ deliverAs: "steer" });
		expect(checkpoint?.details).toMatchObject({ kind: "mid-turn-local-board-checkpoint", checkpoint: 1 });
		expect(checkpoint?.content).toContain("【私有小黑板检查点 #1】");
		expect(checkpoint?.content).toContain("12 次工具调用");
		expect(checkpoint?.content).toContain(`【私有小黑板 ${assignment} · rev`);
		expect(checkpoint?.content).toContain("mid-fact");
		expect(checkpoint?.content?.length ?? 0).toBeLessThanOrEqual(700);
		const events = h.internals.store.listEvents(h.member("alice").id);
		expect(
			events.some(
				(event: SentinelEngineEvent) =>
					event.kind === "status" &&
					(event.note ?? "").includes("私有小黑板检查点 #1 已注入（12 次工具调用未更新）"),
			),
		).toBe(true);
		await h.settle("alice");

		const previousEnv = process.env.SENTINEL_SWARM_LOCAL_BOARD_CHECKPOINT;
		cleanups.push(() => {
			if (previousEnv === undefined) delete process.env.SENTINEL_SWARM_LOCAL_BOARD_CHECKPOINT;
			else process.env.SENTINEL_SWARM_LOCAL_BOARD_CHECKPOINT = previousEnv;
		});
		process.env.SENTINEL_SWARM_LOCAL_BOARD_CHECKPOINT = "0";
		const killed = await setup();
		await addWaiting(killed, "alice");
		const killedAssignment = await assignTo(killed, "alice", "kill switch");
		await killed.post("@alice 开始排查");
		const killedSession = killed.session("alice");
		await vi.waitFor(() => expect(killedSession.isStreaming).toBe(true));
		await killed.use("alice", "local_board", {
			action: "upsert",
			assignment_id: killedAssignment,
			kind: "fact",
			key: "killed-fact",
			content: "not injected",
		});
		for (let i = 0; i < 12; i += 1) {
			killedSession.emit({
				type: "tool_execution_end",
				toolCallId: `k${i}`,
				toolName: "bash",
				result: { content: [] },
				isError: false,
			});
		}
		await drain();
		expect(
			killedSession.customMessages.some((message) => message.customType === "swarm-local-board-checkpoint"),
		).toBe(false);
		const killedEvents = killed.internals.store.listEvents(killed.member("alice").id);
		expect(
			killedEvents.some((event) => event.kind === "status" && (event.note ?? "").includes("私有小黑板检查点")),
		).toBe(false);
		await killed.settle("alice");

		// Direct hook respects all documented env disable values and resumes when cleared.
		const killedEntry = killed.internals.live.get(killed.engineId) as EngineLiveInternals;
		const killedHook = killed.internals.createLocalBoardCheckpointHook(killedEntry, killed.member("alice").id);
		const input: LocalBoardCheckpointInput = {
			toolEndsSinceLocalBoard: 12,
			toolEndsSinceCheckpoint: 12,
			elapsedMs: 60_000,
			checkpointsSent: 0,
			writesThisTurn: 0,
		};
		for (const value of ["0", "false", "off", " OFF "]) {
			process.env.SENTINEL_SWARM_LOCAL_BOARD_CHECKPOINT = value;
			expect(killedHook(input)).toBeUndefined();
		}
		delete process.env.SENTINEL_SWARM_LOCAL_BOARD_CHECKPOINT;
		expect(killedHook(input)).toBeDefined();

		// Arm A: no checkpoint hook/custom messages/status notes.
		const armA = await setup({ capabilities: { localBoard: false } });
		await addWaiting(armA, "alice");
		await assignTo(armA, "alice", "arm A checkpoint");
		await armA.post("@alice 开始排查");
		const armASession = armA.session("alice");
		await vi.waitFor(() => expect(armASession.isStreaming).toBe(true));
		for (let i = 0; i < 12; i += 1) {
			armASession.emit({
				type: "tool_execution_end",
				toolCallId: `a${i}`,
				toolName: "bash",
				result: { content: [] },
				isError: false,
			});
		}
		await drain();
		expect(armASession.customMessages).toEqual([]);
		const armAEvents = armA.internals.store.listEvents(armA.member("alice").id);
		expect(armAEvents.some((event) => event.kind === "status" && (event.note ?? "").includes("私有小黑板"))).toBe(
			false,
		);
		await armA.settle("alice");
	});

	test("a long silent turn adds a one-line hygiene note to the next wake prompt and clears it", async () => {
		const h = await setup();
		await addWaiting(h, "alice");
		await assignTo(h, "alice", "hygiene task");
		await h.post("@alice 长时间排查");
		const working = h.session("alice");
		await vi.waitFor(() => expect(working.isStreaming).toBe(true));
		for (let i = 0; i < 20; i += 1) {
			working.emit({
				type: "tool_execution_end",
				toolCallId: `h${i}`,
				toolName: "bash",
				result: { content: [] },
				isError: false,
			});
		}
		await h.settle("alice");
		await drain();
		await h.post("@alice 继续");
		const prompt = h.session("alice").prompts.at(-1) ?? "";
		expect(prompt).toContain("上一轮执行 20 次工具调用但未更新私有小黑板，请先补录 fact/dead_end/intent。");
		expect(prompt).toContain("【私有小黑板");
		await h.settle("alice");
		await h.post("@alice 再次继续");
		const promptAgain = h.session("alice").prompts.at(-1) ?? "";
		expect(promptAgain).not.toContain("上一轮执行 20 次工具调用但未更新私有小黑板");
		await h.settle("alice");

		// A long turn with a local_board write does not get the note.
		const written = await setup();
		await addWaiting(written, "bob");
		await assignTo(written, "bob", "hygiene write");
		await written.post("@bob 排查");
		const bobSession = written.session("bob");
		await vi.waitFor(() => expect(bobSession.isStreaming).toBe(true));
		for (let i = 0; i < 20; i += 1) {
			if (i === 5) {
				bobSession.emit({
					type: "tool_execution_start",
					toolCallId: "lb",
					toolName: "local_board",
					args: { action: "upsert" },
				});
				bobSession.emit({
					type: "tool_execution_end",
					toolCallId: "lb",
					toolName: "local_board",
					result: { content: [] },
					isError: false,
				});
			}
			bobSession.emit({
				type: "tool_execution_end",
				toolCallId: `b${i}`,
				toolName: "bash",
				result: { content: [] },
				isError: false,
			});
		}
		await written.settle("bob");
		await drain();
		await written.post("@bob 继续");
		expect(written.session("bob").prompts.at(-1) ?? "").not.toContain("上一轮执行 20 次工具调用但未更新私有小黑板");
		await written.settle("bob");

		// A long turn with a post does not get the note either.
		await addWaiting(written, "carol");
		await assignTo(written, "carol", "hygiene post");
		await written.post("@carol 排查");
		const carolSession = written.session("carol");
		await vi.waitFor(() => expect(carolSession.isStreaming).toBe(true));
		for (let i = 0; i < 20; i += 1) {
			carolSession.emit({
				type: "tool_execution_end",
				toolCallId: `c${i}`,
				toolName: "bash",
				result: { content: [] },
				isError: false,
			});
		}
		const posted = await written.use("carol", "swarm_post", { body: "已完成本轮初步排查。" });
		expect(posted.isError).toBe(false);
		await written.settle("carol");
		await drain();
		await written.post("@carol 继续");
		expect(written.session("carol").prompts.at(-1) ?? "").not.toContain("上一轮执行 20 次工具调用但未更新私有小黑板");
		await written.settle("carol");

		// Arm A: long silent turn never gets a local-board hygiene note.
		const armA = await setup({ capabilities: { localBoard: false } });
		await addWaiting(armA, "alice");
		await assignTo(armA, "alice", "arm A hygiene");
		await armA.post("@alice 排查");
		const armASession = armA.session("alice");
		await vi.waitFor(() => expect(armASession.isStreaming).toBe(true));
		for (let i = 0; i < 20; i += 1) {
			armASession.emit({
				type: "tool_execution_end",
				toolCallId: `ah${i}`,
				toolName: "bash",
				result: { content: [] },
				isError: false,
			});
		}
		await armA.settle("alice");
		await drain();
		await armA.post("@alice 继续");
		const armAPrompt = armA.session("alice").prompts.at(-1) ?? "";
		expect(armAPrompt).not.toContain("上一轮执行");
		expect(armAPrompt).not.toContain("私有小黑板");
		await armA.settle("alice");
	});

	test("wake digest dedupe: unchanged wakes inject a short pointer; revision change or compaction forces full digest", async () => {
		const h = await setup();
		await addWaiting(h, "alice");
		const assignment = await assignTo(h, "alice", "wake dedupe");
		await h.use("alice", "local_board", {
			action: "upsert",
			assignment_id: assignment,
			kind: "intent",
			key: "top-intent",
			content: "probe sso",
			status: "blocked",
			requires: ["known-fact"],
		});
		await h.use("alice", "local_board", {
			action: "upsert",
			assignment_id: assignment,
			kind: "fact",
			key: "known-fact",
			content: "confirmed login",
		});
		await h.use("alice", "local_board", {
			action: "upsert",
			assignment_id: assignment,
			kind: "dead_end",
			key: "top-dead",
			content: "404 path",
		});
		await h.settle("alice");

		await h.post("@alice 第一轮");
		const prompt1 = h.session("alice").prompts.at(-1) ?? "";
		expect(prompt1).toContain(`【私有小黑板 ${assignment} · rev`);
		expect(prompt1).toContain("known-fact");
		await h.settle("alice");

		await h.post("@alice 第二轮");
		const prompt2 = h.session("alice").prompts.at(-1) ?? "";
		expect(prompt2).toContain("【私有小黑板 · 未变更】");
		expect(prompt2).toContain("F/I/D/H=1/1/1/0");
		expect(prompt2).toContain("当前意图:top-intent");
		expect(prompt2).toContain("最近死路:top-dead");
		expect(prompt2).toContain("local-board.md");
		expect(prompt2).not.toContain(`【私有小黑板 ${assignment} · rev`);
		expect(prompt2.length).toBeLessThan(prompt1.length);
		await h.settle("alice");

		// Board revision changed -> full digest again.
		await h.use("alice", "local_board", {
			action: "upsert",
			assignment_id: assignment,
			kind: "fact",
			key: "second-fact",
			content: "new fact",
		});
		await h.post("@alice 第三轮");
		const prompt3 = h.session("alice").prompts.at(-1) ?? "";
		expect(prompt3).toContain(`【私有小黑板 ${assignment} · rev`);
		expect(prompt3).toContain("second-fact");
		await h.settle("alice");

		// Compaction resets context: next wake injects full digest even if unchanged.
		await h.post("@alice 第四轮");
		const working = h.session("alice");
		working.emit({ type: "compaction_start", reason: "threshold" });
		working.emit({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: true });
		await drain();
		expect(working.customMessages.some((message) => message.customType === "swarm-local-board-digest")).toBe(true);
		await h.settle("alice");
		await h.post("@alice 第五轮");
		const prompt4 = h.session("alice").prompts.at(-1) ?? "";
		expect(prompt4).toContain(`【私有小黑板 ${assignment} · rev`);
		expect(prompt4).toContain("second-fact");
		expect(prompt4).not.toContain("【私有小黑板 · 未变更】");
		await h.settle("alice");

		// Unchanged after a full post-compaction wake -> pointer resumes.
		await h.post("@alice 第六轮");
		const prompt5 = h.session("alice").prompts.at(-1) ?? "";
		expect(prompt5).toContain("【私有小黑板 · 未变更】");
		await h.settle("alice");
	});

	test("checkpoint pending notice includes up to 5 compact unread post lines without claiming deliveries", async () => {
		const h = await setup();
		await addWaiting(h, "alice");
		const assignment = await assignTo(h, "alice", "pending excerpts");
		await h.use("alice", "local_board", {
			action: "upsert",
			assignment_id: assignment,
			kind: "fact",
			key: "seed",
			content: "seed fact",
		});
		await h.post("@alice 开始排查");
		const working = h.session("alice");
		await vi.waitFor(() => expect(working.isStreaming).toBe(true));
		for (let index = 1; index <= 6; index += 1) {
			await h.post(`@alice 指令 ${index} ${"很长的正文".repeat(40)}`);
		}
		const entry = h.internals.live.get(h.engineId) as EngineLiveInternals;
		const hook = h.internals.createLocalBoardCheckpointHook(entry, h.member("alice").id);
		const result = hook({
			toolEndsSinceLocalBoard: 12,
			toolEndsSinceCheckpoint: 12,
			elapsedMs: 60_000,
			checkpointsSent: 0,
			writesThisTurn: 0,
		});
		expect(result).toBeDefined();
		const text = result?.text ?? "";
		expect(text).toContain("当前有 6 条黑板新通知尚未送达");
		expect(text).toContain(`swarm_read_board(after_seq=${h.member("alice").lastPostSeq ?? 0})`);
		expect(text).toContain("@coordinator:");
		expect(text).toContain("指令 6");
		expect(text).not.toContain("指令 1");
		const noticeLines = text.split("\n").filter((line) => line.startsWith("- #"));
		expect(noticeLines).toHaveLength(5);
		for (const line of noticeLines) {
			expect(line.length).toBeLessThanOrEqual(120);
			expect(line).toContain("@coordinator:");
		}
		expect(text.length).toBeLessThanOrEqual(700);
		// Read-only: deliveries stay pending and are not claimed or acked.
		const pending = h.internals.store.listPendingDeliveries(h.member("alice").id);
		expect(pending).toHaveLength(6);
		expect(pending.every((delivery) => delivery.status === "pending")).toBe(true);
		await h.settle("alice");
	});

	test("checkpoint stays <=700 chars with multiple owned boards and keeps the primary mirror path", async () => {
		const h = await setup();
		await addWaiting(h, "alice", "executor", { workspace: "alice-ws" });
		const first = await assignTo(h, "alice", "first owned");
		const second = await assignTo(h, "alice", "second owned");
		const longContent = "evidence line ".repeat(30).trim();
		await h.use("alice", "local_board", {
			action: "upsert",
			assignment_id: first,
			kind: "fact",
			key: "first-fact",
			content: "first owned fact",
		});
		await h.use("alice", "local_board", {
			action: "upsert",
			assignment_id: second,
			kind: "fact",
			key: "second-a",
			content: longContent,
		});
		await h.use("alice", "local_board", {
			action: "upsert",
			assignment_id: second,
			kind: "fact",
			key: "second-b",
			content: longContent,
		});
		await h.post("@alice 开始排查");
		const working = h.session("alice");
		await vi.waitFor(() => expect(working.isStreaming).toBe(true));
		// Change the primary board after the wake digest so the checkpoint builds a full digest.
		await h.use("alice", "local_board", {
			action: "upsert",
			assignment_id: second,
			kind: "fact",
			key: "fresh-after-wake",
			content: longContent,
		});
		const entry = h.internals.live.get(h.engineId) as EngineLiveInternals;
		const hook = h.internals.createLocalBoardCheckpointHook(entry, h.member("alice").id);
		const result = hook({
			toolEndsSinceLocalBoard: 12,
			toolEndsSinceCheckpoint: 12,
			elapsedMs: 60_000,
			checkpointsSent: 0,
			writesThisTurn: 1,
		});
		expect(result).toBeDefined();
		const text = result?.text ?? "";
		expect(text.length).toBeLessThanOrEqual(700);
		expect(text).toContain("【私有小黑板检查点 #1】");
		expect(text).toContain(`【私有小黑板 ${second} · rev`);
		expect(text).toContain("fresh-after-wake");
		const mirrorTail = `${engineWorkspaceSegment(h.engineId)}/members/alice-ws/.swarm/local-board.md`;
		expect(text).toContain("镜像:");
		expect(text).toContain(mirrorTail);
		// Secondary-board index lines are omitted from the tight checkpoint budget.
		expect(text).not.toContain(`- ${first}「first owned」 rev`);
		await h.settle("alice");
	});

	test("Verifier compactions never emit local-board status notes or digest injection in Arm B", async () => {
		const h = await setup();
		await addWaiting(h, "vera", "verifier");
		await h.post("@vera 复核");
		const working = h.session("vera");
		await vi.waitFor(() => expect(working.isStreaming).toBe(true));
		working.emit({ type: "compaction_start", reason: "threshold" });
		working.emit({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: true });
		await drain();
		expect(
			working.customMessages.filter((message) => message.customType === "swarm-local-board-digest"),
		).toHaveLength(0);
		const events = h.internals.store.listEvents(h.member("vera").id);
		expect(
			events.some(
				(event: SentinelEngineEvent) =>
					event.kind === "status" &&
					((event.note ?? "").includes("私有小黑板") || (event.note ?? "").includes("上下文压缩")),
			),
		).toBe(false);
		await h.settle("vera");
	});

	test("all-fail local_board batch returns isError with per-item errors; deleteEngine clears mirror caches", async () => {
		const h = await setup();
		await addWaiting(h, "alice");
		const assignment = await assignTo(h, "alice", "all fail batch");
		const result = await h.use("alice", "local_board", {
			action: "upsert",
			items: [
				{ kind: "fact", key: "bad-empty", content: "" },
				{ kind: "fact", key: "bad-status", content: "x", status: "blocked" },
			],
		});
		expect(result.isError).toBe(true);
		expect(result.text).toContain("已写入 0");
		expect(result.text).toContain("items[0]");
		expect(result.text).toContain("items[1]");
		const board = h.internals.store.getLocalBoard(h.engineId, h.member("alice").id, assignment);
		expect(board?.facts).toEqual([]);
		expect(board?.revision ?? 1).toBe(1);
		await h.settle("alice");

		const internals = h.internals as unknown as {
			localBoardMirrorPaths: Map<string, unknown>;
			localBoardMirrorMetadata: Map<string, unknown>;
			localBoardMirrorDirty: Set<string>;
			mirrorSignatures: Map<string, string>;
		};
		const prefix = `${h.engineId}:`;
		expect([...internals.localBoardMirrorPaths.keys()].some((key) => key.startsWith(prefix))).toBe(true);
		expect([...internals.mirrorSignatures.keys()].some((key) => key.includes(h.member("alice").id))).toBe(true);
		await h.use("alice", "local_board", {
			action: "upsert",
			assignment_id: assignment,
			kind: "fact",
			key: "dirty",
			content: "dirty value",
		});
		expect([...internals.localBoardMirrorDirty].some((key) => key.startsWith(prefix))).toBe(true);
		await h.manager.deleteEngine(h.engineId);
		expect([...internals.localBoardMirrorPaths.keys()].some((key) => key.startsWith(prefix))).toBe(false);
		expect([...internals.localBoardMirrorMetadata.keys()].some((key) => key.startsWith(prefix))).toBe(false);
		expect([...internals.localBoardMirrorDirty].some((key) => key.startsWith(prefix))).toBe(false);
		expect([...internals.mirrorSignatures.keys()].some((key) => key.includes(h.engineId))).toBe(false);
	});
});

describe("local board runtime switch (Arm A vs Arm B)", () => {
	test("localBoard=false removes the tool, prompts, mirrors, storage, fork seeds and compaction wiring while Arm B keeps them", async () => {
		const h = await setup({ capabilities: { localBoard: false } });
		expect(h.board().capabilities.localBoard).toBe(false);

		await addWaiting(h, "alice", "executor", { workspace: "alice-ws" });
		const aliceAssignment = await assignTo(h, "alice", "alice 的分工");
		await h.post("@alice 继续排查");
		const aliceOptions = [...h.tasks].reverse().find((ask) => ask.memberId === h.member("alice").id);
		if (!aliceOptions) throw new Error("@alice never acquired a session");

		// No local_board tool, no sub-agent local-board view, and no role append text.
		expect(aliceOptions.memberTools.map((tool) => tool.name)).not.toContain("local_board");
		expect(aliceOptions.subagentLocalBoardPrompt).toBeUndefined();
		expect(aliceOptions.subagentLocalBoardTools).toBeUndefined();
		expect(aliceOptions.appendPrompt).not.toContain("local_board");
		expect(aliceOptions.appendPrompt).not.toContain("私有小黑板");
		expect(aliceOptions.appendPrompt).not.toContain("local-board");

		// Every wake prompt stays free of local-board text.
		for (const prompt of h.session("alice").prompts) {
			expect(prompt).not.toContain("local_board");
			expect(prompt).not.toContain("私有小黑板");
			expect(prompt).not.toContain("local-board");
		}

		// Operator read returns nothing and no rows or mirror files exist.
		expect(h.manager.localBoardsForMember(h.member("alice").id)).toEqual([]);
		expect(h.internals.store.listLocalBoardsForAssignment(h.engineId, aliceAssignment)).toEqual([]);
		expect(localBoardRowCount(h.internals.store)).toBe(0);
		const files = readdirSync(h.dir, { recursive: true, encoding: "utf8" }) as string[];
		expect(files.filter((file) => file.toLowerCase().includes("local-board"))).toEqual([]);

		// Compaction skips mirror sync, status notes, and digest re-injection.
		const working = h.session("alice");
		working.emit({ type: "compaction_start", reason: "threshold" });
		working.emit({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: true });
		await drain();
		expect(working.customMessages.some((message) => message.customType === "swarm-local-board-digest")).toBe(false);
		const events = h.internals.store.listEvents(h.member("alice").id);
		expect(
			events.some(
				(event: SentinelEngineEvent) => event.kind === "status" && (event.note ?? "").includes("上下文压缩"),
			),
		).toBe(false);

		// Timeout conclude prompt keeps the submit instruction but drops local-board text.
		const concludePrompt = h.internals.buildTimeoutConcludePrompt(h.board(), h.member("alice"));
		expect(concludePrompt).toContain("swarm_submit_artifact");
		expect(concludePrompt).not.toContain("local_board");
		expect(concludePrompt).not.toContain("私有小黑板");
		expect(concludePrompt).not.toContain("local-board");
		await h.settle("alice");

		// fork_from seeds no snapshot row and writes no mirror.
		await addWaiting(h, "child", "executor", { fork_from: "alice" });
		expect(h.manager.localBoardsForMember(h.member("child").id)).toEqual([]);
		expect(localBoardRowCount(h.internals.store)).toBe(0);
		const filesAfterFork = readdirSync(h.dir, { recursive: true, encoding: "utf8" }) as string[];
		expect(filesAfterFork.filter((file) => file.toLowerCase().includes("local-board"))).toEqual([]);

		// Arm B with localBoard=true keeps the default wiring.
		const armB = await setup({ capabilities: { localBoard: true } });
		await addWaiting(armB, "bob");
		const bobOptions = [...armB.tasks].reverse().find((ask) => ask.memberId === armB.member("bob").id);
		if (!bobOptions) throw new Error("@bob never acquired a session");
		expect(bobOptions.memberTools.map((tool) => tool.name)).toContain("local_board");
		expect(bobOptions.appendPrompt).toContain("local_board");
		expect(bobOptions.subagentLocalBoardPrompt).toContain("私有小黑板");
		expect(bobOptions.subagentLocalBoardTools?.some((tool) => tool.name === "local_board")).toBe(true);
	});
});

describe("intent concurrency dispatch", () => {
	function dispatchOptions(
		h: Harness,
		name: string,
	): { options: MemberSessionOptions; port: SwarmIntentDispatchPort } {
		const member = h.member(name);
		const options = [...h.tasks].reverse().find((task) => task.memberId === member.id && task.intentDispatchPort);
		if (!options?.intentDispatchPort) throw new Error(`@${name} has no intent dispatch port`);
		return { options, port: options.intentDispatchPort };
	}

	test("parallel_intents defaults off and update_assignment gates claims, hints, and wake prompts", async () => {
		vi.stubEnv("SENTINEL_SWARM_INTENT_PROMPT", "");
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH", "blocking");
		try {
			const h = await setup();
			await addWaiting(h, "alice");
			const assignmentId = await assignTo(h, "alice", "默认关闭并发");
			const first = await h.use("alice", "local_board", {
				action: "upsert",
				kind: "intent",
				key: "one",
				content: "first direction",
			});
			expect(first.text).not.toContain("并发提示");
			await h.use("alice", "local_board", {
				action: "upsert",
				kind: "intent",
				key: "two",
				content: "second direction",
			});
			const second = await h.use("alice", "local_board", {
				action: "upsert",
				kind: "fact",
				key: "f1",
				content: "value",
			});
			expect(second.text).not.toContain("并发提示");
			expect(second.text).not.toContain("explore_intents");

			const { options, port } = dispatchOptions(h, "alice");
			expect(options.appendPrompt).not.toContain("explore_intents");
			expect(h.session("alice").prompts.some((prompt) => prompt.includes("explore_intents"))).toBe(false);
			const rejected = await port.claimLocalBoardIntents({ maxCount: 2 });
			expect(rejected.error).toContain("未开启多意图并发");
			expect(rejected.claimed ?? []).toEqual([]);

			const portTools = h.internals.coordinatorPort(h.internals.live.get(h.engineId) as EngineLiveInternals) as {
				updateAssignment(
					input: Record<string, unknown>,
				): Promise<{ error?: string; assignment?: { parallelIntents?: boolean } }>;
			};
			const enabled = await portTools.updateAssignment({ assignmentId, parallelIntents: true });
			expect(enabled.error).toBeUndefined();
			expect(enabled.assignment?.parallelIntents).toBe(true);
			await drain();

			const hinted = await h.use("alice", "local_board", {
				action: "upsert",
				kind: "fact",
				key: "f2",
				content: "value 2",
			});
			expect(hinted.text).toContain("本分工已开启多意图并发");
			expect(hinted.text).toContain("explore_intents");
			const claimed = await port.claimLocalBoardIntents({ maxCount: 1 });
			expect(claimed.error).toBeUndefined();
			expect(claimed.claimed?.map((item) => item.key)).toEqual(["two"]);
			await port.releaseLocalBoardIntentClaims({ assignmentId, intentKeys: ["two"] });

			const disabled = await portTools.updateAssignment({ assignmentId, parallelIntents: false });
			expect(disabled.assignment?.parallelIntents).toBe(false);
			const rejectedAgain = await port.claimLocalBoardIntents({ maxCount: 1 });
			expect(rejectedAgain.error).toContain("未开启多意图并发");
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("wake prompt includes full explore_intents guidance only for opted-in assignments", async () => {
		vi.stubEnv("SENTINEL_SWARM_INTENT_PROMPT", "");
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH", "blocking");
		try {
			const h = await setup();
			await addWaiting(h, "bob");
			await assignTo(h, "bob", "默认关闭唤醒");
			expect(h.session("bob").prompts.some((prompt) => prompt.includes("explore_intents"))).toBe(false);
			await h.post("@bob 继续排查");
			await vi.waitFor(() =>
				expect(h.session("bob").prompts.some((prompt) => prompt.includes("继续排查"))).toBe(true),
			);
			expect(h.session("bob").prompts.some((prompt) => prompt.includes("explore_intents"))).toBe(false);

			const h2 = await setup();
			await addWaiting(h2, "carol");
			await assignTo(h2, "carol", "开启并发唤醒", { parallelIntents: true });
			const wakePrompt = [...h2.session("carol").prompts]
				.reverse()
				.find((prompt) => prompt.includes("意图并发探索（explore_intents）"));
			expect(wakePrompt).toBeDefined();
			expect(wakePrompt).toContain("已开启多意图并发");
			expect(wakePrompt).toContain("立即调用一次 explore_intents");
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("dispatch port claims open intents by recency, skips blocked/duplicates, and releases claims", async () => {
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH", "blocking");
		try {
			const h = await setup();
			await addWaiting(h, "alice");
			const assignmentId = await assignTo(h, "alice", "并发意图", { parallelIntents: true });
			await h.use("alice", "local_board", {
				action: "upsert",
				kind: "intent",
				key: "older",
				content: "old direction",
			});
			await new Promise((resolve) => setTimeout(resolve, 5));
			await h.use("alice", "local_board", {
				action: "upsert",
				kind: "intent",
				key: "newer",
				content: "new direction",
			});
			await new Promise((resolve) => setTimeout(resolve, 5));
			const blockedWrite = await h.use("alice", "local_board", {
				action: "upsert",
				kind: "intent",
				key: "blocked-one",
				content: "waiting on auth",
				status: "blocked",
				requires: ["fact-a"],
			});
			expect(blockedWrite.text).toContain("并发提示：当前有 2 条未阻塞 open intent");
			expect(blockedWrite.text).toContain("explore_intents");
			const { options, port } = dispatchOptions(h, "alice");
			expect(options.localBoardPort).toBeDefined();
			expect(options.appendPrompt).not.toContain("explore_intents");
			expect(options.memberTools.find((tool) => tool.name === "local_board")?.description).toContain(
				"parallel_intents",
			);
			expect(
				h
					.session("alice")
					.prompts.some(
						(prompt) =>
							prompt.includes("意图并发探索（explore_intents）") &&
							prompt.includes("立即调用一次 explore_intents"),
					),
			).toBe(true);

			const rawClaim = port.claimLocalBoardIntents({ maxCount: 2 });
			expect(rawClaim instanceof Promise).toBe(false);
			const claim = await rawClaim;
			expect(claim.error).toBeUndefined();
			expect(claim.assignmentId).toBe(assignmentId);
			expect(claim.claimed?.map((item) => item.key)).toEqual(["newer", "older"]);
			expect(claim.skipped).toEqual([{ intentKey: "blocked-one", reason: "blocked" }]);
			expect(claim.context).toMatchObject({
				assignmentId,
				title: "并发意图",
				objective: "验证认证边界并留存证据",
				target: null,
				scopeRules: "",
				criteria: ["提供复现请求与响应"],
				boardRevision: expect.any(Number),
			});
			expect(claim.context?.boardDigest).toContain("newer");
			expect(claim.context?.boardDigest).toContain("older");

			const duplicate = await port.claimLocalBoardIntents({ maxCount: 2 });
			expect(duplicate.claimed).toEqual([]);
			expect(duplicate.skipped).toEqual(
				expect.arrayContaining([
					{ intentKey: "newer", reason: "already-claimed" },
					{ intentKey: "older", reason: "already-claimed" },
					{ intentKey: "blocked-one", reason: "blocked" },
				]),
			);

			const longKey = "x".repeat(65);
			const explicit = await port.claimLocalBoardIntents({
				intentKeys: ["missing", "blocked-one", "newer", "newer", "   ", longKey],
				maxCount: 4,
				includeBlocked: false,
			});
			expect(explicit.claimed).toEqual([]);
			expect(explicit.skipped).toEqual([
				{ intentKey: "missing", reason: "not-found" },
				{ intentKey: "blocked-one", reason: "blocked" },
				{ intentKey: "newer", reason: "already-claimed" },
				{ intentKey: "newer", reason: "duplicate-key" },
				{ intentKey: longKey, reason: "invalid-key" },
			]);

			const blockedClaim = await port.claimLocalBoardIntents({
				intentKeys: ["blocked-one"],
				maxCount: 4,
				includeBlocked: true,
			});
			expect(blockedClaim.claimed?.map((item) => item.key)).toEqual(["blocked-one"]);
			expect(blockedClaim.claimed?.[0]?.requires).toEqual(["fact-a"]);

			await port.releaseLocalBoardIntentClaims({ assignmentId, intentKeys: ["newer", "blocked-one"] });
			const afterRelease = await port.claimLocalBoardIntents({
				intentKeys: ["newer", "blocked-one"],
				maxCount: 4,
				includeBlocked: true,
			});
			expect(afterRelease.claimed?.map((item) => item.key)).toEqual(["newer", "blocked-one"]);

			await port.releaseLocalBoardIntentClaims({ assignmentId, intentKeys: ["blocked-one"] });
			const autoIncludeBlocked = await port.claimLocalBoardIntents({ maxCount: 1, includeBlocked: true });
			expect(autoIncludeBlocked.claimed?.map((item) => item.key)).toEqual(["blocked-one"]);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("concurrent explore_intents calls skip intents already claimed by the first call", async () => {
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH", "blocking");
		try {
			const h = await setup();
			await addWaiting(h, "alice");
			await assignTo(h, "alice", "并发去重", { parallelIntents: true });
			await h.use("alice", "local_board", {
				action: "upsert",
				kind: "intent",
				key: "one",
				content: "first direction",
			});
			await new Promise((resolve) => setTimeout(resolve, 5));
			await h.use("alice", "local_board", {
				action: "upsert",
				kind: "intent",
				key: "two",
				content: "second direction",
			});
			const { port } = dispatchOptions(h, "alice");
			let runs = 0;
			let releaseChildren: (() => void) | undefined;
			const gate = new Promise<void>((resolve) => {
				releaseChildren = resolve;
			});
			const runner = async (request: IntentChildRunRequest) => {
				runs += 1;
				await gate;
				return {
					runId: `r-${request.intentKey}`,
					status: "done" as const,
					turns: 1,
					resultText: '{"outcome":"inconclusive","content":"waiting"}',
				};
			};
			const toolA = createExploreIntentsTool({ port, runChild: runner, defaultMaxParallel: 2 });
			const toolB = createExploreIntentsTool({ port, runChild: runner, defaultMaxParallel: 2 });
			const promiseA = toolA.execute("a", {}, undefined, undefined, {} as never);
			const promiseB = toolB.execute("b", {}, undefined, undefined, {} as never);
			await vi.waitFor(() => expect(runs).toBe(2));
			const resultB = await Promise.race([
				promiseB.then((value) => ({ kind: "done" as const, value })),
				new Promise<{ kind: "timeout" }>((resolve) => setTimeout(() => resolve({ kind: "timeout" }), 100)),
			]);
			releaseChildren?.();
			expect(resultB.kind).toBe("done");
			if (resultB.kind !== "done") throw new Error("second explore_intents call blocked on claimed intents");
			const detailsB = resultB.value.details as {
				results: unknown[];
				skipped: Array<{ intentKey: string; reason: string }>;
			};
			expect(detailsB.results).toEqual([]);
			expect(detailsB.skipped).toEqual([
				{ intentKey: "two", reason: "already-claimed" },
				{ intentKey: "one", reason: "already-claimed" },
			]);
			const resultA = await promiseA;
			const detailsA = resultA.details as { results: Array<{ intentKey: string }> };
			expect(detailsA.results.map((entry) => entry.intentKey)).toEqual(["two", "one"]);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("explore_intents runs stubbed children with a concurrency cap and writes transitions in one batch", async () => {
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH", "blocking");
		try {
			const h = await setup();
			await addWaiting(h, "alice");
			const assignmentId = await assignTo(h, "alice", "并发执行", { parallelIntents: true });
			for (const [key, content] of [
				["fact-intent", "probe rce"],
				["dead-intent", "dead path"],
				["blocked-intent", "need token"],
				["inconcl-intent", "maybe"],
				["error-intent", "will fail"],
				["skip-blocked", "blocked path"],
			] as const) {
				await h.use("alice", "local_board", {
					action: "upsert",
					kind: "intent",
					key,
					content,
					...(key === "skip-blocked" ? { status: "blocked", requires: ["auth-fact"] } : {}),
				});
			}
			const { options, port } = dispatchOptions(h, "alice");
			if (!options.localBoardPort) throw new Error("missing local board port");
			const memberId = h.member("alice").id;
			const before = await options.localBoardPort.readLocalBoard({ assignmentId });
			if (before.error || !before.board) throw new Error(before.error ?? "missing board");
			const mirrorDirty = (h.manager as unknown as { localBoardMirrorDirty: Set<string> }).localBoardMirrorDirty;
			const mirrorKey = `${h.engineId}:${memberId}`;
			mirrorDirty.delete(mirrorKey);

			const active = { count: 0, peak: 0 };
			const requests: IntentChildRunRequest[] = [];
			const tool = createExploreIntentsTool({
				port,
				defaultMaxParallel: 2,
				defaultMaxTurns: 20,
				defaultEarlyReturn: false,
				runChild: async (request) => {
					active.count += 1;
					active.peak = Math.max(active.peak, active.count);
					requests.push(request);
					await new Promise((resolve) => setTimeout(resolve, 10));
					active.count -= 1;
					switch (request.intentKey) {
						case "fact-intent":
							return {
								runId: "r-fact",
								status: "done",
								turns: 3,
								resultText:
									'```json\n{"outcome":"fact","fact_key":"rce-fact","content":"RCE confirmed via /exec","evidence":["/tmp/out"]}\n```',
							};
						case "dead-intent":
							return {
								runId: "r-dead",
								status: "done",
								turns: 2,
								resultText: 'FINAL_RESULT_JSON: {"outcome":"dead_end","content":"endpoint rejects uploads"}',
							};
						case "blocked-intent":
							return {
								runId: "r-blocked",
								status: "done",
								turns: 1,
								resultText:
									'{"outcome":"blocked","content":"requires auth token","requires":["auth-fact","auth-fact"]}',
							};
						case "inconcl-intent":
							return {
								runId: "r-inconcl",
								status: "done",
								turns: 4,
								resultText: '{"outcome":"inconclusive","content":"needs more probing"}',
							};
						default:
							return { runId: "r-error", status: "error", resultText: "", turns: 5, failure: "model_error" };
					}
				},
			});
			const raw = await tool.execute(
				"explore-call",
				{
					intent_keys: ["fact-intent", "dead-intent", "blocked-intent", "inconcl-intent", "error-intent"],
				},
				undefined,
				undefined,
				{} as never,
			);
			const details = raw.details as {
				kind: string;
				assignmentId: string;
				boardRevision: number;
				results: Array<{
					intentKey: string;
					runId: string | null;
					status: string;
					turns: number;
					outcome: string;
					factKey: string | null;
					error: string | null;
				}>;
				skipped: Array<{ intentKey: string; reason: string }>;
			};
			const rawText = raw.content.map((item) => (item.type === "text" ? item.text : "")).join("");
			expect(rawText).toContain(
				"- [intent:fact-intent] outcome=fact fact_key=rce-fact status=done turns=3 writeback=ok",
			);
			expect(rawText).toContain(
				"- [intent:error-intent] outcome=error status=error turns=5 writeback=skipped error=model_error",
			);
			expect(raw.isError).not.toBe(true);
			expect(active.peak).toBe(2);
			expect(requests).toHaveLength(5);
			for (const request of requests) {
				expect(request.maxTurns).toBe(20);
				expect(request.task).toContain("并发执行");
				expect(request.task).toContain(request.intentKey);
				expect(request.task).toContain("只读权限");
				expect(request.task).toContain("FINAL_RESULT_JSON");
			}
			expect(details.kind).toBe("explore-intents");
			expect(details.assignmentId).toBe(assignmentId);
			expect(details.results.map((entry) => entry.intentKey)).toEqual([
				"fact-intent",
				"dead-intent",
				"blocked-intent",
				"inconcl-intent",
				"error-intent",
			]);
			const byKey = new Map(details.results.map((entry) => [entry.intentKey, entry]));
			expect(byKey.get("fact-intent")).toMatchObject({
				runId: "r-fact",
				status: "done",
				turns: 3,
				outcome: "fact",
				factKey: "rce-fact",
				error: null,
			});
			expect(byKey.get("dead-intent")).toMatchObject({
				runId: "r-dead",
				status: "done",
				turns: 2,
				outcome: "dead_end",
				factKey: null,
				error: null,
			});
			expect(byKey.get("blocked-intent")).toMatchObject({
				runId: "r-blocked",
				status: "done",
				turns: 1,
				outcome: "blocked",
				factKey: null,
				error: null,
			});
			expect(byKey.get("inconcl-intent")).toMatchObject({
				runId: "r-inconcl",
				status: "done",
				turns: 4,
				outcome: "inconclusive",
				factKey: null,
				error: null,
			});
			expect(byKey.get("error-intent")).toMatchObject({
				runId: "r-error",
				status: "error",
				turns: 5,
				outcome: "inconclusive",
				factKey: null,
				error: "model_error",
			});

			const after = await options.localBoardPort.readLocalBoard({ assignmentId });
			if (after.error || !after.board) throw new Error(after.error ?? "missing board");
			const board = after.board;
			expect(board.revision).toBe(before.board.revision + 1);
			expect(details.boardRevision).toBe(board.revision);
			expect(board.facts.find((item) => item.key === "rce-fact")).toMatchObject({
				content: "RCE confirmed via /exec",
				source: "auto",
			});
			expect(board.deadEnds.find((item) => item.key === "dead-intent")).toMatchObject({
				content: "endpoint rejects uploads",
				source: "auto",
			});
			const intentKeys = board.intents.map((item) => item.key);
			expect(intentKeys).not.toContain("fact-intent");
			expect(intentKeys).not.toContain("dead-intent");
			expect(intentKeys).toEqual(
				expect.arrayContaining(["blocked-intent", "inconcl-intent", "error-intent", "skip-blocked"]),
			);
			expect(board.intents.find((item) => item.key === "blocked-intent")).toMatchObject({
				status: "blocked",
				requires: ["auth-fact"],
				source: "auto",
			});
			expect(board.intents.find((item) => item.key === "inconcl-intent")?.status).toBe("open");
			expect(board.intents.find((item) => item.key === "error-intent")?.status).toBe("open");
			expect(board.intents.find((item) => item.key === "skip-blocked")).toMatchObject({
				status: "blocked",
				requires: ["auth-fact"],
			});
			expect(mirrorDirty.has(mirrorKey)).toBe(true);

			const reclaimInconcl = await port.claimLocalBoardIntents({
				intentKeys: ["inconcl-intent"],
				maxCount: 2,
			});
			expect(reclaimInconcl.claimed?.map((item) => item.key)).toEqual(["inconcl-intent"]);
			await port.releaseLocalBoardIntentClaims({ assignmentId, intentKeys: ["inconcl-intent"] });
			const reclaimBlocked = await port.claimLocalBoardIntents({
				intentKeys: ["blocked-intent"],
				maxCount: 2,
				includeBlocked: true,
			});
			expect(reclaimBlocked.claimed?.map((item) => item.key)).toEqual(["blocked-intent"]);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("explore_intents writes back salvaged partial outcomes and partial-output hints", async () => {
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH", "blocking");
		try {
			const h = await setup();
			await addWaiting(h, "alice");
			const assignmentId = await assignTo(h, "alice", "中止兜底", { parallelIntents: true });
			await h.use("alice", "local_board", {
				action: "upsert",
				kind: "intent",
				key: "partial-fact",
				content: "found before abort",
			});
			await h.use("alice", "local_board", {
				action: "upsert",
				kind: "intent",
				key: "partial-hint",
				content: "capture flag",
			});
			const { options, port } = dispatchOptions(h, "alice");
			if (!options.localBoardPort) throw new Error("missing local board port");
			const tool = createExploreIntentsTool({
				port,
				defaultMaxParallel: 2,
				defaultMaxTurns: 18,
				runChild: async (request) =>
					request.intentKey === "partial-fact"
						? {
								runId: "r-fact",
								status: "aborted",
								turns: 18,
								resultText:
									'FINAL_RESULT_JSON: {"outcome":"fact","fact_key":"rce-partial","content":"RCE confirmed before abort"}',
							}
						: {
								runId: "r-hint",
								status: "aborted",
								turns: 18,
								resultText: "still working",
								partialText: "最近工具输出：\nflag{PARTIAL_BOARD_OK}",
							},
			});
			const raw = await tool.execute("explore-partial", {}, undefined, undefined, {} as never);
			const rawText = raw.content.map((item) => (item.type === "text" ? item.text : "")).join("");
			expect(rawText).toContain(
				"- [intent:partial-fact] outcome=fact fact_key=rce-partial status=aborted turns=18 partial=1 writeback=ok",
			);
			expect(rawText).toContain("  partial_output[partial-partial-hint]:");
			expect(rawText).toContain("flag{PARTIAL_BOARD_OK}");
			const board = (await options.localBoardPort.readLocalBoard({ assignmentId })).board;
			if (!board) throw new Error("missing board");
			expect(board.facts.find((item) => item.key === "rce-partial")).toMatchObject({
				content: "RCE confirmed before abort",
				source: "auto",
			});
			expect(board.intents.map((item) => item.key)).not.toContain("partial-fact");
			expect(board.intents.map((item) => item.key)).toContain("partial-hint");
			const hint = board.hints.find((item) => item.key === "partial-partial-hint");
			expect(hint).toMatchObject({ source: "auto" });
			expect(hint?.content).toContain("[子代理中止前部分输出]");
			expect(hint?.content).toContain("flag{PARTIAL_BOARD_OK}");
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("explore_intents claims keep the waiting executor heartbeat alive and release it on removal", async () => {
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH", "blocking");
		try {
			const h = await setup();
			await addWaiting(h, "alice");
			const assignmentId = await assignTo(h, "alice", "心跳保护", { parallelIntents: true });
			await h.use("alice", "local_board", {
				action: "upsert",
				kind: "intent",
				key: "heartbeat-intent",
				content: "long running",
			});
			const { port } = dispatchOptions(h, "alice");
			const memberId = h.member("alice").id;
			const entry = h.internals.live.get(h.engineId) as unknown as {
				workingTelemetry: Map<string, { startedAt: number; lastYieldAt: number; lastAlertAt: number }>;
				intentDispatchStops: Set<() => void>;
			};
			vi.useFakeTimers({ now: 1_000_000 });
			entry.workingTelemetry.set(memberId, {
				startedAt: 1_000_000,
				lastYieldAt: 1_000_000 - 7 * 60_000,
				lastAlertAt: 0,
			});
			const claim = await port.claimLocalBoardIntents({ maxCount: 1 });
			expect(claim.claimed?.map((item) => item.key)).toEqual(["heartbeat-intent"]);
			expect(entry.workingTelemetry.get(memberId)?.lastYieldAt).toBe(1_000_000);
			expect(entry.intentDispatchStops.size).toBe(1);
			await vi.advanceTimersByTimeAsync(5 * 60_000);
			expect(entry.workingTelemetry.get(memberId)?.lastYieldAt).toBe(1_000_000 + 5 * 60_000);
			await port.releaseLocalBoardIntentClaims({ assignmentId, intentKeys: ["heartbeat-intent"] });
			expect(entry.intentDispatchStops.size).toBe(0);
			const frozenYield = entry.workingTelemetry.get(memberId)?.lastYieldAt;
			await vi.advanceTimersByTimeAsync(5 * 60_000);
			expect(entry.workingTelemetry.get(memberId)?.lastYieldAt).toBe(frozenYield);

			const claimedAgain = await port.claimLocalBoardIntents({ maxCount: 1 });
			expect(claimedAgain.claimed?.map((item) => item.key)).toEqual(["heartbeat-intent"]);
			expect(entry.intentDispatchStops.size).toBe(1);
			h.internals.store.updateMember(memberId, { status: "removed", stateReason: "removed", removedAt: Date.now() });
			const beforeRemoveTick = entry.workingTelemetry.get(memberId)?.lastYieldAt;
			await vi.advanceTimersByTimeAsync(60_000);
			expect(entry.intentDispatchStops.size).toBe(0);
			expect(entry.workingTelemetry.get(memberId)?.lastYieldAt).toBe(beforeRemoveTick);
		} finally {
			vi.useRealTimers();
			vi.unstubAllEnvs();
		}
	});

	test("explore_intents isolates per-item writeback failures in the atomic batch", async () => {
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH", "blocking");
		try {
			const h = await setup();
			await addWaiting(h, "alice");
			const assignmentId = await assignTo(h, "alice", "写回隔离", { parallelIntents: true });
			await h.use("alice", "local_board", {
				action: "upsert",
				kind: "intent",
				key: "good-intent",
				content: "good",
			});
			await h.use("alice", "local_board", {
				action: "upsert",
				kind: "intent",
				key: "gone-intent",
				content: "gone",
			});
			const { options, port } = dispatchOptions(h, "alice");
			if (!options.localBoardPort) throw new Error("missing local board port");
			const tool = createExploreIntentsTool({
				port,
				runChild: async (request) => {
					if (request.intentKey === "gone-intent") {
						const removed = await options.localBoardPort?.removeLocalBoardItem({
							assignmentId,
							kind: "intent",
							key: "gone-intent",
						});
						expect(removed?.error).toBeUndefined();
					}
					return {
						runId: `r-${request.intentKey}`,
						status: "done",
						turns: 1,
						resultText:
							request.intentKey === "good-intent"
								? '{"outcome":"fact","content":"good fact"}'
								: '{"outcome":"fact","content":"gone fact"}',
					};
				},
			});
			const raw = await tool.execute(
				"explore-isolated",
				{ intent_keys: ["good-intent", "gone-intent"], max_parallel: 2 },
				undefined,
				undefined,
				{} as never,
			);
			expect(raw.isError).not.toBe(true);
			const details = raw.details as {
				results: Array<{ intentKey: string; outcome: string; factKey: string | null; error: string | null }>;
			};
			const byKey = new Map(details.results.map((entry) => [entry.intentKey, entry]));
			expect(byKey.get("good-intent")).toMatchObject({
				outcome: "fact",
				factKey: "good-intent",
				error: null,
			});
			expect(byKey.get("gone-intent")?.factKey).toBeNull();
			expect(byKey.get("gone-intent")?.error).toContain("不存在");
			const board = (await options.localBoardPort.readLocalBoard({ assignmentId })).board;
			if (!board) throw new Error("missing board");
			expect(board.facts.map((item) => item.key)).toContain("good-intent");
			expect(board.facts.map((item) => item.key)).not.toContain("gone-intent");
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("checkpoint hook appends the intent concurrency cue only when env enabled", async () => {
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH", "off");
		const h = await setup();
		await addWaiting(h, "alice");
		await assignTo(h, "alice", "checkpoint cue");
		await h.post("@alice 继续排查");
		const working = h.session("alice");
		await vi.waitFor(() => expect(working.isStreaming).toBe(true));
		const entry = h.internals.live.get(h.engineId) as EngineLiveInternals;
		const hook = h.internals.createLocalBoardCheckpointHook(entry, h.member("alice").id);
		const input = {
			toolEndsSinceLocalBoard: 12,
			toolEndsSinceCheckpoint: 12,
			elapsedMs: 60_000,
			checkpointsSent: 0,
			writesThisTurn: 0,
		};
		const off = hook(input);
		expect(off?.text).not.toContain("spawn_agent");
		expect(off?.text).not.toContain("explore_intents");
		vi.stubEnv("SENTINEL_SWARM_INTENT_PROMPT", "spawn_batch");
		try {
			const on = hook({ ...input, checkpointsSent: 1 });
			expect(on?.text).toContain("同一条消息批量 spawn_agent");
			expect(on?.text.length ?? 0).toBeLessThanOrEqual(700);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("checkpoint hook gates the explore_intents cue on the active assignment opt-in", async () => {
		vi.stubEnv("SENTINEL_SWARM_INTENT_PROMPT", "");
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH", "blocking");
		try {
			const h = await setup();
			await addWaiting(h, "alice");
			const assignmentId = await assignTo(h, "alice", "checkpoint gated cue");
			await h.post("@alice 继续排查");
			const working = h.session("alice");
			await vi.waitFor(() => expect(working.isStreaming).toBe(true));
			const entry = h.internals.live.get(h.engineId) as EngineLiveInternals;
			const hook = h.internals.createLocalBoardCheckpointHook(entry, h.member("alice").id);
			const input = {
				toolEndsSinceLocalBoard: 12,
				toolEndsSinceCheckpoint: 12,
				elapsedMs: 60_000,
				checkpointsSent: 0,
				writesThisTurn: 0,
			};
			expect(hook(input)?.text).not.toContain("explore_intents");
			const coordPort = h.internals.coordinatorPort(entry) as {
				updateAssignment(input: Record<string, unknown>): Promise<{ error?: string }>;
			};
			expect((await coordPort.updateAssignment({ assignmentId, parallelIntents: true })).error).toBeUndefined();
			const on = hook({ ...input, checkpointsSent: 1 });
			expect(on?.text).toContain("立即调用一次 explore_intents");
			expect(on?.text.length ?? 0).toBeLessThanOrEqual(700);
		} finally {
			vi.unstubAllEnvs();
		}
	});
});
