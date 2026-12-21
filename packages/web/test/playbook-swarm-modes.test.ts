import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSessionEvent, SessionManager, ToolDefinition } from "@earendil-works/pi-coding-agent";
import * as sdk from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test, vi } from "vitest";
import { type EngineHooks, EngineManager, type RuntimeAcquireMemberSession } from "../src/engine.ts";
import type { EngineStore } from "../src/engine-store.ts";
import { playbookCueHintKey, playbookReadFactKey } from "../src/playbook-swarm.ts";
import { createPlaybookTools } from "../src/playbook-tool.ts";
import { enabledPlaybooks, readPlaybookText, savePlaybook } from "../src/playbooks.ts";
import type {
	SentinelEngine,
	SentinelEngineCreateInput,
	SentinelEngineLimits,
	SentinelProjectInfo,
	SentinelSwarmMember,
	SentinelSwarmPost,
} from "../src/protocol.ts";
import { type MemberSessionOptions, SentinelRuntime } from "../src/sentinel-session.ts";
import * as subagent from "../src/subagent.ts";
import { writeTestModel } from "./model-fixtures.ts";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

const LIMITS: SentinelEngineLimits = {
	concurrency: 2,
	roundLimit: 3,
	tokenLimit: null,
	timeLimitMin: null,
	maxRetries: 0,
};

function seedCards(dir: string): void {
	const cards = [
		{
			name: "JWT Auth Audit",
			when: "响应或 Cookie 出现 JWT 时检查算法、claims 与签名校验",
			tags: ["JWT", "登录态"],
			match: { all: ["probe-cue-jwt"], any: [] },
			summary: "JWT 审计方法",
			text: "# JWT Auth Audit\n\n检查算法、claims 与签名校验。",
		},
		{
			name: "SPA JS Recon",
			when: "遇到 SPA 或静态前端时从 JS bundle 提取接口与参数",
			tags: ["SPA", "前端"],
			match: { all: ["probe-cue-spa"], any: [] },
			summary: "SPA 测绘方法",
			text: "# SPA JS Recon\n\n提取接口与参数。",
		},
		{
			name: "ZIP Archive Check",
			when: "备份 ZIP 导入与路径穿越检查",
			tags: ["ZIP", "归档"],
			match: { all: ["probe-cue-zip"], any: [] },
			summary: "归档导入检查",
			text: "# ZIP Archive Check\n\n检查 ZIP 导入。",
		},
		{
			name: "Log4j Noise",
			when: "Java 日志注入与 Log4j 排查",
			tags: ["Java", "Log4j"],
			match: { all: ["probe-cue-log4j"], any: [] },
			summary: "Java 日志噪音卡",
			text: "# Log4j Noise\n\nJava 日志噪音。",
		},
	];
	for (const card of cards) {
		const saved = savePlaybook(dir, { ...card, enabled: true });
		if (saved.error) throw new Error(saved.error);
	}
}

function project(dir: string): SentinelProjectInfo {
	return { id: "p1", name: "测试项目", container: "", cwd: dir, executorKind: "local" };
}

function input(overrides: Partial<SentinelEngineCreateInput> = {}): SentinelEngineCreateInput {
	return {
		name: "打法卡测试",
		reportTemplateId: "builtin-pentest",
		targets: "10.0.0.5",
		doctrines: ["attack-defense-web"],
		presetOptional: true,
		limits: LIMITS,
		gateMode: "auto",
		...overrides,
	};
}

async function drain(): Promise<void> {
	for (let index = 0; index < 80; index += 1) await Promise.resolve();
}

function toolNames(tools: readonly ToolDefinition[] | undefined): string[] {
	return (tools ?? []).map((tool) => tool.name);
}

function appendPromptOf(callOptions: unknown): string {
	const loader = (callOptions as { resourceLoader?: { getAppendSystemPrompt?: () => string | string[] } })
		?.resourceLoader;
	const raw = loader?.getAppendSystemPrompt?.();
	return Array.isArray(raw) ? raw.join("\n") : (raw ?? "");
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
	readonly messages: unknown[] = [];
	isIdle = true;
	isStreaming = false;
	private listeners = new Set<(event: AgentSessionEvent) => void>();
	private held: Array<() => void> = [];
	private readonly holdPrompts: boolean;
	failSend = false;
	failNextPrompt = false;

	constructor(id: string, options: { holdPrompts: boolean }) {
		this.id = id;
		this.holdPrompts = options.holdPrompts;
	}

	subscribe(handler: (event: AgentSessionEvent) => void): () => void {
		this.listeners.add(handler);
		return () => this.listeners.delete(handler);
	}

	getSessionStats() {
		return { tokens: { input: 1, output: 1, total: 2 }, cost: 0 };
	}

	async prompt(text: string): Promise<void> {
		this.prompts.push(text);
		this.isIdle = false;
		this.isStreaming = true;
		if (this.failNextPrompt) {
			this.failNextPrompt = false;
			this.isIdle = true;
			this.isStreaming = false;
			throw new Error("provider down");
		}
		if (this.holdPrompts) await new Promise<void>((resolve) => this.held.push(resolve));
	}

	async abort(): Promise<void> {
		for (const finish of this.held.splice(0)) finish();
	}

	async sendCustomMessage(
		message: { customType: string; content: string; display?: boolean; details?: unknown },
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void> {
		if (this.failSend) throw new Error("send failed");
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
		this.held.shift()?.();
	}

	settle(): void {
		this.isIdle = true;
		this.isStreaming = false;
		this.messages.push({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] });
		for (const listener of [...this.listeners]) {
			listener({ type: "agent_settled", aborted: false } as AgentSessionEvent);
		}
	}

	emit(event: unknown): void {
		for (const listener of [...this.listeners]) listener(event as AgentSessionEvent);
	}
}

interface LiveEntry {
	engine: SentinelEngine;
	coordinator?: FakeSession;
	playbookRead?: Map<string, Set<string>>;
	playbookHinted?: Map<string, Set<string>>;
	playbookTeamRead?: Set<string>;
}

interface EngineInternals {
	store: EngineStore;
	live: Map<string, LiveEntry>;
	coordinatorPort(entry: unknown): unknown;
	schedule(): void;
	coordinatorPlaybookWakeBlock(entry: unknown, query: string): { text: string; signature: string } | undefined;
	commitCoordinatorPlaybookWakeSignature(entry: unknown, signature: string): void;
	createLocalBoardCheckpointHook(
		entry: unknown,
		memberId: string,
	): (input: {
		toolEndsSinceLocalBoard: number;
		toolEndsSinceCheckpoint: number;
		elapsedMs: number;
		checkpointsSent: number;
		writesThisTurn: number;
		boardSignature?: string;
	}) => { text: string } | undefined;
}

interface MemberHarness {
	dir: string;
	manager: EngineManager;
	internals: EngineInternals;
	tasks: MemberSessionOptions[];
	engineId: string;
	coordinator: FakeSession;
	session(name: string): FakeSession;
	member(name: string): SentinelSwarmMember;
	addWaiting(name: string, role?: "executor" | "verifier"): Promise<void>;
	assignTo(owner: string, title: string, objective?: string): Promise<string>;
	post(body: string): Promise<void>;
	settle(name: string): Promise<void>;
}

async function startMemberHarness(
	mode: string,
	overrides: Partial<SentinelEngineCreateInput> = {},
	reuseDir?: string,
): Promise<MemberHarness> {
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_MODE", mode);
	const dir = reuseDir ?? mkdtempSync(join(tmpdir(), "sentinel-playbook-swarm-"));
	if (!reuseDir) {
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		writeFileSync(
			join(dir, "projects.json"),
			JSON.stringify({ projects: [{ ...project(dir), workDir: dir, createdAt: "" }] }),
		);
		seedCards(dir);
	}
	const tasks: MemberSessionOptions[] = [];
	const sessions = new Map<string, FakeSession>();
	const hooks = {
		onChange: vi.fn(),
		onCoordinatorEvent: vi.fn(),
		onMemberEvent: vi.fn(),
		onPost: vi.fn((_engineId: string, _post: SentinelSwarmPost) => {}),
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
	const internals = manager as unknown as EngineInternals;
	const coordinator = new FakeSession("session-coordinator", { holdPrompts: true });
	let stored: SentinelEngine | undefined;
	let entryMaybe: LiveEntry | undefined;
	if (reuseDir) {
		stored = manager.listEngines()[0];
		if (!stored) throw new Error("Missing reused engine");
		entryMaybe = internals.live.get(stored.id);
		if (!entryMaybe) throw new Error("Missing reused live engine");
		entryMaybe.coordinator = coordinator;
		internals.store.setEngineStatus(stored.id, "running", null, null);
		entryMaybe.engine = internals.store.getEngine(stored.id) ?? stored;
	} else {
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
		stored = (hooks.onChange.mock.calls[changes]?.[0] ?? manager.listEngines()[0]) as SentinelEngine | undefined;
		if (!stored) throw new Error("Missing engine");
		entryMaybe = internals.live.get(stored.id);
		if (!entryMaybe) throw new Error("Missing live engine");
		entryMaybe.coordinator = coordinator;
		release();
		await vi.waitFor(() => expect(coordinator.prompts.length).toBeGreaterThan(0));
		coordinator.finish();
		await created;
		await drain();
	}
	const entry: LiveEntry = entryMaybe;
	if (!stored) throw new Error("Missing engine");
	const engineId = stored.id;
	const member = (name: string): SentinelSwarmMember => {
		const found = internals.store.listMembers(engineId).find((item) => item.name === name);
		if (!found) throw new Error(`Missing member ${name}`);
		return found;
	};
	const session = (name: string): FakeSession => {
		const found = sessions.get(member(name).id);
		if (!found) throw new Error(`@${name} was never woken`);
		return found;
	};
	const harness: MemberHarness = {
		dir,
		manager,
		internals,
		tasks,
		engineId,
		coordinator,
		session,
		member,
		async addWaiting(name, role = "executor") {
			const port = internals.coordinatorPort(entry) as {
				addMember(input: Record<string, unknown>): Promise<{ error?: string; member?: SentinelSwarmMember }>;
			};
			const res = await port.addMember({ name, role, brief: `${name} 负责排查目标。` });
			if (res.error) throw new Error(res.error);
			await drain();
			await harness.settle(name);
		},
		async assignTo(owner, title, objective = "验证认证边界并留存证据") {
			const port = internals.coordinatorPort(entry) as {
				assign(input: Record<string, unknown>): Promise<{ error?: string; assignment?: { id: string } }>;
			};
			const res = await port.assign({
				title,
				objective,
				owner,
				target: null,
				scopeRules: "",
				criteria: ["提供复现请求与响应"],
				requiresReview: true,
			});
			if (res.error || !res.assignment) throw new Error(res.error ?? "assign failed");
			await drain();
			await harness.settle(owner);
			return res.assignment.id;
		},
		async post(body) {
			const port = internals.coordinatorPort(entry) as { post(input: { body: string }): Promise<unknown> };
			await port.post({ body });
			await drain();
		},
		async settle(name) {
			session(name).settle();
			await drain();
		},
	};
	return harness;
}

function emitTool(
	session: FakeSession,
	callId: string,
	toolName: string,
	args: unknown,
	resultText: string,
	options: { parentToolCallId?: string } = {},
): void {
	session.emit({
		type: "tool_execution_start",
		toolCallId: callId,
		toolName,
		args,
		...(options.parentToolCallId ? { parentToolCallId: options.parentToolCallId } : {}),
	});
	session.emit({
		type: "tool_execution_end",
		toolCallId: callId,
		toolName,
		result: { content: [{ type: "text", text: resultText }] },
		isError: false,
		...(options.parentToolCallId ? { parentToolCallId: options.parentToolCallId } : {}),
	});
}

test("skills/hybrid put the playbook index in executor and verifier append prompts; other modes do not", async () => {
	for (const mode of ["off", "tools", "skills", "wake", "cue", "checkpoint", "hybrid"] as const) {
		const h = await startMemberHarness(mode);
		await h.addWaiting("alice");
		await h.addWaiting("vera", "verifier");
		const aliceOptions = [...h.tasks].reverse().find((task) => task.memberId === h.member("alice").id);
		const veraOptions = [...h.tasks].reverse().find((task) => task.memberId === h.member("vera").id);
		expect(aliceOptions?.playbookMode).toBe(mode);
		expect(veraOptions?.playbookMode).toBe(mode);
		expect(typeof aliceOptions?.onPlaybookRead).toBe("function");
		if (mode === "skills" || mode === "hybrid") {
			for (const options of [aliceOptions, veraOptions]) {
				expect(options?.appendPrompt).toContain("<available_playbooks>");
				expect(options?.appendPrompt).toContain("jwt-auth-audit");
				expect(options?.appendPrompt).toContain("spa-js-recon");
				expect(options?.appendPrompt).toContain("</available_playbooks>");
			}
		} else {
			for (const options of [aliceOptions, veraOptions]) {
				expect(options?.appendPrompt).not.toContain("<available_playbooks>");
				expect(options?.appendPrompt).not.toContain("playbook_read");
			}
		}
	}
});

test("skills/hybrid system index lists every enabled card regardless of assignment or brief", async () => {
	const h = await startMemberHarness("skills");
	await h.addWaiting("alice");
	const alice = h.member("alice");
	await h.assignTo("alice", "JWT 登录态审计", "确认 JWT 登录与令牌算法");
	const jwtOptions = [...h.tasks].reverse().find((task) => task.memberId === alice.id);
	expect(jwtOptions?.playbookIndexQuery).toContain("JWT 登录态审计");
	expect(jwtOptions?.appendPrompt).toContain("<available_playbooks>");
	expect(jwtOptions?.appendPrompt).toContain("jwt-auth-audit");
	expect(jwtOptions?.appendPrompt).toContain("spa-js-recon");
	expect(jwtOptions?.appendPrompt).toContain("zip-archive-check");

	const fallbackCoord = await startCoordinatorHarness("skills", {
		kind: "team",
		brief: "完全无关的主题",
	});
	const fallbackAppend = appendPromptOf(fallbackCoord.options);
	expect(fallbackAppend).toContain("<available_playbooks>");
	expect(fallbackAppend).toContain("jwt-auth-audit");
	expect(fallbackAppend).toContain("spa-js-recon");

	const coord = await startCoordinatorHarness("hybrid", {
		kind: "team",
		brief: "排查 SPA 静态 JS 接口测绘",
	});
	const coordAppend = appendPromptOf(coord.options);
	expect(coordAppend).toContain("<available_playbooks>");
	expect(coordAppend).toContain("spa-js-recon");
	expect(coordAppend).toContain("jwt-auth-audit");
});

test("hybrid system index lists stored order and labels cues from it", async () => {
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_MAX_CARDS", "4");
	const h = await startMemberHarness("hybrid");
	await h.addWaiting("alice");
	await h.assignTo("alice", "SPA 静态 JS 接口测绘", "分析 SPA 前端 JS bundle 提取接口");
	const options = [...h.tasks].reverse().find((task) => task.memberId === h.member("alice").id);
	expect(options?.appendPrompt).toContain("jwt-auth-audit");
	expect(options?.appendPrompt).toContain("spa-js-recon");

	await h.post("@alice 开始");
	const session = h.session("alice");
	await vi.waitFor(() => expect(session.isStreaming).toBe(true));
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_COOLDOWN_MS", "0");
	emitTool(session, "spa-1", "bash", { command: "curl" }, "probe-cue-spa response");
	expect(session.customMessages).toHaveLength(1);
	expect(session.customMessages[0]?.content).toContain("已在开局索引中");
	expect(session.customMessages[0]?.details).toMatchObject({ cards: ["spa-js-recon"], indexed: true });
});

test("wake mode injects an assignment-filtered index in wake prompts, dedupes repeats and honors WAKE_REPEAT", async () => {
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_WAKE_TOP_K", "1");
	const h = await startMemberHarness("wake");
	await h.addWaiting("alice");
	const alice = h.member("alice");
	const initialPrompt = h.session("alice").prompts[0] ?? "";
	expect(initialPrompt).toContain("<available_playbooks>");

	await h.assignTo("alice", "JWT 登录态审计", "检查 JWT 登录与令牌算法");
	const assignmentPrompt = h.session("alice").prompts.at(-1) ?? "";
	expect(assignmentPrompt).toContain("本轮分工相关打法卡：");
	expect(assignmentPrompt).toContain("<available_playbooks>");
	expect(assignmentPrompt).toContain("jwt-auth-audit");
	expect(assignmentPrompt).not.toContain("spa-js-recon");

	// Same assignment on a later wake: no repeated index by default.
	await h.post("@alice 继续核对登录态");
	const repeatPrompt = h.session("alice").prompts.at(-1) ?? "";
	expect(repeatPrompt).not.toContain("<available_playbooks>");

	// Changing the active assignment injects the newly relevant index.
	await h.assignTo("alice", "SPA 静态 JS 接口测绘", "分析 SPA 前端 JS bundle 提取接口");
	const secondAssignmentPrompt = h.session("alice").prompts.at(-1) ?? "";
	expect(secondAssignmentPrompt).toContain("<available_playbooks>");
	expect(secondAssignmentPrompt).toContain("spa-js-recon");
	expect(secondAssignmentPrompt).not.toContain("jwt-auth-audit");

	// WAKE_REPEAT=1 repeats the index on every wake.
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_WAKE_REPEAT", "1");
	await h.post("@alice 再看一次");
	const repeatedPrompt = h.session("alice").prompts.at(-1) ?? "";
	expect(repeatedPrompt).toContain("<available_playbooks>");
	expect(repeatedPrompt).toContain("spa-js-recon");
	expect(alice.status).not.toBe("removed");
});

test("member wake dedupe depends on assignment and selected card ids, not card text", async () => {
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_WAKE_TOP_K", "1");
	const h = await startMemberHarness("wake");
	await h.addWaiting("alice");
	await h.assignTo("alice", "JWT 登录态审计", "检查 JWT 登录与令牌算法");
	const firstPrompt = h.session("alice").prompts.at(-1) ?? "";
	expect(firstPrompt).toContain("jwt-auth-audit");

	const playbooksPath = join(h.dir, "playbooks.json");
	const parsed = JSON.parse(readFileSync(playbooksPath, "utf8")) as {
		playbooks: Array<{ id: string; when: string; updatedAt?: number }>;
	};
	const jwtCard = parsed.playbooks.find((item) => item.id === "jwt-auth-audit");
	if (!jwtCard) throw new Error("Missing jwt card");
	jwtCard.when = `${jwtCard.when}（更新）`;
	jwtCard.updatedAt = (jwtCard.updatedAt ?? 1) + 100;
	writeFileSync(playbooksPath, JSON.stringify(parsed));

	await h.post("@alice 再看一次");
	const repeatPrompt = h.session("alice").prompts.at(-1) ?? "";
	expect(repeatPrompt).not.toContain("<available_playbooks>");
});

test("cue mode injects deduped, cooldown/capped steers, skips nested and playbook tools, and updates the local board", async () => {
	const h = await startMemberHarness("cue");
	await h.addWaiting("alice");
	const alice = h.member("alice");
	const assignment = await h.assignTo("alice", "综合排查", "按工具输出了解目标");
	await h.post("@alice 开始本轮排查");
	const session = h.session("alice");
	await vi.waitFor(() => expect(session.isStreaming).toBe(true));

	emitTool(session, "c1", "bash", { command: "curl http://target" }, "probe-cue-jwt response");
	expect(session.customMessages).toHaveLength(1);
	const first = session.customMessages[0];
	expect(first?.customType).toBe("swarm-playbook-cue");
	expect(first?.options).toEqual({ deliverAs: "steer" });
	expect(first?.content).toContain("【打法卡提示 · 非操作员指令】");
	expect(first?.content).toContain("jwt-auth-audit");
	expect(first?.content).toContain('playbook_read(["jwt-auth-audit"])');
	expect(first?.details).toMatchObject({
		kind: "swarm-playbook-cue",
		cards: ["jwt-auth-audit"],
		triggerTool: "bash",
	});

	let board = h.internals.store.getLocalBoard(h.engineId, alice.id, assignment);
	expect(board?.hints.find((item) => item.key === "playbook-jwt-auth-audit")?.content).toContain("打法卡提示");

	// Cooldown (60s default) blocks a second cue immediately.
	emitTool(session, "c2", "bash", { command: "curl" }, "probe-cue-spa response");
	expect(session.customMessages).toHaveLength(1);

	// With cooldown 0 a new card cues once, then dedupe blocks repeats of hinted cards.
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_COOLDOWN_MS", "0");
	emitTool(session, "c3", "bash", { command: "curl" }, "probe-cue-jwt again");
	expect(session.customMessages).toHaveLength(1);
	emitTool(session, "c4", "bash", { command: "curl" }, "probe-cue-spa again");
	expect(session.customMessages).toHaveLength(2);
	expect(session.customMessages[1]?.content).toContain("spa-js-recon");

	// Nested subagent tool events and playbook/local_board tools never cue.
	emitTool(session, "c5", "bash", { command: "curl" }, "probe-cue-zip", { parentToolCallId: "parent-1" });
	emitTool(session, "c6", "playbook_read", { ids: ["jwt-auth-audit"] }, "probe-cue-zip");
	emitTool(session, "c7", "local_board", { action: "get" }, "probe-cue-zip");
	expect(session.customMessages).toHaveLength(2);
	board = h.internals.store.getLocalBoard(h.engineId, alice.id, assignment);
	expect(board?.hints.some((item) => item.key === "playbook-zip-archive-check")).toBe(false);

	// Reading a card marks a read fact, removes its hint and suppresses repeats.
	const options = [...h.tasks].reverse().find((task) => task.memberId === alice.id);
	options?.onPlaybookRead?.(["jwt-auth-audit"]);
	await drain();
	board = h.internals.store.getLocalBoard(h.engineId, alice.id, assignment);
	expect(board?.hints.some((item) => item.key === "playbook-jwt-auth-audit")).toBe(false);
	expect(board?.facts.find((item) => item.key === "playbook-read-jwt-auth-audit")?.content).toContain("已读打法卡");
	emitTool(session, "c8", "bash", { command: "curl" }, "probe-cue-jwt after read");
	expect(session.customMessages).toHaveLength(2);

	// Per-turn cap: one more card fits (third cue), the fourth is suppressed.
	emitTool(session, "c9", "bash", { command: "curl" }, "probe-cue-zip again");
	expect(session.customMessages).toHaveLength(3);
	emitTool(session, "c10", "bash", { command: "curl" }, "probe-cue-log4j again");
	expect(session.customMessages).toHaveLength(3);
	board = h.internals.store.getLocalBoard(h.engineId, alice.id, assignment);
	expect(board?.hints.some((item) => item.key === "playbook-zip-archive-check")).toBe(true);
	expect(board?.hints.some((item) => item.key === "playbook-log4j-noise")).toBe(false);

	// A throwing send never breaks the tool loop.
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_COOLDOWN_MS", "0");
	session.failSend = true;
	emitTool(session, "c11", "bash", { command: "curl" }, "probe-cue-log4j later");
	expect(session.customMessages).toHaveLength(3);

	// A settled turn ignores later tool events entirely.
	session.failSend = false;
	await h.settle("alice");
	emitTool(session, "c12", "bash", { command: "curl" }, "probe-cue-log4j settled");
	expect(session.customMessages).toHaveLength(3);
});

test("cue mode default source allowlist blocks meta and mutation tools while allowing source tools", async () => {
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_COOLDOWN_MS", "0");
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_MAX_PER_TURN", "10");
	const h = await startMemberHarness("cue");
	await h.addWaiting("alice");
	const alice = h.member("alice");
	const assignment = await h.assignTo("alice", "综合排查", "按工具输出了解目标");
	await h.post("@alice 开始本轮排查");
	const session = h.session("alice");
	await vi.waitFor(() => expect(session.isStreaming).toBe(true));

	for (const tool of [
		"swarm_read_board",
		"swarm_assign",
		"vuln_submit",
		"write",
		"edit",
		"spawn_agent",
		"codemode",
		"playbook_search",
		"playbook_read",
		"local_board",
	]) {
		emitTool(session, `blocked-${tool}`, tool, {}, "probe-cue-jwt response");
	}
	const cues = () => session.customMessages.filter((message) => message.customType === "swarm-playbook-cue");
	expect(cues()).toHaveLength(0);
	let board = h.internals.store.getLocalBoard(h.engineId, alice.id, assignment);
	expect(board?.hints.some((item) => item.key === "playbook-jwt-auth-audit")).toBe(false);

	emitTool(session, "ok-bash", "bash", { command: "curl" }, "probe-cue-jwt response");
	expect(cues()).toHaveLength(1);
	expect(cues()[0]?.details).toMatchObject({
		cards: ["jwt-auth-audit"],
		triggerTool: "bash",
	});
	emitTool(session, "ok-read", "read", { path: "x" }, "probe-cue-spa response");
	expect(cues()).toHaveLength(2);
	expect(cues()[1]?.details).toMatchObject({
		cards: ["spa-js-recon"],
		triggerTool: "read",
	});
	emitTool(session, "ok-grep", "grep", {}, "probe-cue-zip response");
	expect(cues()).toHaveLength(3);
	expect(cues()[2]?.details).toMatchObject({
		cards: ["zip-archive-check"],
		triggerTool: "grep",
	});
	board = h.internals.store.getLocalBoard(h.engineId, alice.id, assignment);
	expect(board?.hints.some((item) => item.key === "playbook-jwt-auth-audit")).toBe(true);
	expect(board?.hints.some((item) => item.key === "playbook-spa-js-recon")).toBe(true);
	expect(board?.hints.some((item) => item.key === "playbook-zip-archive-check")).toBe(true);
});

test("cue allowlist override allows non-meta tools while meta tools never trigger", async () => {
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_COOLDOWN_MS", "0");
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_MAX_PER_TURN", "10");
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_TOOLS", "*");
	const h = await startMemberHarness("cue");
	await h.addWaiting("alice");
	await h.assignTo("alice", "综合排查", "按工具输出了解目标");
	await h.post("@alice 开始本轮排查");
	const session = h.session("alice");
	await vi.waitFor(() => expect(session.isStreaming).toBe(true));

	for (const tool of ["swarm_read_board", "swarm_assign", "playbook_read", "playbook_search", "local_board"]) {
		emitTool(session, `meta-${tool}`, tool, {}, "probe-cue-jwt response");
	}
	expect(session.customMessages).toHaveLength(0);

	emitTool(session, "write-1", "write", {}, "probe-cue-jwt response");
	expect(session.customMessages).toHaveLength(1);
	expect(session.customMessages[0]?.details).toMatchObject({
		cards: ["jwt-auth-audit"],
		triggerTool: "write",
	});
	emitTool(session, "spawn-1", "spawn_agent", {}, "probe-cue-spa response");
	expect(session.customMessages).toHaveLength(2);
	expect(session.customMessages[1]?.details).toMatchObject({
		cards: ["spa-js-recon"],
		triggerTool: "spawn_agent",
	});

	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_TOOLS", " write ");
	emitTool(session, "write-2", "write", {}, "probe-cue-zip response");
	expect(session.customMessages).toHaveLength(3);
	expect(session.customMessages[2]?.details).toMatchObject({
		cards: ["zip-archive-check"],
		triggerTool: "write",
	});
	emitTool(session, "bash-blocked", "bash", {}, "probe-cue-log4j response");
	expect(session.customMessages).toHaveLength(3);
});

test("cue empty env falls back to the default source allowlist", async () => {
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_COOLDOWN_MS", "0");
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_TOOLS", "   ");
	const h = await startMemberHarness("cue");
	await h.addWaiting("alice");
	await h.assignTo("alice", "综合排查", "按工具输出了解目标");
	await h.post("@alice 开始");
	const session = h.session("alice");
	await vi.waitFor(() => expect(session.isStreaming).toBe(true));
	emitTool(session, "write-1", "write", {}, "probe-cue-jwt response");
	expect(session.customMessages).toHaveLength(0);
	emitTool(session, "bash-1", "bash", {}, "probe-cue-jwt response");
	expect(session.customMessages).toHaveLength(1);
});

test("cue mode skips parent codemode cues when nested meta tools ran", async () => {
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_COOLDOWN_MS", "0");
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_TOOLS", "bash,codemode,read,grep,find,ls");
	const h = await startMemberHarness("cue");
	await h.addWaiting("alice");
	await h.assignTo("alice", "综合排查", "按工具输出了解目标");
	await h.post("@alice 开始");
	const session = h.session("alice");
	await vi.waitFor(() => expect(session.isStreaming).toBe(true));

	for (const [parentId, nestedTool] of [
		["cm-read", "playbook_read"],
		["cm-search", "playbook_search"],
		["cm-local", "local_board"],
		["cm-board", "swarm_read_board"],
	] as const) {
		session.emit({
			type: "tool_execution_start",
			toolCallId: parentId,
			toolName: "codemode",
			args: {},
		});
		emitTool(session, `${parentId}-nested`, nestedTool, {}, "probe-cue-jwt card or board body", {
			parentToolCallId: parentId,
		});
		session.emit({
			type: "tool_execution_end",
			toolCallId: parentId,
			toolName: "codemode",
			result: { content: [{ type: "text", text: "probe-cue-jwt card or board body" }] },
			isError: false,
		});
	}
	expect(session.customMessages).toHaveLength(0);

	// A codemode call that only runs nested non-meta tools still cues on its output.
	session.emit({
		type: "tool_execution_start",
		toolCallId: "cm-bash",
		toolName: "codemode",
		args: {},
	});
	emitTool(session, "cm-bash-nested", "bash", { command: "curl" }, "probe-cue-jwt response", {
		parentToolCallId: "cm-bash",
	});
	session.emit({
		type: "tool_execution_end",
		toolCallId: "cm-bash",
		toolName: "codemode",
		result: { content: [{ type: "text", text: "probe-cue-jwt response" }] },
		isError: false,
	});
	expect(session.customMessages).toHaveLength(1);
	expect(session.customMessages[0]?.details).toMatchObject({
		cards: ["jwt-auth-audit"],
		triggerTool: "codemode",
	});
	emitTool(session, "after-codemode", "bash", { command: "curl" }, "probe-cue-spa response");
	expect(session.customMessages).toHaveLength(2);
});

test("hybrid mode mirrors skills in the prompt and marks cue text as already indexed", async () => {
	const h = await startMemberHarness("hybrid");
	await h.addWaiting("alice");
	await h.assignTo("alice", "JWT 登录态审计", "检查 JWT 登录与令牌算法");
	const options = [...h.tasks].reverse().find((task) => task.memberId === h.member("alice").id);
	expect(options?.appendPrompt).toContain("<available_playbooks>");
	expect(options?.appendPrompt).toContain("jwt-auth-audit");

	await h.post("@alice 开始");
	const session = h.session("alice");
	await vi.waitFor(() => expect(session.isStreaming).toBe(true));
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_COOLDOWN_MS", "0");
	emitTool(session, "h1", "bash", { command: "curl" }, "probe-cue-jwt response");
	expect(session.customMessages).toHaveLength(1);
	expect(session.customMessages[0]?.content).toContain("已在开局索引中");
	expect(session.customMessages[0]?.details).toMatchObject({ indexed: true });
});

test("cue mode with localBoard disabled injects the cue but writes zero local_board rows", async () => {
	const h = await startMemberHarness("cue", {
		capabilities: { droid: false, ios: false, credentials: false, localBoard: false, hives: false },
	});
	await h.addWaiting("alice");
	const alice = h.member("alice");
	await h.assignTo("alice", "综合排查", "按工具输出了解目标");
	await h.post("@alice 开始");
	const session = h.session("alice");
	await vi.waitFor(() => expect(session.isStreaming).toBe(true));
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_COOLDOWN_MS", "0");
	emitTool(session, "c1", "bash", { command: "curl" }, "probe-cue-jwt response");
	expect(session.customMessages).toHaveLength(1);
	expect(h.internals.store.listLocalBoardsForMember(h.engineId, alice.id)).toEqual([]);
	const options = [...h.tasks].reverse().find((task) => task.memberId === alice.id);
	options?.onPlaybookRead?.(["jwt-auth-audit"]);
	await drain();
	expect(h.internals.store.listLocalBoardsForMember(h.engineId, alice.id)).toEqual([]);
});

test("checkpoint mode appends a bounded one-line playbook index inside the local-board checkpoint", async () => {
	const h = await startMemberHarness("checkpoint");
	await h.addWaiting("alice");
	const alice = h.member("alice");
	await h.assignTo("alice", "JWT 登录态审计", "检查 JWT 登录与令牌算法");
	const entry = h.internals.live.get(h.engineId);
	if (!entry) throw new Error("Missing live entry");
	const hook = h.internals.createLocalBoardCheckpointHook(entry, alice.id);
	const result = hook({
		toolEndsSinceLocalBoard: 12,
		toolEndsSinceCheckpoint: 12,
		elapsedMs: 60_000,
		checkpointsSent: 0,
		writesThisTurn: 0,
	});
	expect(result).toBeDefined();
	expect(result?.text).toContain("【私有小黑板检查点 #1】");
	expect(result?.text).toContain("【打法卡索引】");
	expect(result?.text).toContain("jwt-auth-audit=JWT Auth Audit");
	expect(result?.text).toContain("local-board");
	expect(result?.text.length).toBeLessThanOrEqual(700);

	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_MODE", "localboard");
	const alias = hook({
		toolEndsSinceLocalBoard: 12,
		toolEndsSinceCheckpoint: 12,
		elapsedMs: 60_000,
		checkpointsSent: 1,
		writesThisTurn: 0,
	});
	expect(alias?.text).toContain("【打法卡索引】");

	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_MODE", "skills");
	const without = hook({
		toolEndsSinceLocalBoard: 12,
		toolEndsSinceCheckpoint: 12,
		elapsedMs: 60_000,
		checkpointsSent: 2,
		writesThisTurn: 0,
	});
	expect(without?.text).not.toContain("【打法卡索引】");

	// A large board digest drops the optional playbook index before dropping the
	// mirror-bearing section, and the whole checkpoint stays within 700 chars.
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_MODE", "checkpoint");
	const assignment = h.internals.store.listAssignments(h.engineId).find((item) => item.ownerMemberId === alice.id);
	if (!assignment) throw new Error("Missing assignment");
	for (let index = 0; index < 24; index += 1) {
		h.internals.store.upsertLocalBoardItem({
			engineId: h.engineId,
			memberId: alice.id,
			assignmentId: assignment.id,
			goal: "g",
			origin: "o",
			kind: "fact",
			key: `fact-${index}`,
			content: `F${index} `.repeat(40),
		});
	}
	const tight = hook({
		toolEndsSinceLocalBoard: 12,
		toolEndsSinceCheckpoint: 12,
		elapsedMs: 60_000,
		checkpointsSent: 3,
		writesThisTurn: 0,
	});
	expect(tight?.text.length).toBeLessThanOrEqual(700);
	expect(tight?.text).toContain("local-board");
	expect(tight?.text).toContain("【打法卡索引】");
	expect(tight?.text).toContain("jwt-auth-audit");
});

test("checkpoint mode selects assignment-ranked cards within the card budget", async () => {
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_MAX_CARDS", "1");
	const h = await startMemberHarness("checkpoint");
	await h.addWaiting("alice");
	const alice = h.member("alice");
	await h.assignTo("alice", "JWT 登录态审计", "检查 JWT 登录与令牌算法");
	const entry = h.internals.live.get(h.engineId);
	if (!entry) throw new Error("Missing live entry");
	const hook = h.internals.createLocalBoardCheckpointHook(entry, alice.id);
	const result = hook({
		toolEndsSinceLocalBoard: 12,
		toolEndsSinceCheckpoint: 12,
		elapsedMs: 60_000,
		checkpointsSent: 0,
		writesThisTurn: 0,
	});
	expect(result?.text).toContain("【打法卡索引】");
	expect(result?.text).toContain("jwt-auth-audit");
	expect(result?.text).not.toContain("spa-js-recon");
	expect(result?.text.length).toBeLessThanOrEqual(700);
});

test("checkpoint mode keeps the playbook index on an empty board with long mirror paths", async () => {
	const h = await startMemberHarness("checkpoint");
	await h.addWaiting("alice");
	const alice = h.member("alice");
	const assignment = await h.assignTo("alice", "JWT 登录态审计", "检查 JWT 登录与令牌算法");
	// Seed a pending notice to exercise the tightest checkpoint variant on an empty board.
	const entry = h.internals.live.get(h.engineId);
	if (!entry) throw new Error("Missing live entry");
	const port = h.internals.coordinatorPort(entry) as {
		post(input: { body: string }): Promise<unknown>;
	};
	await port.post({ body: `@alice ${"待处理的黑板通知内容 ".repeat(20)}` });
	await drain();
	const hook = h.internals.createLocalBoardCheckpointHook(entry, alice.id);
	const result = hook({
		toolEndsSinceLocalBoard: 12,
		toolEndsSinceCheckpoint: 12,
		elapsedMs: 60_000,
		checkpointsSent: 0,
		writesThisTurn: 0,
	});
	expect(result).toBeDefined();
	expect(result?.text.length).toBeLessThanOrEqual(700);
	expect(result?.text).toContain("【打法卡索引】");
	expect(result?.text).toContain("jwt-auth-audit");
	expect(result?.text).toContain("local-board");
	expect(h.internals.store.getLocalBoard(h.engineId, alice.id, assignment)).toBeDefined();
});

test("playbook_read calls the source onRead callback with returned ids and swallows callback errors", async () => {
	const dir = mkdtempSync(join(tmpdir(), "sentinel-playbook-onread-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	seedCards(dir);
	const onRead = vi.fn();
	const tools = createPlaybookTools({
		list: () => enabledPlaybooks(dir),
		read: (id) => readPlaybookText(dir, id),
		onRead,
	});
	const read = tools.find((tool) => tool.name === "playbook_read");
	if (!read) throw new Error("missing playbook_read");
	const call = (params: Record<string, unknown>) => read.execute("call", params, undefined, undefined, {} as never);
	await call({ ids: ["jwt-auth-audit", "missing-card"] });
	expect(onRead).toHaveBeenCalledWith(["jwt-auth-audit"]);
	onRead.mockClear();
	await call({ ids: ["missing-card"] });
	expect(onRead).not.toHaveBeenCalled();
	onRead.mockImplementation(() => {
		throw new Error("tracking failed");
	});
	const result = await call({ ids: ["jwt-auth-audit"] });
	expect(result.isError).not.toBe(true);
});

// ---------------------------------------------------------------------------
// SentinelRuntime: member and sub-agent tools / prompts across modes
// ---------------------------------------------------------------------------

function setupRuntime(): { runtime: SentinelRuntime; dir: string; cwd: string } {
	const dir = mkdtempSync(join(tmpdir(), "sentinel-playbook-runtime-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const cwd = join(dir, "work");
	mkdirSync(cwd);
	writeTestModel(dir, { baseUrl: "http://127.0.0.1:1/v1", apiKey: "test", modelId: "test" });
	seedCards(dir);
	const runtime = new SentinelRuntime({
		cwd,
		agentDir: dir,
		activeProject: { id: "p1", name: "Project", container: "test", cwd },
		hooks: {
			onSessionEvent: () => {},
			onStateChange: () => {},
			onSubagentEvent: () => {},
			onNotifyStatus: () => {},
			onVulnChange: () => {},
			onAssetChange: () => {},
			onSessionRenamed: () => {},
			onVulnSubmitted: () => {},
			onGateDecision: () => {},
			onPocChange: () => {},
			onPocSourceChange: () => {},
			onApiModelChange: () => {},
			onDroidChange: () => {},
			onIosChange: () => {},
			onSupervisorState: () => {},
			onSupervisorEpisode: () => {},
			onSupervisorLog: () => {},
			onSupervisorAdvice: () => {},
		},
	});
	cleanups.push(() => runtime.dispose());
	return { runtime, dir, cwd };
}

function memberOptions(cwd: string, mode: string, memberId: string): MemberSessionOptions {
	return {
		project: { id: "p1", name: "Project", container: "test", cwd },
		appendPrompt: "Member role.",
		presetId: null,
		taskTitle: `@${memberId}`,
		engineId: `engine-${mode}`,
		memberId,
		memberRole: "executor",
		gateMode: "auto",
		memberSessionId: null,
		reopen: false,
		memberTools: [],
		playbookMode: mode as MemberSessionOptions["playbookMode"],
		onFinding: () => {},
	};
}

test("SentinelRuntime mounts playbook tools on Swarm members/sub-agents except in off mode, and only skills/hybrid index the sub-agent prompt", async () => {
	const { runtime, cwd } = setupRuntime();
	const created = vi.spyOn(sdk, "createAgentSession");
	const spawn = vi.spyOn(subagent, "createSubagentTool");
	for (const mode of ["off", "tools", "skills", "wake", "cue", "checkpoint", "hybrid"] as const) {
		vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_MODE", mode);
		const acquired = await runtime.acquireMemberSession(memberOptions(cwd, mode, `recon-${mode}`));
		const active = acquired.session.getActiveToolNames();
		const call = created.mock.calls.at(-1)?.[0];
		const customNames = toolNames(call?.customTools);
		const excludeTools = call?.excludeTools ?? [];
		if (mode === "off") {
			expect(active).not.toContain("playbook_search");
			expect(active).not.toContain("playbook_read");
			expect(customNames).not.toContain("playbook_search");
			expect(customNames).not.toContain("playbook_read");
			expect(excludeTools).toEqual(expect.arrayContaining(["playbook_search", "playbook_read"]));
			expect(acquired.session.systemPrompt).not.toContain("<available_playbooks>");
			expect(acquired.session.systemPrompt).not.toContain("playbook_search");
			expect(acquired.session.systemPrompt).not.toContain("playbook_read");
		} else {
			expect(active).toEqual(expect.arrayContaining(["playbook_search", "playbook_read"]));
			expect(excludeTools).not.toEqual(expect.arrayContaining(["playbook_search"]));
			expect(acquired.session.systemPrompt).not.toContain("<available_playbooks>");
		}

		const spawnOptions = spawn.mock.calls.at(-1)?.[0];
		expect(spawnOptions).toBeDefined();
		const extraNames = toolNames(spawnOptions?.extraTools);
		if (mode === "off") {
			expect(extraNames).not.toContain("playbook_search");
			expect(extraNames).not.toContain("playbook_read");
		} else {
			expect(extraNames).toEqual(expect.arrayContaining(["playbook_search", "playbook_read"]));
		}
		const childContext = await spawnOptions!.createSessionContext(["child task"]);
		const childAppend = appendPromptOf({ resourceLoader: childContext.resourceLoader });
		if (mode === "skills" || mode === "hybrid") {
			expect(childAppend).toContain("<available_playbooks>");
			expect(childAppend).toContain("jwt-auth-audit");
		} else {
			expect(childAppend).not.toContain("<available_playbooks>");
		}
		acquired.release();
	}

	// Verifier sessions mount playbook tools in tools/skills modes too.
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_MODE", "tools");
	const verifier = await runtime.acquireMemberSession({
		...memberOptions(cwd, "tools", "vera-tools"),
		memberRole: "verifier",
	});
	expect(verifier.session.getActiveToolNames()).toEqual(expect.arrayContaining(["playbook_search", "playbook_read"]));
	expect(verifier.session.getActiveToolNames()).not.toContain("spawn_agent");
	verifier.release();
});

test("SentinelRuntime subagent prompt lists all enabled Swarm playbooks in Skills order", async () => {
	const { runtime, cwd } = setupRuntime();
	const spawn = vi.spyOn(subagent, "createSubagentTool");
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_MODE", "hybrid");
	const acquired = await runtime.acquireMemberSession({
		...memberOptions(cwd, "hybrid", "recon-filtered"),
		playbookIndexQuery: "JWT 登录态审计 确认 JWT 登录与令牌算法",
	});
	const spawnOptions = spawn.mock.calls.at(-1)?.[0];
	if (!spawnOptions) throw new Error("Missing subagent options");
	const childContext = await spawnOptions.createSessionContext(["child task"]);
	const childAppend = appendPromptOf({ resourceLoader: childContext.resourceLoader });
	expect(childAppend).toContain("<available_playbooks>");
	expect(childAppend).toContain("jwt-auth-audit");
	expect(childAppend).toContain("spa-js-recon");
	expect(childAppend).toContain("zip-archive-check");
	acquired.release();
});

test("SentinelRuntime wires playbook_read onRead through to the member callback", async () => {
	const { runtime, cwd } = setupRuntime();
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_MODE", "skills");
	const created = vi.spyOn(sdk, "createAgentSession");
	const onRead = vi.fn();
	const acquired = await runtime.acquireMemberSession({
		...memberOptions(cwd, "skills", "recon-onread"),
		onPlaybookRead: onRead,
	});
	const options = created.mock.calls.at(-1)?.[0];
	const read = options?.customTools?.find((tool) => tool.name === "playbook_read");
	if (!read) throw new Error("missing playbook_read tool");
	const result = await read.execute("call", { ids: ["jwt-auth-audit"] }, undefined, undefined, {} as never);
	expect(result.isError).not.toBe(true);
	expect(onRead).toHaveBeenCalledWith(["jwt-auth-audit"]);
	acquired.release();
});

test("ordinary non-Swarm conversations keep playbook tools even when the Swarm mode is off", async () => {
	const { runtime } = setupRuntime();
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_MODE", "off");
	const created = vi.spyOn(sdk, "createAgentSession");
	await runtime.newSession();
	const call = created.mock.calls.at(-1)?.[0];
	expect(toolNames(call?.customTools)).toEqual(expect.arrayContaining(["playbook_search", "playbook_read"]));
	expect(call?.excludeTools ?? []).not.toContain("playbook_search");
});

// ---------------------------------------------------------------------------
// Coordinator: tools, prompt index, wake prompt and cue path
// ---------------------------------------------------------------------------

class CoordinatorSession {
	readonly prompts: string[] = [];
	readonly customMessages: Array<{ customType: string; content: string; display?: boolean; details?: unknown }> = [];
	readonly messages: unknown[] = [];
	isStreaming = false;
	isIdle = true;
	private held: Array<() => void> = [];
	private readonly listeners = new Set<(event: AgentSessionEvent) => void>();

	async prompt(text: string): Promise<void> {
		this.prompts.push(text);
		this.isStreaming = true;
		this.isIdle = false;
		await new Promise<void>((resolve) => this.held.push(resolve));
	}
	async abort(): Promise<void> {
		for (const finish of this.held.splice(0)) finish();
	}
	subscribe(handler: (event: AgentSessionEvent) => void): () => void {
		this.listeners.add(handler);
		return () => this.listeners.delete(handler);
	}
	async bindExtensions(): Promise<void> {}
	dispose(): void {}
	sendCustomMessage(message: { customType: string; content: string; display?: boolean; details?: unknown }) {
		this.customMessages.push(message);
		return Promise.resolve();
	}
	emit(event: unknown): void {
		for (const listener of [...this.listeners]) listener(event as AgentSessionEvent);
	}
}

async function startCoordinatorHarness(mode: string, inputOverrides: Partial<SentinelEngineCreateInput> = {}) {
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_MODE", mode);
	const dir = mkdtempSync(join(tmpdir(), "sentinel-playbook-coordinator-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(
		join(dir, "projects.json"),
		JSON.stringify({ projects: [{ ...project(dir), workDir: dir, createdAt: "" }] }),
	);
	writeTestModel(dir, { baseUrl: "http://127.0.0.1:9/v1", apiKey: "fake", modelId: "fake" });
	seedCards(dir);
	const coordinator = new CoordinatorSession();
	const create = vi.spyOn(sdk, "createAgentSession").mockImplementation(async () => {
		return { session: coordinator } as unknown as Awaited<ReturnType<typeof sdk.createAgentSession>>;
	});
	const hooks: EngineHooks = {
		onChange: vi.fn(),
		onCoordinatorEvent: vi.fn(),
		onMemberEvent: vi.fn(),
		onPost: vi.fn(),
	};
	const manager = new EngineManager(dir, hooks, async () => {
		throw new Error("no member session expected");
	});
	cleanups.push(() => manager.dispose());
	void manager.createEngine(project(dir), input(inputOverrides)).catch(() => {});
	await vi.waitFor(() => expect(coordinator.prompts.length).toBeGreaterThan(0));
	const options = create.mock.calls.at(-1)?.[0];
	return { manager, coordinator, options, hooks };
}

test("coordinator gets skills index + playbook tools by default; tools mode has neither; off leaks nothing", async () => {
	const skills = await startCoordinatorHarness("skills");
	const skillsAppend = appendPromptOf(skills.options);
	expect(skillsAppend).toContain("<available_playbooks>");
	expect(skillsAppend).toContain("jwt-auth-audit");
	expect(toolNames(skills.options?.customTools)).toEqual(
		expect.arrayContaining(["playbook_search", "playbook_read", "swarm_assign", "swarm_finish"]),
	);
	expect(skills.coordinator.prompts[0]).not.toContain("<available_playbooks>");

	const tools = await startCoordinatorHarness("tools");
	expect(appendPromptOf(tools.options)).not.toContain("<available_playbooks>");
	expect(toolNames(tools.options?.customTools)).not.toContain("playbook_search");
	expect(toolNames(tools.options?.customTools)).not.toContain("playbook_read");
	expect(tools.coordinator.prompts[0]).not.toContain("<available_playbooks>");

	const off = await startCoordinatorHarness("off");
	expect(appendPromptOf(off.options)).not.toContain("<available_playbooks>");
	expect(toolNames(off.options?.customTools)).not.toContain("playbook_search");
	expect(toolNames(off.options?.customTools)).not.toContain("playbook_read");
	expect(off.options?.excludeTools).toEqual(expect.arrayContaining(["playbook_search", "playbook_read"]));
	expect(off.coordinator.prompts[0]).not.toContain("<available_playbooks>");
});

test("coordinator wake mode injects the filtered index in the initial prompt instead of the system prompt", async () => {
	const wake = await startCoordinatorHarness("wake", {
		kind: "team",
		brief: "排查 JWT 登录态与令牌校验",
	});
	expect(appendPromptOf(wake.options)).not.toContain("<available_playbooks>");
	expect(wake.coordinator.prompts[0]).toContain("<available_playbooks>");
	expect(wake.coordinator.prompts[0]).toContain("jwt-auth-audit");
	expect(wake.coordinator.prompts[0]).not.toContain("spa-js-recon");
	expect(toolNames(wake.options?.customTools)).toEqual(expect.arrayContaining(["playbook_search", "playbook_read"]));

	const checkpoint = await startCoordinatorHarness("checkpoint");
	expect(appendPromptOf(checkpoint.options)).not.toContain("<available_playbooks>");
	expect(toolNames(checkpoint.options?.customTools)).toEqual(
		expect.arrayContaining(["playbook_search", "playbook_read"]),
	);
	expect(checkpoint.coordinator.prompts[0]).not.toContain("<available_playbooks>");
});

test("coordinator wake dedupe depends only on selected card ids", async () => {
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_WAKE_TOP_K", "1");
	const h = await startCoordinatorHarness("wake", {
		kind: "team",
		brief: "排查 JWT 登录态与令牌校验",
	});
	const engine = h.manager.listEngines()[0];
	if (!engine) throw new Error("Missing engine");
	const internals = h.manager as unknown as EngineInternals;
	const entry = internals.live.get(engine.id);
	if (!entry) throw new Error("Missing live entry");
	const first = internals.coordinatorPlaybookWakeBlock(entry, "排查 JWT 登录态与令牌校验");
	expect(first?.text).toContain("jwt-auth-audit");
	expect(first?.text).not.toContain("spa-js-recon");
	internals.commitCoordinatorPlaybookWakeSignature(entry, first?.signature ?? "");
	expect(internals.coordinatorPlaybookWakeBlock(entry, "排查 JWT 登录态与另一段不同文字")).toBeUndefined();
	const changed = internals.coordinatorPlaybookWakeBlock(entry, "SPA 静态 JS 接口测绘");
	expect(changed?.text).toContain("spa-js-recon");
	expect(changed?.signature).not.toBe(first?.signature);
});

test("coordinator cue mode injects on allowed top-level source tools and ignores meta/nested events", async () => {
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_COOLDOWN_MS", "0");
	const h = await startCoordinatorHarness("cue");
	const coordinator = h.coordinator;
	expect(coordinator.isStreaming).toBe(true);
	coordinator.emit({ type: "agent_start" });

	// Meta/mutation tools are skipped by the default cue source allowlist.
	coordinator.emit({
		type: "tool_execution_start",
		toolCallId: "coord-meta",
		toolName: "swarm_read_board",
		args: {},
	});
	coordinator.emit({
		type: "tool_execution_end",
		toolCallId: "coord-meta",
		toolName: "swarm_read_board",
		result: { content: [{ type: "text", text: "probe-cue-jwt response" }] },
		isError: false,
	});
	coordinator.emit({
		type: "tool_execution_start",
		toolCallId: "coord-write",
		toolName: "write",
		args: {},
	});
	coordinator.emit({
		type: "tool_execution_end",
		toolCallId: "coord-write",
		toolName: "write",
		result: { content: [{ type: "text", text: "probe-cue-jwt response" }] },
		isError: false,
	});
	expect(coordinator.customMessages).toHaveLength(0);

	coordinator.emit({
		type: "tool_execution_start",
		toolCallId: "coord-1",
		toolName: "read",
		args: {},
	});
	coordinator.emit({
		type: "tool_execution_end",
		toolCallId: "coord-1",
		toolName: "read",
		result: { content: [{ type: "text", text: "probe-cue-jwt response" }] },
		isError: false,
	});
	expect(coordinator.customMessages).toHaveLength(1);
	expect(coordinator.customMessages[0]?.customType).toBe("swarm-playbook-cue");
	expect(coordinator.customMessages[0]?.content).toContain("jwt-auth-audit");

	// Nested and meta tool events are ignored even with cooldown 0.
	coordinator.emit({
		type: "tool_execution_start",
		toolCallId: "coord-2",
		toolName: "read",
		args: {},
		parentToolCallId: "parent",
	});
	coordinator.emit({
		type: "tool_execution_end",
		toolCallId: "coord-2",
		toolName: "read",
		result: { content: [{ type: "text", text: "probe-cue-spa response" }] },
		isError: false,
		parentToolCallId: "parent",
	});
	coordinator.emit({
		type: "tool_execution_start",
		toolCallId: "coord-3",
		toolName: "swarm_assign",
		args: {},
	});
	coordinator.emit({
		type: "tool_execution_end",
		toolCallId: "coord-3",
		toolName: "swarm_assign",
		result: { content: [{ type: "text", text: "probe-cue-spa response" }] },
		isError: false,
	});
	expect(coordinator.customMessages).toHaveLength(1);
});

test("coordinator cue skips parent codemode cues when nested meta tools ran", async () => {
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_COOLDOWN_MS", "0");
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_TOOLS", "codemode");
	const h = await startCoordinatorHarness("cue");
	const coordinator = h.coordinator;
	coordinator.emit({ type: "agent_start" });
	for (const [parentId, nestedTool] of [
		["cc-read", "playbook_read"],
		["cc-local", "local_board"],
		["cc-board", "swarm_read_board"],
	] as const) {
		coordinator.emit({
			type: "tool_execution_start",
			toolCallId: parentId,
			toolName: "codemode",
			args: {},
		});
		coordinator.emit({
			type: "tool_execution_start",
			toolCallId: `${parentId}-nested`,
			toolName: nestedTool,
			args: {},
			parentToolCallId: parentId,
		});
		coordinator.emit({
			type: "tool_execution_end",
			toolCallId: `${parentId}-nested`,
			toolName: nestedTool,
			result: { content: [{ type: "text", text: "probe-cue-jwt response" }] },
			isError: false,
			parentToolCallId: parentId,
		});
		coordinator.emit({
			type: "tool_execution_end",
			toolCallId: parentId,
			toolName: "codemode",
			result: { content: [{ type: "text", text: "probe-cue-jwt response" }] },
			isError: false,
		});
	}
	expect(coordinator.customMessages).toHaveLength(0);

	coordinator.emit({
		type: "tool_execution_start",
		toolCallId: "cc-bash",
		toolName: "codemode",
		args: {},
	});
	coordinator.emit({
		type: "tool_execution_start",
		toolCallId: "cc-bash-nested",
		toolName: "bash",
		args: {},
		parentToolCallId: "cc-bash",
	});
	coordinator.emit({
		type: "tool_execution_end",
		toolCallId: "cc-bash-nested",
		toolName: "bash",
		result: { content: [{ type: "text", text: "probe-cue-jwt response" }] },
		isError: false,
		parentToolCallId: "cc-bash",
	});
	coordinator.emit({
		type: "tool_execution_end",
		toolCallId: "cc-bash",
		toolName: "codemode",
		result: { content: [{ type: "text", text: "probe-cue-jwt response" }] },
		isError: false,
	});
	expect(coordinator.customMessages).toHaveLength(1);
	expect(coordinator.customMessages[0]?.details).toMatchObject({
		cards: ["jwt-auth-audit"],
		triggerTool: "codemode",
	});
});

function writeRawPlaybook(
	dir: string,
	card: { id: string; name: string; when: string; match: { all: string[]; any?: string[] } },
): void {
	const path = join(dir, "playbooks.json");
	const parsed = JSON.parse(readFileSync(path, "utf8")) as { playbooks: unknown[] };
	parsed.playbooks.push({
		id: card.id,
		name: card.name,
		when: card.when,
		tags: [],
		match: { all: card.match.all, any: card.match.any ?? [] },
		summary: "raw card",
		builtin: false,
		enabled: true,
		createdAt: 1,
		updatedAt: 1,
	});
	writeFileSync(path, `${JSON.stringify(parsed, null, 2)}\n`);
	mkdirSync(join(dir, "playbooks"), { recursive: true });
	writeFileSync(join(dir, "playbooks", `${card.id}.md`), `# ${card.name}\n\nbody\n`, { mode: 0o600 });
}

test("64-char playbook ids use compact local-board keys and persist hint and read fact", async () => {
	const h = await startMemberHarness("cue");
	const longId = "a".repeat(64);
	writeRawPlaybook(h.dir, {
		id: longId,
		name: "Long ID Card",
		when: "long id trigger",
		match: { all: ["probe-long-id"] },
	});
	await h.addWaiting("alice");
	const alice = h.member("alice");
	const assignment = await h.assignTo("alice", "综合排查", "按工具输出了解目标");
	await h.post("@alice 开始");
	const session = h.session("alice");
	await vi.waitFor(() => expect(session.isStreaming).toBe(true));
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_COOLDOWN_MS", "0");
	emitTool(session, "long-1", "bash", { command: "curl" }, "probe-long-id response");
	expect(session.customMessages).toHaveLength(1);
	const message = session.customMessages[0];
	expect(message?.content).toContain(`playbook_read(["${longId}"])`);
	expect(message?.content.length).toBeLessThanOrEqual(400);
	expect((message?.details as { cards?: string[] } | undefined)?.cards).toEqual([longId]);

	const hintKey = playbookCueHintKey(longId);
	const factKey = playbookReadFactKey(longId);
	expect(hintKey.length).toBeLessThanOrEqual(64);
	expect(factKey.length).toBeLessThanOrEqual(64);
	let board = h.internals.store.getLocalBoard(h.engineId, alice.id, assignment);
	expect(board?.hints.find((item) => item.key === hintKey)).toBeDefined();

	const options = [...h.tasks].reverse().find((task) => task.memberId === alice.id);
	options?.onPlaybookRead?.([longId]);
	await drain();
	board = h.internals.store.getLocalBoard(h.engineId, alice.id, assignment);
	expect(board?.hints.some((item) => item.key === hintKey)).toBe(false);
	expect(board?.facts.find((item) => item.key === factKey)?.content).toContain("已读打法卡");
});

test("read facts and hints suppress repeat cues after an engine restart", async () => {
	const h1 = await startMemberHarness("cue");
	await h1.addWaiting("alice");
	const aliceId = h1.member("alice").id;
	const assignment = await h1.assignTo("alice", "综合排查", "按工具输出了解目标");
	await h1.post("@alice 开始");
	const s1 = h1.session("alice");
	await vi.waitFor(() => expect(s1.isStreaming).toBe(true));
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_COOLDOWN_MS", "0");
	emitTool(s1, "c1", "bash", { command: "curl" }, "probe-cue-jwt response");
	expect(s1.customMessages).toHaveLength(1);
	const firstOptions = [...h1.tasks].reverse().find((task) => task.memberId === aliceId);
	firstOptions?.onPlaybookRead?.(["jwt-auth-audit"]);
	await drain();
	emitTool(s1, "c2", "bash", { command: "curl" }, "probe-cue-spa response");
	expect(s1.customMessages).toHaveLength(2);
	let board = h1.internals.store.getLocalBoard(h1.engineId, aliceId, assignment);
	expect(board?.facts.some((item) => item.key === playbookReadFactKey("jwt-auth-audit"))).toBe(true);
	expect(board?.hints.some((item) => item.key === playbookCueHintKey("spa-js-recon"))).toBe(true);
	await h1.settle("alice");
	h1.manager.dispose();

	const h2 = await startMemberHarness("cue", {}, h1.dir);
	expect(h2.engineId).toBe(h1.engineId);
	const entry2 = h2.internals.live.get(h2.engineId);
	expect(entry2?.playbookRead?.size ?? 0).toBe(0);
	expect(entry2?.playbookHinted?.size ?? 0).toBe(0);

	await h2.post("@alice 重启后继续");
	await vi.waitFor(() => expect(h2.session("alice").prompts).toHaveLength(1));
	const s2 = h2.session("alice");
	await vi.waitFor(() => expect(s2.isStreaming).toBe(true));
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_COOLDOWN_MS", "0");
	emitTool(s2, "r1", "bash", { command: "curl" }, "probe-cue-jwt response");
	emitTool(s2, "r2", "bash", { command: "curl" }, "probe-cue-spa response");
	expect(s2.customMessages).toHaveLength(0);
	board = h2.internals.store.getLocalBoard(h2.engineId, aliceId, assignment);
	expect(board?.hints.filter((item) => item.key === playbookCueHintKey("spa-js-recon"))).toHaveLength(1);
	expect(board?.hints.some((item) => item.key === playbookCueHintKey("jwt-auth-audit"))).toBe(false);
});

test("all active modes record executor playbook read facts on the local board", async () => {
	for (const mode of ["tools", "skills", "wake", "cue", "checkpoint", "hybrid"] as const) {
		const h = await startMemberHarness(mode);
		await h.addWaiting("alice");
		const alice = h.member("alice");
		const assignment = await h.assignTo("alice", "综合排查", "按工具输出了解目标");
		const options = [...h.tasks].reverse().find((task) => task.memberId === alice.id);
		if (!options) throw new Error(`Missing member options for ${mode}`);
		options.onPlaybookRead?.(["jwt-auth-audit"]);
		await drain();
		const board = h.internals.store.getLocalBoard(h.engineId, alice.id, assignment);
		expect(board?.facts.some((item) => item.key === playbookReadFactKey("jwt-auth-audit"))).toBe(true);
	}

	const verifier = await startMemberHarness("skills");
	await verifier.addWaiting("vera", "verifier");
	const vera = verifier.member("vera");
	const veraOptions = [...verifier.tasks].reverse().find((task) => task.memberId === vera.id);
	veraOptions?.onPlaybookRead?.(["jwt-auth-audit"]);
	await drain();
	expect(verifier.internals.store.listLocalBoardsForMember(verifier.engineId, vera.id)).toEqual([]);
});

test("cue skips cards already read by another member of the same engine", async () => {
	const h = await startMemberHarness("cue");
	await h.addWaiting("alice");
	await h.addWaiting("bob");
	const alice = h.member("alice");
	await h.assignTo("alice", "综合排查", "按工具输出了解目标");
	await h.assignTo("bob", "综合排查", "按工具输出了解目标");
	await h.post("@alice 开始");
	const aliceSession = h.session("alice");
	await vi.waitFor(() => expect(aliceSession.isStreaming).toBe(true));
	const aliceOptions = [...h.tasks].reverse().find((task) => task.memberId === alice.id);
	aliceOptions?.onPlaybookRead?.(["jwt-auth-audit"]);
	await drain();
	await h.settle("alice");

	await h.post("@bob 开始");
	const bobSession = h.session("bob");
	await vi.waitFor(() => expect(bobSession.isStreaming).toBe(true));
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_COOLDOWN_MS", "0");
	emitTool(bobSession, "b1", "bash", { command: "curl" }, "probe-cue-jwt response");
	expect(bobSession.customMessages).toHaveLength(0);
	emitTool(bobSession, "b2", "bash", { command: "curl" }, "probe-cue-spa response");
	expect(bobSession.customMessages).toHaveLength(1);
	expect(bobSession.customMessages[0]?.details).toMatchObject({ cards: ["spa-js-recon"] });
});

test("team read registry seeds persisted executor read facts after an engine restart", async () => {
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_COOLDOWN_MS", "0");
	const h1 = await startMemberHarness("cue");
	await h1.addWaiting("alice");
	await h1.addWaiting("bob");
	const alice = h1.member("alice");
	await h1.assignTo("alice", "综合排查", "按工具输出了解目标");
	await h1.assignTo("bob", "综合排查", "按工具输出了解目标");
	await h1.post("@alice 开始");
	const aliceSession = h1.session("alice");
	await vi.waitFor(() => expect(aliceSession.isStreaming).toBe(true));
	const aliceOptions = [...h1.tasks].reverse().find((task) => task.memberId === alice.id);
	aliceOptions?.onPlaybookRead?.(["jwt-auth-audit"]);
	await drain();
	await h1.settle("alice");
	h1.manager.dispose();

	const h2 = await startMemberHarness("cue", {}, h1.dir);
	const entry2 = h2.internals.live.get(h2.engineId);
	expect(entry2?.playbookTeamRead?.size ?? 0).toBe(0);
	await h2.post("@bob 重启后开始");
	const bobSession = h2.session("bob");
	await vi.waitFor(() => expect(bobSession.isStreaming).toBe(true));
	emitTool(bobSession, "b1", "bash", { command: "curl" }, "probe-cue-jwt response");
	expect(bobSession.customMessages).toHaveLength(0);
	emitTool(bobSession, "b2", "bash", { command: "curl" }, "probe-cue-spa response");
	expect(bobSession.customMessages).toHaveLength(1);
	expect(bobSession.customMessages[0]?.details).toMatchObject({ cards: ["spa-js-recon"] });
	expect(entry2?.playbookTeamRead?.has("jwt-auth-audit")).toBe(true);
});

test("hybrid labels a cue as indexed only when the card was actually rendered in the opening index", async () => {
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_MAX_CARDS", "1");
	const h = await startMemberHarness("hybrid");
	await h.addWaiting("alice");
	await h.assignTo("alice", "JWT 登录态审计", "确认 JWT 登录与令牌算法");
	const options = [...h.tasks].reverse().find((task) => task.memberId === h.member("alice").id);
	expect(options?.appendPrompt).toContain("jwt-auth-audit");
	expect(options?.appendPrompt).not.toContain("spa-js-recon");

	await h.post("@alice 开始");
	const session = h.session("alice");
	await vi.waitFor(() => expect(session.isStreaming).toBe(true));
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_COOLDOWN_MS", "0");
	emitTool(session, "omitted-1", "bash", { command: "curl" }, "probe-cue-spa response");
	expect(session.customMessages).toHaveLength(1);
	expect(session.customMessages[0]?.content).not.toContain("已在开局索引中");
	expect(session.customMessages[0]?.details).toMatchObject({ indexed: false });
});

test("wake dedupe signature is committed only after a successful turn, so a failed prompt retries with the index", async () => {
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_WAKE_TOP_K", "1");
	const h = await startMemberHarness("wake");
	await h.addWaiting("alice");
	const alice = h.member("alice");
	const session = h.session("alice");
	await h.assignTo("alice", "JWT 登录态审计", "检查 JWT 登录与令牌算法");
	expect(session.prompts.at(-1)).toContain("<available_playbooks>");

	session.failNextPrompt = true;
	const entry = h.internals.live.get(h.engineId);
	if (!entry) throw new Error("Missing live entry");
	const port = h.internals.coordinatorPort(entry) as {
		assign(input: Record<string, unknown>): Promise<{ error?: string; assignment?: { id: string } }>;
	};
	const res = await port.assign({
		title: "SPA 静态 JS 接口测绘",
		objective: "分析 SPA 前端 JS bundle 提取接口",
		owner: "alice",
		target: null,
		scopeRules: "",
		criteria: ["提供复现请求与响应"],
		requiresReview: true,
	});
	expect(res.error).toBeUndefined();
	await vi.waitFor(() => expect(h.internals.store.getMember(alice.id)?.stateReason).toBe("model_error"));
	expect(session.prompts.at(-1)).toContain("<available_playbooks>");

	// Operator recovery clears the error hold and schedules the requeued delivery.
	h.internals.store.updateMember(alice.id, { stateReason: "idle", stateDetail: null });
	h.internals.store.setMemberRuntimeState(alice.id, { errorStreak: 0 });
	const promptsBeforeRetry = session.prompts.length;
	h.internals.schedule();
	await vi.waitFor(() => expect(session.prompts.length).toBeGreaterThan(promptsBeforeRetry));
	const retryPrompt = session.prompts.at(-1) ?? "";
	expect(retryPrompt).toContain("<available_playbooks>");
	expect(retryPrompt).toContain("spa-js-recon");
	await h.settle("alice");
});
