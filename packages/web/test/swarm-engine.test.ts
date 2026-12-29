/**
 * The Swarm orchestrator end to end: the real manager, scheduler and SQLite store,
 * with a fake coordinator session and a fake session per member.
 *
 * Pinned here:
 * - a run starts with a coordinator and nobody else; the coordinator builds the
 *   team, and only the member a post addresses is woken;
 * - a waiting member costs nothing: no prompt and no timer until a post reaches it;
 * - a member runs one turn at a time, and a mention that lands mid-turn is read by
 *   the very next turn;
 * - an artifact wakes its verifier, a rework verdict wakes its author in the same
 *   conversation, and approving a new version is a new decision;
 * - pause, abort, removal and a failed model call each leave the team in a state the
 *   operator can see and continue from, and nothing restarts on its own;
 * - the run cannot be finished while work is open, and a finished run can be reopened;
 * - the schedule drives all of it, and an old commander run is read-only history.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSessionEvent, SessionManager, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, type Mock, test, vi } from "vitest";
import { resolveDoctrines } from "../src/doctrines.ts";
import {
	buildCoordinatorBrief,
	EngineManager,
	engineHasWorkInFlight,
	MEMBER_STALL_HEARTBEAT_MS,
	type RuntimeAcquireMemberSession,
	TEAM_QUIET_RETRY_BASE_MS,
} from "../src/engine.ts";
import { EngineStore } from "../src/engine-store.ts";
import type { EngineSubmission } from "../src/engine-submission.ts";
import { addLibraryEntry, setLibraryRole } from "../src/model-library.ts";
import type {
	SentinelEngine,
	SentinelEngineCreateInput,
	SentinelEngineEvent,
	SentinelEngineLimits,
	SentinelProjectInfo,
	SentinelSwarmDelivery,
	SentinelSwarmMember,
	SentinelSwarmPost,
} from "../src/protocol.ts";
import { engineWorkspaceSegment, type MemberSessionOptions } from "../src/sentinel-session.ts";
import { EXECUTOR_APPEND_PROMPT, SwarmMemberTurnRunner, VERIFIER_APPEND_PROMPT } from "../src/swarm-member-runner.ts";
import { createSwarmCoordinatorTools, type SwarmCoordinatorPort } from "../src/swarm-tools.ts";
import { writeLegacyEngineDatabase } from "./legacy-fixtures.ts";

const LIMITS: SentinelEngineLimits = {
	concurrency: 2,
	roundLimit: 3,
	tokenLimit: null,
	timeLimitMin: null,
	maxRetries: 0,
};
const READ_ONLY = "旧版指挥官工程为只读历史记录，不能修改或继续运行，请新建 Swarm 工程";
/** A fixed instant to plan schedules around, so the tests do not depend on the wall clock. */
const START = Date.UTC(2026, 11, 14, 1, 0, 0);
const HOUR = 3_600_000;

function input(overrides: Partial<SentinelEngineCreateInput> = {}): SentinelEngineCreateInput {
	const kind = overrides.kind === "team" ? "team" : "engagement";
	return {
		name: "内网打点",
		reportTemplateId: "builtin-pentest",
		targets: "10.0.0.5\nexample.test 外网入口",
		doctrines: ["attack-defense-web"],
		presetOptional: true,
		// Existing engagement tests assume independent verifiers are on; new tasks default off in production.
		...(kind === "engagement" ? { verifiersEnabled: true } : {}),
		limits: LIMITS,
		gateMode: "auto",
		...overrides,
	};
}

type ToolCall = { text: string; isError: boolean };
type Member = SentinelSwarmMember;
type Delivery = SentinelSwarmDelivery;
type TurnEnd = { aborted?: boolean; error?: string };

async function call(tool: ToolDefinition, params: Record<string, unknown>): Promise<ToolCall> {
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

/** Let every pending promise chain run. Nothing here waits on a timer. */
async function drain(): Promise<void> {
	for (let index = 0; index < 80; index += 1) await Promise.resolve();
}

/**
 * One conversation. A coordinator's turn stays open until a test ends it, the way a
 * real one stays open for minutes; a member's prompt returns at once and its turn
 * ends when the test reports the settle.
 */
class FakeSession {
	readonly id: string;
	readonly prompts: string[] = [];
	readonly messages: unknown[] = [];
	isIdle = true;
	isStreaming = false;
	abortCount = 0;
	usage = { tokens: { input: 1, output: 1, total: 2 }, cost: 0 };
	/**
	 * When set, `abort()` only returns once `toolReturned()` is called. A real
	 * session cannot finish aborting while it is still running a tool.
	 */
	abortHeldByTool = false;
	private readonly holdPrompts: boolean;
	private finishers: Array<() => void> = [];
	private toolDone: Array<() => void> = [];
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

	/** Open turns that have not been ended yet. */
	held(): number {
		return this.finishers.length;
	}

	/** End the oldest open turn; `last` becomes the assistant's final message. */
	finish(last?: { stopReason: string; errorMessage?: string }): void {
		this.messages.push({
			role: "assistant",
			stopReason: last?.stopReason ?? "stop",
			errorMessage: last?.errorMessage,
			content: [{ type: "text", text: "" }],
		});
		this.finishers.shift()?.();
	}

	/** Report the end of the agent loop the way the real session does. */
	settle(end: TurnEnd = {}): void {
		this.isIdle = true;
		this.isStreaming = false;
		this.messages.push({
			role: "assistant",
			stopReason: end.error ? "error" : end.aborted ? "aborted" : "stop",
			errorMessage: end.error,
			content: [{ type: "text", text: end.error ?? "" }],
		});
		for (const handler of [...this.handlers])
			handler({ type: "agent_settled", aborted: end.aborted === true } as AgentSessionEvent);
	}

	async abort(): Promise<void> {
		this.abortCount += 1;
		for (const finish of this.finishers.splice(0)) finish();
		if (this.abortHeldByTool) await new Promise<void>((resolve) => this.toolDone.push(resolve));
	}

	/** The tool this session was running has returned. */
	toolReturned(): void {
		for (const done of this.toolDone.splice(0)) done();
	}

	dispose(): void {}
}

interface EngineLiveInternals {
	engine: SentinelEngine;
	coordinator?: FakeSession;
	lifecycle: number;
	nudges: number;
	coordinatorPromptInFlight: boolean;
	memberPromises: Map<string, Promise<void>>;
}

/** Exercise the real scheduler and store without a provider. */
interface ManagerInternals {
	store: EngineStore;
	live: Map<string, EngineLiveInternals>;
	coordinatorPort(entry: EngineLiveInternals): SwarmCoordinatorPort;
	checkQuietTeam(entry: EngineLiveInternals, lifecycle: number): void;
	checkStalledMembers(now?: number): void;
	runScheduler(): Promise<void>;
}

interface Hooks {
	onChange: Mock<(engine: SentinelEngine) => void>;
	onCoordinatorEvent: Mock<(engineId: string, event: SentinelEngineEvent) => void>;
	onMemberEvent: Mock<(memberId: string, event: SentinelEngineEvent) => void>;
	onPost: Mock<(engineId: string, post: SentinelSwarmPost) => void>;
	archiveReport: Mock<
		(engine: SentinelEngine, report: string, template: unknown, fields: unknown, version: number) => Promise<void>
	>;
	beforeStart: Mock<(engine: SentinelEngine) => Promise<{ ok: boolean; error?: string }>>;
}

interface Run {
	readonly engineId: string;
	readonly entry: EngineLiveInternals;
	coordinator: FakeSession;
}

interface Harness {
	readonly dir: string;
	manager: EngineManager;
	internals: ManagerInternals;
	hooks: Hooks;
	/** Every session the host was asked to open, oldest first. */
	asks: MemberSessionOptions[];
	/** Sessions the host refuses to open, by member title, with the error thrown. */
	acquireFails: Map<string, string>;
	/** The most sessions one member had open at the same time. */
	readonly maxConcurrentPerMember: number;
	/** The run `setup` started. */
	first: Run;
	/** The handle of a run the manager already holds. */
	run(engineId: string): Run;
	/** Create a run through the manager and give it a coordinator a test can read. */
	startRun(overrides?: Partial<SentinelEngineCreateInput>, submission?: EngineSubmission): Promise<Run>;
	/** Give a run a fresh coordinator session, as the manager must whenever it reopens one. */
	attach(run: Run): void;
	board(run: Run): SentinelEngine;
	posts(run: Run): SentinelSwarmPost[];
	member(run: Run, name: string): Member;
	/** The member's session; a member that was never woken has none. */
	session(run: Run, name: string): FakeSession;
	/** Coordinator tools bound to one port, so a test sees what one coordinator sees. */
	tools(run: Run): ToolDefinition[];
	/** The coordinator posts `body` to the board. */
	post(run: Run, body: string, params?: Record<string, unknown>): Promise<ToolCall>;
	deliveries(run: Run, name: string): Delivery[];
	attempts(run: Run, name: string): number;
	/** End the coordinator's open turn and let what follows settle. */
	endTurn(run: Run, last?: { stopReason: string; errorMessage?: string }): Promise<void>;
	/** Report the end of a member's turn and let what follows settle. */
	settle(run: Run, name: string, end?: TurnEnd): Promise<void>;
	/** Run one of a member's own tools, as its model would, and let what follows settle. */
	use(run: Run, name: string, tool: string, params?: Record<string, unknown>): Promise<ToolCall>;
	/** The coordinator prompt carrying `fragment`; ends the open turn so it can arrive. */
	told(run: Run, fragment: string): Promise<string>;
}

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

function project(dir: string): SentinelProjectInfo {
	return { id: "p1", name: "测试项目", container: "fake-container", cwd: dir };
}

/**
 * One agent directory with a project. `seed` runs before the manager opens the
 * directory, so it can leave behind what an earlier process would have.
 */
async function setup(
	options: {
		noRun?: boolean;
		concurrency?: number;
		input?: Partial<SentinelEngineCreateInput>;
		project?: Partial<SentinelProjectInfo> & { workDirName?: string };
		seed?: (dir: string) => void;
	} = {},
): Promise<Harness> {
	const dir = mkdtempSync(join(tmpdir(), "sentinel-swarm-engine-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const projectInfo: SentinelProjectInfo & { workDirName?: string } = { ...project(dir), ...options.project };
	writeFileSync(
		join(dir, "projects.json"),
		JSON.stringify({ projects: [{ ...projectInfo, workDir: dir, createdAt: "" }] }),
	);
	options.seed?.(dir);

	const hooks: Hooks = {
		onChange: vi.fn<(engine: SentinelEngine) => void>(),
		onCoordinatorEvent: vi.fn<(engineId: string, event: SentinelEngineEvent) => void>(),
		onMemberEvent: vi.fn<(memberId: string, event: SentinelEngineEvent) => void>(),
		onPost: vi.fn<(engineId: string, post: SentinelSwarmPost) => void>(),
		archiveReport: vi.fn(async () => {}),
		beforeStart: vi.fn<(engine: SentinelEngine) => Promise<{ ok: boolean; error?: string }>>(),
	};
	hooks.beforeStart.mockResolvedValue({ ok: true });

	const asks: MemberSessionOptions[] = [];
	const acquireFails = new Map<string, string>();
	const attempts = new Map<string, number>();
	const sessions = new Map<string, FakeSession>();
	const open = new Map<string, number>();
	let maxConcurrentPerMember = 0;
	const acquire: RuntimeAcquireMemberSession = async (options) => {
		attempts.set(options.taskTitle, (attempts.get(options.taskTitle) ?? 0) + 1);
		const failure = acquireFails.get(options.taskTitle);
		if (failure) throw new Error(failure);
		asks.push(options);
		let session = sessions.get(options.memberId);
		if (!session) {
			session = new FakeSession(`session-${options.memberId}`, { holdPrompts: false });
			sessions.set(options.memberId, session);
		}
		const count = (open.get(options.memberId) ?? 0) + 1;
		open.set(options.memberId, count);
		maxConcurrentPerMember = Math.max(maxConcurrentPerMember, count);
		const own = session;
		return {
			session,
			manager: { getSessionId: () => own.id } as unknown as SessionManager,
			release: () => void open.set(options.memberId, (open.get(options.memberId) ?? 1) - 1),
		};
	};

	const manager = new EngineManager(dir, { ...hooks }, acquire);
	cleanups.push(() => manager.dispose());
	const internals = manager as unknown as ManagerInternals;

	const board = (run: Run): SentinelEngine => {
		const stored = manager.getEngine(run.engineId);
		if (!stored) throw new Error("Missing engine");
		return stored;
	};
	const member = (run: Run, name: string): Member => {
		const found = board(run).members.find((item) => item.name === name);
		if (!found) throw new Error(`Missing member ${name}`);
		return found;
	};
	const attach = (run: Run): void => {
		run.coordinator = new FakeSession(`session-coordinator-${run.engineId}`, { holdPrompts: true });
		run.entry.coordinator = run.coordinator;
	};
	const runOf = (engineId: string): Run => {
		const entry = internals.live.get(engineId);
		if (!entry) throw new Error(`Run ${engineId} is not live`);
		return { engineId, entry, coordinator: undefined as unknown as FakeSession };
	};
	const endTurn = async (run: Run, last?: { stopReason: string; errorMessage?: string }): Promise<void> => {
		if (run.coordinator.held() > 0) run.coordinator.finish(last);
		await drain();
	};

	const harness: Harness = {
		dir,
		manager,
		internals,
		hooks,
		asks,
		acquireFails,
		get maxConcurrentPerMember() {
			return maxConcurrentPerMember;
		},
		first: undefined as unknown as Run,
		run: runOf,
		startRun: async (overrides = {}, submission) => {
			// Hold the environment check until the coordinator is attached, so the run
			// starts the way it does in production but talks to a session a test can read.
			// A scheduled or manual-start run does not check the environment at creation.
			let release: () => void = () => {};
			if (!overrides.schedule && !overrides.manualStart) {
				hooks.beforeStart.mockImplementationOnce(
					() =>
						new Promise<{ ok: boolean; error?: string }>((resolve) => {
							release = () => resolve({ ok: true });
						}),
				);
			}
			const changes = hooks.onChange.mock.calls.length;
			const created = manager.createEngine(
				projectInfo,
				input({ limits: { ...LIMITS, concurrency: options.concurrency ?? 2 }, ...overrides }),
				submission,
			);
			await vi.waitFor(() => expect(hooks.onChange.mock.calls.length).toBe(changes + 1));
			const stored = hooks.onChange.mock.calls[changes]?.[0];
			if (!stored) throw new Error("Missing engine");
			const run = runOf(stored.id);
			attach(run);
			release();
			if (stored.status === "running") {
				await vi.waitFor(() => expect(run.coordinator.prompts).toHaveLength(1));
				run.coordinator.finish();
			}
			await created;
			await drain();
			return run;
		},
		attach,
		board,
		posts: (run) => internals.store.listPosts(run.engineId, { limit: 1000 }),
		member,
		session: (run, name) => sessionOf(run, name),
		tools: (run) => createSwarmCoordinatorTools(internals.coordinatorPort(run.entry)),
		post: async (run, body, params = {}) => {
			const result = await call(toolNamed(harness.tools(run), "swarm_post"), { body, ...params });
			await drain();
			return result;
		},
		deliveries: (run, name) =>
			internals.store
				.listEngineDeliveries(run.engineId)
				.filter((item) => item.recipientMemberId === member(run, name).id),
		attempts: (_run, name) => attempts.get(`@${name}`) ?? 0,
		endTurn,
		settle: async (run, name, end) => {
			sessionOf(run, name).settle(end);
			await drain();
		},
		use: async (run, name, tool, params = {}) => {
			const options = [...asks].reverse().find((ask) => ask.memberId === member(run, name).id);
			if (!options) throw new Error(`@${name} has no session to call tools from`);
			const result = await call(toolNamed(options.memberTools, tool), params);
			await drain();
			return result;
		},
		told: async (run, fragment) => {
			await endTurn(run);
			const found = run.coordinator.prompts.find((text) => text.includes(fragment));
			if (!found) throw new Error(`The coordinator was not told: ${fragment}`);
			return found;
		},
	};
	function sessionOf(run: Run, name: string): FakeSession {
		const found = sessions.get(member(run, name).id);
		if (!found) throw new Error(`@${name} was never woken`);
		return found;
	}
	if (!options.noRun) harness.first = await harness.startRun(options.input);
	return harness;
}

/** Add an executor or verifier the way the coordinator does. */
async function addMember(
	h: Harness,
	run: Run,
	name: string,
	role: "executor" | "verifier" = "executor",
	group?: string,
): Promise<ToolCall> {
	const result = await call(toolNamed(h.tools(run), "swarm_add_member"), {
		name,
		role,
		...(group ? { group } : {}),
		brief: `${name} 负责自己方向的目标排查。`,
	});
	await drain();
	return result;
}

async function assign(
	h: Harness,
	run: Run,
	owner: string,
	options: { verifier?: string; requiresReview?: boolean; title?: string; resources?: string[] } = {},
): Promise<ToolCall> {
	const result = await call(toolNamed(h.tools(run), "swarm_assign"), {
		title: options.title ?? `${owner} 的分工`,
		objective: "验证认证边界并留存证据",
		owner,
		...(options.verifier ? { verifier: options.verifier } : {}),
		...(options.requiresReview === undefined ? {} : { requires_review: options.requiresReview }),
		...(options.resources ? { exclusive_resources: options.resources } : {}),
		criteria: ["提供复现请求与响应"],
	});
	await drain();
	return result;
}

/** Add the member and let its onboarding turn end, so it is waiting. */
async function addWaiting(
	h: Harness,
	run: Run,
	name: string,
	role: "executor" | "verifier" = "executor",
	group?: string,
): Promise<void> {
	await addMember(h, run, name, role, group);
	await h.settle(run, name);
}

async function setGoal(
	h: Harness,
	run: Run,
	options: { objective?: string; criteria?: string[] } = {},
): Promise<ToolCall> {
	const result = await call(toolNamed(h.tools(run), "swarm_goal_set"), {
		objective: options.objective ?? "完成蜂群任务说明中的全部要求",
		criteria: options.criteria ?? ["整理仓库接口文档并列出缺失的鉴权说明"],
	});
	await drain();
	return result;
}

async function completeGoal(h: Harness, run: Run, criteria?: string[]): Promise<ToolCall> {
	const goal = h.board(run).goal;
	if (!goal) throw new Error("Missing goal");
	const result = await call(toolNamed(h.tools(run), "swarm_goal_complete"), {
		goal_id: goal.id,
		summary: "全部验收标准已满足",
		evidence: [`/work/evidence/${goal.id}.md`],
		criteria: (criteria ?? goal.criteria).map((criterion) => ({
			criterion,
			met: true,
			evidence: `/work/evidence/${criterion}`,
		})),
	});
	await drain();
	return result;
}

async function blockGoal(h: Harness, run: Run): Promise<ToolCall> {
	const goal = h.board(run).goal;
	if (!goal) throw new Error("Missing goal");
	const result = await call(toolNamed(h.tools(run), "swarm_goal_blocked"), {
		goal_id: goal.id,
		reason: "缺少仓库访问权限",
		evidence: ["403 Forbidden"],
	});
	await drain();
	return result;
}

const EVIDENCE = [{ kind: "file", ref: "/work/evidence/login.txt", label: "请求样本" }];

function assignmentOwnedBy(h: Harness, run: Run, owner: string) {
	const assignment = h.board(run).assignments.find((item) => item.ownerName === owner);
	if (!assignment) throw new Error(`@${owner} has no assignment`);
	return assignment;
}

function memberState(h: Harness, run: Run, name: string): string[] {
	const member = h.member(run, name);
	return [member.status, member.stateReason, member.stateDetail ?? "-"];
}

describe("starting a run", () => {
	test("a new run defaults to independent verifiers disabled when the field is omitted", async () => {
		const h = await setup({
			input: { verifiersEnabled: undefined },
		});
		expect(h.board(h.first).verifiersEnabled).toBe(false);
	});

	test("a new run is a Swarm run with a briefed coordinator and nobody else", async () => {
		const h = await setup();
		const run = h.first;
		const engine = h.board(run);
		expect([engine.architecture, engine.status]).toEqual(["swarm", "running"]);
		expect(engine.startedAt).not.toBeNull();
		expect(engine.verifiersEnabled).toBe(true);
		// The coordinator is on its second turn (see below), so it reads as working.
		expect(engine.members.map((item) => [item.role, item.name, item.handle, item.status, item.stateReason])).toEqual([
			["coordinator", "coordinator", "coordinator", "working", "working"],
		]);
		expect([engine.assignments, engine.postCount, engine.tasks]).toEqual([[], 0, []]);

		expect(run.coordinator.prompts[0]).toContain("Swarm 工程「内网打点」已启动");
		expect(run.coordinator.prompts[0]).toContain("swarm_goal_set");
		expect(run.coordinator.prompts[0]).toContain("swarm_add_member");
		// Its first turn ended without a Goal or team, so it was asked to set Goal and decide.
		expect(run.coordinator.prompts[1]).toContain("工程当前静默，尚未设定 Goal");
		expect(run.coordinator.prompts[1]).toContain("全队当前静默且无未结案分工");
		expect(run.coordinator.held()).toBe(1);
		expect(h.asks).toEqual([]);
		expect(h.hooks.beforeStart).toHaveBeenCalledTimes(1);
		expect(h.hooks.onChange.mock.calls.at(-1)?.[0].status).toBe("running");
	});

	test("limits are clamped and the target list is cleaned up", async () => {
		const h = await setup({
			input: {
				limits: { concurrency: 99, roundLimit: 0, tokenLimit: -5, timeLimitMin: 2.6, maxRetries: 99 },
				targets: "  \n 10.0.0.5 \nexample.test, 外网\n\n",
			},
		});
		expect(h.board(h.first).limits).toEqual({
			concurrency: 20,
			roundLimit: 3,
			tokenLimit: null,
			timeLimitMin: 3,
			maxRetries: 10,
		});
		expect(h.board(h.first).targets).toEqual([{ target: "10.0.0.5" }, { target: "example.test", note: "外网" }]);
	});

	test("a run whose environment check fails is left paused with the reason", async () => {
		const h = await setup();
		h.hooks.beforeStart.mockResolvedValueOnce({ ok: false, error: "容器未运行" });
		const created = h.manager.createEngine(project(h.dir), input({ name: "第二次" }));
		await expect(created).rejects.toThrow("容器未运行");
		const failed = h.manager.listEngines().find((engine) => engine.name === "第二次");
		if (!failed) throw new Error("Missing engine");
		expect([failed.status, failed.pauseNote, failed.startedAt]).toEqual([
			"paused",
			"启动失败：容器未运行",
			expect.any(Number),
		]);
		expect(h.manager.listEngines()).toHaveLength(2);
	});

	test("a run with no coordinator model is paused with the reason", async () => {
		const h = await setup({ noRun: true });
		await expect(h.manager.createEngine(project(h.dir), input())).rejects.toThrow("协调者模型未配置");
		const engine = h.manager.listEngines()[0];
		if (!engine) throw new Error("Missing engine");
		expect(engine.pauseNote).toBe(
			"启动失败：协调者模型未配置：请先在「设置 → 模型 → 工程角色分配」给「协调者」选择模型（或让它跟随主模型）",
		);
		expect(engine.status).toBe("paused");
	});

	test("a manual-start run is saved paused without a start check and starts on resume", async () => {
		const h = await setup({ noRun: true });
		const run = await h.startRun({ manualStart: true });
		const saved = h.board(run);
		expect(saved).toMatchObject({
			status: "paused",
			startedAt: null,
			schedule: null,
			pauseNote: "已保存，等待手动启动",
		});
		expect([h.hooks.beforeStart.mock.calls.length, run.coordinator.prompts.length]).toEqual([0, 0]);
		expect(saved.members.map((item) => [item.role, item.status, item.stateReason])).toEqual([
			["coordinator", "waiting", "idle"],
		]);

		h.attach(run);
		const resuming = h.manager.resumeEngine(run.engineId);
		await vi.waitFor(() => expect(run.coordinator.prompts).toHaveLength(1));
		expect(run.coordinator.prompts[0]).toContain("Swarm 工程「内网打点」已启动");
		run.coordinator.finish();
		await resuming;
		await drain();
		const started = h.board(run);
		expect(started.status).toBe("running");
		expect(started.pauseNote).toBeNull();
		expect(started.startedAt).toEqual(expect.any(Number));
	});

	test("bad input is refused before anything is stored", async () => {
		const h = await setup({ noRun: true });
		const cases: Array<[Partial<SentinelEngineCreateInput>, string]> = [
			[{ name: "   " }, "工程名称不能为空"],
			[{ targets: " \n " }, "目标列表不能为空（一行一个目标，可带备注）"],
			[{ doctrines: [] }, "请至少选择一个指挥思路"],
			[{ doctrines: ["no-such-doctrine"] }, "请至少选择一个指挥思路"],
			[{ reportTemplateId: "" }, "请选择报告类型和模板"],
			[{ gateMode: "ai" }, "未配置守门模型"],
			[{ capabilities: { droid: "yes" as unknown as boolean } }, "工程能力开关格式错误"],
			[{ verifiersEnabled: "no" as unknown as boolean }, "验证者开关格式错误"],
			[{ manualStart: "yes" as unknown as boolean }, "手动启动开关格式错误"],
			[
				{ manualStart: true, schedule: { timezone: "UTC", startAt: START + HOUR } },
				"不能同时设置定时计划和手动启动",
			],
		];
		for (const [override, message] of cases) {
			await expect(h.manager.createEngine(project(h.dir), input(override)), message).rejects.toThrow(message);
		}
		expect(h.manager.listEngines()).toEqual([]);
	});

	test("a team requires its name and task brief and ignores engagement fields", async () => {
		const h = await setup({ noRun: true });
		const base = { kind: "team" as const, brief: "整理仓库接口文档", reportTemplateId: undefined };
		await expect(h.manager.createEngine(project(h.dir), input({ ...base, name: "  " }))).rejects.toThrow(
			"请填写蜂群名称",
		);
		await expect(h.manager.createEngine(project(h.dir), input({ ...base, brief: "  " }))).rejects.toThrow(
			"请填写任务说明",
		);
		expect(h.manager.listEngines()).toEqual([]);
		const run = await h.startRun(base);
		const engine = h.board(run);
		expect([engine.kind, engine.brief, engine.targets, engine.doctrines, engine.reportTemplate]).toEqual([
			"team",
			"整理仓库接口文档",
			[],
			[],
			null,
		]);
		expect(engine.verifiersEnabled).toBe(false);
	});

	test("a team is driven by its task brief and finishes with a final conclusion when it has no template", async () => {
		const h = await setup({
			input: { kind: "team", brief: "整理仓库接口文档，列出缺失的鉴权说明", reportTemplateId: undefined },
		});
		const run = h.first;
		expect(h.board(run).kind).toBe("team");
		expect(run.coordinator.prompts[0]).toContain("蜂群「内网打点」已启动");
		expect(run.coordinator.prompts[0]).toContain("swarm_goal_set");
		expect(run.coordinator.prompts[1]).toContain("尚未设定 Goal");
		expect(run.coordinator.prompts[1]).toContain("提交最终结论");
		const snapshot = h.manager.reportSnapshot(run.engineId);
		expect(snapshot.markdown).toContain("# 蜂群进度快照：内网打点");
		expect(snapshot.markdown).toContain("- 任务说明：");
		expect(snapshot.markdown).toContain("整理仓库接口文档，列出缺失的鉴权说明");
		expect(snapshot.markdown).not.toContain("目标数");

		const finish = toolNamed(h.tools(run), "swarm_finish");
		const report = "# 最终结论\n\n接口文档缺少鉴权说明。";
		expect(await call(finish, { report })).toEqual({
			text: "不能结束工程：蜂群还没有 Goal：请先调用 swarm_goal_set 从任务说明提炼目标与逐条验收标准，达成或上报阻塞后才能用 swarm_finish 收尾。",
			isError: true,
		});
		expect(h.board(run).goal).toBeNull();

		expect((await setGoal(h, run)).isError).toBe(false);
		const active = h.board(run).goal;
		expect(active).toMatchObject({ status: "active", roundsUsed: 0, noProgressStreak: 0 });
		expect(active?.objective).toBe("完成蜂群任务说明中的全部要求");
		expect(active?.criteria).toEqual(["整理仓库接口文档并列出缺失的鉴权说明"]);
		expect(await call(finish, { report })).toEqual({
			text: "不能结束工程：Goal 尚未达成（自动续跑已用 0/3 轮）：请继续推进；满足全部验收标准后用 swarm_goal_complete 逐条提交证据，确实无法推进时用 swarm_goal_blocked 上报阻塞。",
			isError: true,
		});

		expect((await completeGoal(h, run)).isError).toBe(false);
		expect(h.board(run).goal).toMatchObject({
			status: "completed",
			completion: { summary: "全部验收标准已满足", criteria: [expect.objectContaining({ met: true })] },
		});
		const saved = await call(finish, { report });
		expect(saved).toEqual({ text: "已结束，最终结论已保存。", isError: false });
		const done = h.board(run);
		expect([done.status, done.report, done.reportTemplate]).toEqual([
			"completed",
			"# 最终结论\n\n接口文档缺少鉴权说明。",
			null,
		]);
		expect(done.reportVersions.map((item) => item.version)).toEqual([1]);
		expect(h.hooks.archiveReport).not.toHaveBeenCalled();
		expect(h.manager.reportSnapshot(run.engineId, 1)).toEqual({
			filename: "内网打点-最终结论-v1.md",
			markdown: "# 最终结论\n\n接口文档缺少鉴权说明。",
		});
	});

	test("a team has no target list and can be paused and resumed without a template", async () => {
		const h = await setup({
			input: { kind: "team", brief: "整理仓库接口文档", reportTemplateId: undefined },
		});
		const run = h.first;
		expect(() => h.manager.addTargets(run.engineId, "10.0.0.9")).toThrow("蜂群没有目标清单，请直接向协调者追加要求");
		await h.manager.pauseEngine(run.engineId);
		h.attach(run);
		const resuming = h.manager.resumeEngine(run.engineId);
		await vi.waitFor(() => expect(run.coordinator.prompts).toHaveLength(1));
		expect(run.coordinator.prompts[0]).toContain("蜂群已恢复运行");
		expect(run.coordinator.prompts[0]).toContain("【结论摘要】（自动汇总自成果与复核，供参考）\n（暂无已提交成果）");
		expect(run.coordinator.prompts[0]).toContain("用 swarm_finish 提交最终结论");
		run.coordinator.finish();
		await resuming;
		await drain();
		expect(h.board(run).status).toBe("running");
	});

	test("steering a paused swarm queues refreshed context for its coordinator before resume", async () => {
		const h = await setup({ input: { kind: "team", brief: "处理单题" } });
		const run = h.first;
		await addMember(h, run, "worker");
		await h.manager.pauseEngine(run.engineId);
		const promptCount = run.coordinator.prompts.length;

		await h.manager.steerCoordinator(
			run.engineId,
			"第二轮：使用新靶场地址 10.0.0.8:8080，已提交 1/2 个 flag，截止时间 2030-01-01T00:30:00Z；严禁使用旧地址。",
			{ replaceBrief: true },
		);
		expect(h.board(run).brief).toContain("10.0.0.8:8080");
		expect(h.board(run).brief).not.toContain("处理单题");
		const coordinatorBrief = buildCoordinatorBrief(h.board(run), [], [], "resume");
		expect(coordinatorBrief).toContain("10.0.0.8:8080");
		expect(coordinatorBrief).not.toContain("处理单题");
		expect(run.coordinator.prompts).toHaveLength(promptCount);
		expect(h.posts(run).at(-1)).toMatchObject({ kind: "steering", authorName: "operator" });
		expect(h.deliveries(run, "coordinator").at(-1)?.status).toBe("pending");
		expect(h.deliveries(run, "worker").at(-1)?.status).toBe("pending");

		h.attach(run);
		const resuming = h.manager.resumeEngine(run.engineId);
		await vi.waitFor(() => expect(run.coordinator.prompts.length).toBeGreaterThan(0));
		expect(run.coordinator.prompts[0]).toContain("10.0.0.8:8080");
		expect(run.coordinator.prompts[0]).toContain("已提交 1/2 个 flag");
		run.coordinator.finish();
		await resuming;
		await drain();
		expect(h.session(run, "worker").prompts.at(-1)).toContain("10.0.0.8:8080");
		h.session(run, "worker").settle();
		await drain();
		expect(h.deliveries(run, "worker").at(-1)?.status).toBe("acked");
		expect(h.board(run).status).toBe("running");
	});

	test("a submission makes one run however many times it arrives, and stays with its project", async () => {
		const h = await setup({ noRun: true });
		const submission = {
			source: "security-check",
			key: "req-1",
			brief: "检查登录面",
			doctrines: resolveDoctrines(h.dir, ["security-check"]),
			data: { rules: [{ id: "R-1", name: "弱口令" }] },
		};
		const run = await h.startRun({ name: "安全检查" }, submission);
		const first = h.board(run);
		const again = await h.manager.createEngine(project(h.dir), input({ name: "安全检查" }), submission);
		expect(again.id).toBe(first.id);
		expect([
			first.submissionSource,
			h.manager.findSubmittedEngine("security-check", "req-1")?.id,
			h.manager.getSubmission(first.id)?.brief,
		]).toEqual(["security-check", first.id, "检查登录面"]);
		// The submission names the doctrine the run follows.
		expect(first.doctrines).toEqual(["security-check"]);
		expect(h.manager.listEngines()).toHaveLength(1);
		await expect(
			h.manager.createEngine({ ...project(h.dir), id: "p2" }, input({ name: "安全检查" }), submission),
		).rejects.toThrow("工程提交所属项目不匹配");
	});

	test("a quiet run is asked to decide three times and then left paused for the operator", async () => {
		const h = await setup();
		const run = h.first;
		for (let nudge = 2; nudge <= 3; nudge += 1) await h.endTurn(run);
		await h.endTurn(run);

		const engine = h.board(run);
		expect([engine.status, engine.pauseNote]).toEqual(["paused", "团队全部静默且协调者未推进，工程已暂停等待操作员"]);
		// The opening turn, three nudges, and nothing after the pause.
		expect(run.coordinator.prompts).toHaveLength(4);
		expect(run.coordinator.prompts.slice(1).every((text) => text.startsWith("工程当前静默，尚未设定 Goal"))).toBe(
			true,
		);
		expect(run.entry.coordinator).toBeUndefined();
		expect(memberState(h, run, "coordinator")).toEqual([
			"waiting",
			"paused",
			"团队全部静默且协调者未推进，工程已暂停等待操作员",
		]);
	});

	test("a quiet run with an open assignment is told which ones are open", async () => {
		const h = await setup();
		const run = h.first;
		await addWaiting(h, run, "recon");
		await assign(h, run, "recon", { title: "登录面排查" });
		await h.settle(run, "recon");
		await h.endTurn(run);
		const assignment = assignmentOwnedBy(h, run, "recon");
		expect(run.coordinator.prompts.at(-1)).toContain(
			`全队当前静默，但仍有 1 项未结案分工（${assignment.id}[in_progress]）。请推进复核/返工或取消无意义分工。`,
		);
	});

	test("work in flight is reported for a running or scheduled run and for nothing else", async () => {
		const h = await setup();
		expect(engineHasWorkInFlight(h.board(h.first))).toBe(true);
		await h.manager.pauseEngine(h.first.engineId);
		expect(engineHasWorkInFlight(h.board(h.first))).toBe(false);
	});
});

describe("team goal", () => {
	test("both engagement and team coordinators set a Goal once, and it cannot be replaced", async () => {
		const h = await setup();
		const run = h.first;
		expect(h.board(run).goal).toBeNull();
		expect(
			(await setGoal(h, run, { objective: "覆盖授权目标并核实风险", criteria: ["核查 10.0.0.5 与外网入口"] }))
				.isError,
		).toBe(false);
		expect(await setGoal(h, run)).toEqual({
			text: "设定 Goal 失败：本工程已有 Goal（进行中），不能重复设定或覆盖；请围绕现有 Goal 推进。",
			isError: true,
		});
		expect(h.board(run).goal?.status).toBe("active");

		const team = await setup({
			input: { kind: "team", brief: "整理接口文档", reportTemplateId: undefined },
		});
		const teamRun = team.first;
		expect((await setGoal(team, teamRun)).isError).toBe(false);
		expect(await setGoal(team, teamRun)).toEqual({
			text: "设定 Goal 失败：本蜂群已有 Goal（进行中），不能重复设定或覆盖；请围绕现有 Goal 推进。",
			isError: true,
		});
		expect(team.board(teamRun).goal?.status).toBe("active");
	});

	test("a blocked Goal lets the team finish and records the blocker", async () => {
		const h = await setup({
			input: { kind: "team", brief: "整理接口文档", reportTemplateId: undefined },
		});
		const run = h.first;
		await setGoal(h, run);
		const finish = toolNamed(h.tools(run), "swarm_finish");
		expect((await call(finish, { report: "# 最终结论" })).isError).toBe(true);

		const blocked = await blockGoal(h, run);
		expect(blocked.isError).toBe(false);
		expect(blocked.text).toContain("Goal 已标记阻塞");
		expect(h.board(run).goal).toMatchObject({
			status: "blocked",
			blocked: { reason: "缺少仓库访问权限", evidence: ["403 Forbidden"] },
			progress: { blockers: ["缺少仓库访问权限"] },
		});
		expect(await call(finish, { report: "# 最终结论\n\n阻塞：缺少仓库访问权限" })).toEqual({
			text: "已结束，最终结论已保存。",
			isError: false,
		});
		expect(h.board(run).status).toBe("completed");
	});

	test("members never see the Goal and never receive Goal tools", async () => {
		const h = await setup({
			input: { kind: "team", brief: "整理接口文档", reportTemplateId: undefined },
		});
		const run = h.first;
		await setGoal(h, run, { objective: "整理接口文档", criteria: ["列出缺失的鉴权说明"] });
		await addWaiting(h, run, "recon");
		const memberTools = h.asks.at(-1)?.memberTools.map((tool) => tool.name) ?? [];
		expect(memberTools).not.toContain("swarm_goal_set");
		expect(memberTools).not.toContain("swarm_goal_progress");
		expect(memberTools).not.toContain("swarm_goal_complete");
		expect(memberTools).not.toContain("swarm_goal_blocked");

		const memberRead = await h.use(run, "recon", "swarm_read_board", {});
		expect(memberRead.isError).toBe(false);
		expect(memberRead.text).not.toContain("【Goal");
		expect(memberRead.text).not.toContain("列出缺失的鉴权说明");

		const coordinatorRead = await call(toolNamed(h.tools(run), "swarm_read_board"), {});
		expect(coordinatorRead.text).toContain("【Goal · 进行中】");
		expect(coordinatorRead.text).toContain("目标：整理接口文档");
	});

	test("quiet rounds auto-continue until the budget runs out, then an operator resume resets it", async () => {
		const h = await setup({
			input: {
				kind: "team",
				brief: "整理接口文档",
				reportTemplateId: undefined,
				limits: { ...LIMITS, roundLimit: 2 },
			},
		});
		const run = h.first;
		await setGoal(h, run);
		expect(h.board(run).goal?.roundsUsed).toBe(0);

		// End the opening no-Goal nudge: the first automatic continuation starts.
		await h.endTurn(run);
		expect(run.coordinator.prompts.at(-1)).toContain("【Goal 自动续跑】第 1/2 轮");
		expect(run.coordinator.prompts.at(-1)).toContain("【结论摘要】（自动汇总自成果与复核，供参考）");
		expect(run.coordinator.prompts.at(-1)).toContain("先看【结论摘要】");
		expect(h.board(run).goal).toMatchObject({ roundsUsed: 1, noProgressStreak: 0 });

		// A real board change during the round resets the fuse; updating only the
		// Goal progress text does not count as progress.
		const goalId = h.board(run).goal?.id ?? "";
		const progress = await call(toolNamed(h.tools(run), "swarm_goal_progress"), {
			goal_id: goalId,
			done: ["整理完接口目录"],
			todo: ["补充缺失的鉴权说明"],
		});
		expect(progress.isError).toBe(false);
		const added = await call(toolNamed(h.tools(run), "swarm_object"), {
			action: "add",
			kind: "document",
			label: "接口文档",
		});
		expect(added.isError).toBe(false);
		await h.endTurn(run);
		expect(run.coordinator.prompts.at(-1)).toContain("【Goal 自动续跑】第 2/2 轮");
		expect(h.board(run).goal).toMatchObject({
			roundsUsed: 2,
			noProgressStreak: 0,
			progress: { done: ["整理完接口目录"], todo: ["补充缺失的鉴权说明"] },
		});

		await h.endTurn(run);
		const paused = h.board(run);
		expect([paused.status, paused.pauseNote]).toEqual([
			"paused",
			"Goal 未达成且自动续跑已达上限（2/2 轮），蜂群已暂停等待操作员",
		]);
		expect(paused.goal).toMatchObject({
			status: "active",
			roundsUsed: 2,
			pauseReason: "limit",
		});
		expect(run.entry.coordinator).toBeUndefined();

		h.attach(run);
		const resuming = h.manager.resumeEngine(run.engineId);
		await vi.waitFor(() => expect(run.coordinator.prompts).toHaveLength(1));
		expect(run.coordinator.prompts[0]).toContain("蜂群已恢复运行");
		expect(run.coordinator.prompts[0]).toContain("【结论摘要】");
		expect(run.coordinator.prompts[0]).toContain("自动续跑 0/2 轮");
		expect(run.coordinator.prompts[0]).toContain("Goal 仍处于进行中");
		run.coordinator.finish();
		await resuming;
		await drain();
		const resumed = h.board(run);
		expect(resumed.status).toBe("running");
		expect(resumed.goal).toMatchObject({ status: "active", roundsUsed: 1, noProgressStreak: 0 });
		expect(resumed.goal?.pauseReason).toBeUndefined();
	});

	test("a quiet check with no state change does not wake the coordinator and the fuse pauses the run", async () => {
		const h = await setup({
			input: {
				kind: "team",
				brief: "整理接口文档",
				reportTemplateId: undefined,
				limits: { ...LIMITS, roundLimit: 10 },
			},
		});
		const run = h.first;
		await setGoal(h, run);
		await h.endTurn(run); // opening nudge ends -> round 1
		expect(h.board(run).goal?.roundsUsed).toBe(1);
		const prompts = run.coordinator.prompts.length;
		await h.endTurn(run); // round 1 closes with no state change -> counted, no wake
		expect(h.board(run).goal).toMatchObject({ roundsUsed: 1, noProgressStreak: 1 });
		expect(run.coordinator.held()).toBe(0);
		expect(run.coordinator.prompts).toHaveLength(prompts);

		// New state after a quiet strike starts the next round; an empty one adds a strike.
		await call(toolNamed(h.tools(run), "swarm_object"), { action: "add", label: "第一份材料" });
		h.internals.checkQuietTeam(run.entry, run.entry.lifecycle);
		await drain();
		expect(run.coordinator.prompts.at(-1)).toContain("【Goal 自动续跑】第 2/10 轮");
		expect(h.board(run).goal).toMatchObject({ roundsUsed: 2, noProgressStreak: 1 });
		await h.endTurn(run);
		expect(h.board(run).goal).toMatchObject({ roundsUsed: 2, noProgressStreak: 2 });
		expect(run.coordinator.held()).toBe(0);

		await call(toolNamed(h.tools(run), "swarm_object"), { action: "add", label: "第二份材料" });
		h.internals.checkQuietTeam(run.entry, run.entry.lifecycle);
		await drain();
		expect(run.coordinator.prompts.at(-1)).toContain("【Goal 自动续跑】第 3/10 轮");
		await h.endTurn(run);
		const engine = h.board(run);
		expect([engine.status, engine.pauseNote]).toEqual([
			"paused",
			"Goal 未达成且连续 3 轮没有任何新进展，蜂群已暂停等待操作员",
		]);
		expect(engine.goal).toMatchObject({
			status: "active",
			roundsUsed: 3,
			noProgressStreak: 3,
			pauseReason: "no-progress",
		});
		expect(run.coordinator.held()).toBe(0);
	});

	test("a silent Goal team retries after a backoff and pauses on the third empty round instead of stalling", async () => {
		const h = await setup({
			input: {
				kind: "team",
				brief: "整理接口文档",
				reportTemplateId: undefined,
				limits: { ...LIMITS, roundLimit: 10 },
			},
		});
		const run = h.first;
		await setGoal(h, run);
		await h.endTurn(run); // opening nudge ends -> round 1
		expect(h.board(run).goal).toMatchObject({ roundsUsed: 1, noProgressStreak: 0 });
		expect(run.coordinator.prompts.at(-1)).toContain("【Goal 自动续跑】第 1/10 轮");

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		await h.endTurn(run); // round 1 closes with no board change -> strike 1, delayed retry scheduled
		expect(h.board(run).goal).toMatchObject({ roundsUsed: 1, noProgressStreak: 1 });
		expect(run.coordinator.held()).toBe(0);
		expect(run.coordinator.prompts.at(-1)).toContain("第 1/10 轮");

		// The delayed retry starts round 2 instead of leaving the team silently running.
		await vi.advanceTimersByTimeAsync(TEAM_QUIET_RETRY_BASE_MS);
		await drain();
		expect(run.coordinator.prompts.at(-1)).toContain("【Goal 自动续跑】第 2/10 轮");
		expect(h.board(run).goal).toMatchObject({ roundsUsed: 2, noProgressStreak: 1 });
		expect(run.coordinator.held()).toBe(1);

		// Round 2 is empty again: strike 2, and the next retry waits twice as long.
		await h.endTurn(run);
		expect(h.board(run).goal).toMatchObject({ roundsUsed: 2, noProgressStreak: 2 });
		expect(run.coordinator.held()).toBe(0);
		await vi.advanceTimersByTimeAsync(TEAM_QUIET_RETRY_BASE_MS);
		await drain();
		expect(run.coordinator.held()).toBe(0);
		expect(run.coordinator.prompts.at(-1)).toContain("第 2/10 轮");
		await vi.advanceTimersByTimeAsync(TEAM_QUIET_RETRY_BASE_MS);
		await drain();
		expect(run.coordinator.prompts.at(-1)).toContain("【Goal 自动续跑】第 3/10 轮");
		expect(h.board(run).goal).toMatchObject({ roundsUsed: 3, noProgressStreak: 2 });

		// Round 3 is empty too: the fuse pauses the run and records why.
		await h.endTurn(run);
		const paused = h.board(run);
		expect([paused.status, paused.pauseNote]).toEqual([
			"paused",
			"Goal 未达成且连续 3 轮没有任何新进展，蜂群已暂停等待操作员",
		]);
		expect(paused.goal).toMatchObject({
			status: "active",
			roundsUsed: 3,
			noProgressStreak: 3,
			pauseReason: "no-progress",
		});
		expect(run.coordinator.held()).toBe(0);
	});

	test("a delayed Goal retry can wake a waiting member when the coordinator posts to it", async () => {
		const h = await setup({
			input: {
				kind: "team",
				brief: "整理接口文档",
				reportTemplateId: undefined,
				limits: { ...LIMITS, roundLimit: 10 },
			},
		});
		const run = h.first;
		await addWaiting(h, run, "solver");
		await setGoal(h, run);
		await h.endTurn(run); // opening nudge ends -> round 1
		expect(h.board(run).goal?.roundsUsed).toBe(1);
		expect(h.session(run, "solver").prompts).toHaveLength(1);

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		await h.endTurn(run); // round 1 closes with no board change -> delayed retry scheduled
		expect(h.board(run).goal).toMatchObject({ roundsUsed: 1, noProgressStreak: 1 });
		expect(run.coordinator.held()).toBe(0);
		expect(h.session(run, "solver").prompts).toHaveLength(1);

		await vi.advanceTimersByTimeAsync(TEAM_QUIET_RETRY_BASE_MS);
		await drain();
		expect(run.coordinator.prompts.at(-1)).toContain("【Goal 自动续跑】第 2/10 轮");

		// The retried round posts to the waiting solver; the post wakes its session.
		const posted = await h.post(run, "@solver 请继续排查，并把结论写到黑板。");
		expect(posted.isError).toBe(false);
		expect(h.session(run, "solver").prompts).toHaveLength(2);
		expect(h.session(run, "solver").prompts[1]).toContain("请继续排查");
		await h.endTurn(run);
		expect(h.board(run).goal).toMatchObject({ roundsUsed: 2, noProgressStreak: 0 });
	});

	test("a manual pause keeps the rounds already used when the operator resumes", async () => {
		const h = await setup({
			input: {
				kind: "team",
				brief: "整理接口文档",
				reportTemplateId: undefined,
				limits: { ...LIMITS, roundLimit: 4 },
			},
		});
		const run = h.first;
		await setGoal(h, run);
		await h.endTurn(run);
		expect(h.board(run).goal?.roundsUsed).toBe(1);
		await h.manager.pauseEngine(run.engineId);
		expect(h.board(run).status).toBe("paused");
		expect(h.board(run).goal).toMatchObject({ status: "active", roundsUsed: 1 });
		expect(h.board(run).goal?.pauseReason).toBeUndefined();

		h.attach(run);
		const resuming = h.manager.resumeEngine(run.engineId);
		await vi.waitFor(() => expect(run.coordinator.prompts).toHaveLength(1));
		expect(run.coordinator.prompts[0]).toContain("自动续跑 1/4 轮");
		run.coordinator.finish();
		await resuming;
		await drain();
		expect(h.board(run).goal).toMatchObject({ roundsUsed: 2, noProgressStreak: 0 });
	});
});

describe("building the team", () => {
	test("adding a member posts a public brief and wakes only that member", async () => {
		const h = await setup();
		const run = h.first;
		const promptsBefore = run.coordinator.prompts.length;
		const result = await addMember(h, run, "recon", "executor", "web");
		const recon = h.member(run, "recon");
		expect(result).toEqual({
			text: `已添加执行者 @recon（id=${recon.id}），公开说明已发布到黑板 #1 并已唤醒。`,
			isError: false,
		});

		expect(h.board(run).members.map((item) => [item.name, item.handle, item.groupName, item.role])).toEqual([
			["coordinator", "coordinator", null, "coordinator"],
			["recon", "recon", "web", "executor"],
		]);
		const post = h.posts(run)[0];
		if (!post) throw new Error("Missing post");
		expect([post.kind, post.authorRole, post.authorName, post.seq]).toEqual([
			"brief",
			"coordinator",
			"coordinator",
			1,
		]);
		expect(post.body).toContain("【成员入队 · 执行者】@recon（分组 @web）");
		expect(post.body).toContain("recon 负责自己方向的目标排查。");
		expect(post.mentions.map((item) => item.memberIds)).toEqual([[recon.id]]);
		expect(h.hooks.onPost).toHaveBeenCalledWith(run.engineId, post);

		// The new member was woken in a session of its own; the coordinator was not.
		expect(h.session(run, "recon").prompts).toHaveLength(1);
		expect(h.session(run, "recon").prompts[0]).toContain("工程「内网打点」· 你是 @recon（执行者）。");
		expect(h.session(run, "recon").prompts[0]).toContain("【成员入队 · 执行者】@recon");
		expect(run.coordinator.prompts).toHaveLength(promptsBefore);
		expect(h.deliveries(run, "coordinator")).toEqual([]);
		expect(memberState(h, run, "recon")).toEqual(["working", "working", "-"]);

		expect(h.asks).toHaveLength(1);
		expect(h.asks[0]).toMatchObject({
			engineId: run.engineId,
			memberId: recon.id,
			memberRole: "executor",
			memberSessionId: null,
			reopen: false,
			presetId: null,
			modelEntryId: null,
			gateMode: "auto",
			taskTitle: "@recon",
			project: { id: "p1", name: "测试项目", container: "fake-container", cwd: h.dir },
		});
		expect(h.asks[0]?.appendPrompt).toContain(EXECUTOR_APPEND_PROMPT);
		expect(h.asks[0]?.appendPrompt).not.toContain(VERIFIER_APPEND_PROMPT);
		expect(h.asks[0]?.appendPrompt).toContain("执行者派生由你自己负责");
		expect(h.asks[0]?.memberTools.map((tool) => tool.name)).toContain("swarm_submit_artifact");
		expect(h.asks[0]?.memberTools.map((tool) => tool.name)).toContain("swarm_derive_assignment");
	});

	test("a member uses the model its engineering role points at, and picks up a settings change on the next wake", async () => {
		const h = await setup({
			seed: (dir) => {
				addLibraryEntry(dir, { name: "Main", baseUrl: "http://main/v1", apiKey: "", modelId: "main-model" });
				addLibraryEntry(dir, { name: "Exec", baseUrl: "http://exec/v1", apiKey: "", modelId: "exec-model" });
				const verify = addLibraryEntry(dir, {
					name: "Verify",
					baseUrl: "http://verify/v1",
					apiKey: "",
					modelId: "verify-model",
				});
				setLibraryRole(dir, "verifier", verify.id);
			},
		});
		const run = h.first;
		await addWaiting(h, run, "recon");
		await addWaiting(h, run, "auditor", "verifier");
		// By default the executor follows 主模型; the verifier uses the model chosen for its role.
		expect(h.asks.find((ask) => ask.taskTitle === "@recon")?.modelEntryId).toBe("zg-model-1");
		expect(h.asks.find((ask) => ask.taskTitle === "@auditor")?.modelEntryId).toBe("zg-model-3");
		// The operator changes the executor role in settings; the next wake uses it.
		setLibraryRole(h.dir, "executor", "zg-model-2");
		await h.post(run, "@recon 再跑一轮。");
		expect(h.asks.at(-1)).toMatchObject({ taskTitle: "@recon", modelEntryId: "zg-model-2" });
	});

	test("a finished turn returns the member to waiting and consumes what it was told", async () => {
		const h = await setup();
		const run = h.first;
		await addMember(h, run, "recon");
		await h.settle(run, "recon");

		expect(memberState(h, run, "recon")).toEqual(["waiting", "idle", "-"]);
		expect(h.member(run, "recon")).toMatchObject({
			sessionId: `session-${h.member(run, "recon").id}`,
			usage: { input: 1, output: 1, total: 2, cost: 0 },
		});
		expect(h.deliveries(run, "recon").map((item) => item.status)).toEqual(["acked"]);
		expect(h.session(run, "recon").prompts).toHaveLength(1);
		expect(h.maxConcurrentPerMember).toBe(1);

		expect(h.internals.store.listEvents(h.member(run, "recon").id).map((event) => [event.kind, event.note])).toEqual([
			["status", "成员 @recon 开始本轮执行"],
			["status", "本轮完成，进入等待"],
		]);
		expect(h.hooks.onMemberEvent).toHaveBeenCalledWith(
			h.member(run, "recon").id,
			expect.objectContaining({ kind: "status", note: "本轮完成，进入等待" }),
		);

		// Nothing else arrives, so nothing else runs.
		await drain();
		expect(h.attempts(run, "recon")).toBe(1);
	});

	test("a waiting member is woken by a later mention, in the same conversation", async () => {
		const h = await setup();
		const run = h.first;
		await addWaiting(h, run, "recon");
		const posted = await call(toolNamed(h.tools(run), "swarm_post"), {
			body: "@recon 请先确认 8080 是否开放。",
			evidence_refs: EVIDENCE,
		});
		expect(posted).toEqual({ text: "已发布黑板消息 #2（通知：@recon）。", isError: false });
		await drain();

		expect(h.session(run, "recon").prompts).toHaveLength(2);
		expect(h.session(run, "recon").prompts[1]).toContain("#2 [协调者 @coordinator → @recon] (message)");
		expect(h.session(run, "recon").prompts[1]).toContain("  证据引用：[file] 请求样本: /work/evidence/login.txt");
		expect(h.asks.at(-1)).toMatchObject({ memberSessionId: `session-${h.member(run, "recon").id}`, reopen: true });
		expect(memberState(h, run, "recon")).toEqual(["working", "working", "-"]);
	});

	test("a mention that lands mid-turn is read by the next turn, and a member never runs two turns at once", async () => {
		const h = await setup();
		const run = h.first;
		await addMember(h, run, "recon");
		// The member is working when the coordinator posts again.
		await call(toolNamed(h.tools(run), "swarm_post"), { body: "@recon 补充：也检查 8443。" });
		expect(h.session(run, "recon").prompts).toHaveLength(1);
		expect(h.deliveries(run, "recon").map((item) => item.status)).toEqual(["delivered", "pending"]);

		// One more arrives before the member gets to either; a single turn reads both.
		await call(toolNamed(h.tools(run), "swarm_post"), { body: "@recon 再补充：记录响应头。" });
		await h.settle(run, "recon");

		expect(h.session(run, "recon").prompts).toHaveLength(2);
		expect(h.session(run, "recon").prompts[1]).toContain("黑板上有 2 条发给你的新通知");
		expect(h.session(run, "recon").prompts[1]).toContain("也检查 8443");
		expect(h.session(run, "recon").prompts[1]).toContain("记录响应头");
		expect(memberState(h, run, "recon")).toEqual(["working", "working", "-"]);
		expect(h.maxConcurrentPerMember).toBe(1);

		await h.settle(run, "recon");
		expect(memberState(h, run, "recon")).toEqual(["waiting", "idle", "-"]);
		expect(h.deliveries(run, "recon").map((item) => item.status)).toEqual(["acked", "acked", "acked"]);
	});

	test("@group wakes the group and @all wakes everyone but the author", async () => {
		const h = await setup({ concurrency: 8 });
		const run = h.first;
		await addWaiting(h, run, "recon", "executor", "web");
		await addWaiting(h, run, "web-1", "executor", "web");
		await addWaiting(h, run, "auditor", "verifier");

		const group = await call(toolNamed(h.tools(run), "swarm_post"), { body: "@web 汇报当前进度。" });
		expect(group).toEqual({ text: "已发布黑板消息 #4（通知：@web）。", isError: false });
		await drain();
		expect([
			h.session(run, "recon").prompts.length,
			h.session(run, "web-1").prompts.length,
			h.session(run, "auditor").prompts.length,
		]).toEqual([2, 2, 1]);

		// A member's broadcast reaches the coordinator and the rest of the team, not its author.
		const all = await h.use(run, "web-1", "swarm_post", { body: "@all 十分钟后同步结论。" });
		expect(all).toEqual({ text: "已发布黑板消息 #5（通知：@all）。", isError: false });
		await drain();
		expect(h.session(run, "auditor").prompts.length).toBe(2);
		expect(h.session(run, "auditor").prompts[1]).toContain("@all 十分钟后同步结论。");
		// recon is still on the group post; the broadcast waits for its next turn.
		await h.settle(run, "recon");
		expect(h.session(run, "recon").prompts.length).toBe(3);
		expect(h.session(run, "web-1").prompts.length).toBe(2);
		expect(await h.told(run, "十分钟后同步结论")).toContain("#5 [执行者 @web-1 → @all] (message)");

		// A second broadcast from the same member at once is refused.
		const again = await h.use(run, "web-1", "swarm_post", { body: "@all 再广播一次。" });
		expect(again).toEqual({
			text: "黑板发帖失败：短时间内请勿重复 @all 广播，请改为精准提及相关成员或 @coordinator。",
			isError: true,
		});
		// A precise mention is not a broadcast.
		expect((await h.use(run, "web-1", "swarm_post", { body: "@auditor 只发给你。" })).isError).toBe(false);
	});

	test("a post that mentions nobody wakes nobody", async () => {
		const h = await setup();
		const run = h.first;
		await addWaiting(h, run, "recon");
		const posted = await call(toolNamed(h.tools(run), "swarm_post"), { body: "今日计划：先确认边界，再逐项排查。" });
		expect(posted).toEqual({ text: "已发布黑板消息 #2（通知：无（仅公开记录））。", isError: false });
		await drain();
		expect(h.session(run, "recon").prompts).toHaveLength(1);
		expect(h.attempts(run, "recon")).toBe(1);
	});

	test("a member waits for a free slot and starts when one frees up", async () => {
		const h = await setup({ concurrency: 1 });
		const run = h.first;
		await addMember(h, run, "recon");
		expect(memberState(h, run, "recon")).toEqual(["working", "working", "-"]);
		await addMember(h, run, "web-1");
		expect(memberState(h, run, "web-1")).toEqual(["waiting", "queued_slot", "等待并发槽位"]);
		expect(h.attempts(run, "web-1")).toBe(0);

		await h.settle(run, "recon");
		expect(memberState(h, run, "web-1")).toEqual(["working", "working", "-"]);
		expect(h.session(run, "web-1").prompts).toHaveLength(1);
	});

	test("a verifier is briefed as a verifier and given review tools only", async () => {
		const h = await setup();
		const run = h.first;
		const result = await addMember(h, run, "auditor", "verifier");
		expect(result.text).toContain("已添加验证者 @auditor");
		expect(h.asks[0]).toMatchObject({ memberRole: "verifier" });
		expect(h.asks[0]?.appendPrompt).toContain(VERIFIER_APPEND_PROMPT);
		expect(h.asks[0]?.appendPrompt).not.toContain(EXECUTOR_APPEND_PROMPT);
		expect(h.asks[0]?.appendPrompt).toContain("验证者派生时负责人自动为来源成果作者");
		expect(h.asks[0]?.memberTools.map((tool) => tool.name).sort()).toEqual([
			"swarm_derive_assignment",
			"swarm_post",
			"swarm_read_board",
			"swarm_submit_review",
		]);
		expect(h.session(run, "auditor").prompts[0]).toContain("你是 @auditor（验证者）");
	});

	test("bad team changes are refused with a reason", async () => {
		const h = await setup();
		const run = h.first;
		const tools = h.tools(run);
		await addWaiting(h, run, "recon");
		await addWaiting(h, run, "auditor", "verifier");

		const add = (params: Record<string, unknown>) => call(toolNamed(tools, "swarm_add_member"), params);
		expect(await add({ name: "Recon", role: "executor", brief: "重名" })).toEqual({
			text: "添加成员失败：成员名「Recon」已存在，请换一个不重名的成员标识",
			isError: true,
		});
		expect(await add({ name: "all", role: "executor", brief: "保留名" })).toEqual({
			text: "添加成员失败：成员名称「all」为保留标识，请换一个名称",
			isError: true,
		});

		const give = (params: Record<string, unknown>) =>
			call(toolNamed(tools, "swarm_assign"), { title: "t", objective: "o", ...params });
		expect(await give({ owner: "ghost" })).toEqual({
			text: "分工失败：负责人「ghost」不存在或已移除",
			isError: true,
		});
		expect(await give({ owner: "auditor" })).toEqual({
			text: "分工失败：成员 @auditor 不是执行者，不能作为分工负责人",
			isError: true,
		});
		expect(await give({ owner: "recon", verifier: "recon" })).toEqual({
			text: "分工失败：成员 @recon 不是验证者角色",
			isError: true,
		});

		const remove = (member: string) => call(toolNamed(tools, "swarm_remove_member"), { member, reason: "测试" });
		expect(await remove("coordinator")).toEqual({ text: "移除成员失败：不能移除协调者自身", isError: true });
		expect(await remove("ghost")).toEqual({ text: "移除成员失败：成员「ghost」不存在", isError: true });
		expect(h.board(run).members).toHaveLength(3);
	});

	test("a member with a workspace gets an engine-namespaced directory and runs its session there", async () => {
		const h = await setup();
		const run = h.first;
		const engineSeg = engineWorkspaceSegment(run.engineId);
		const result = await call(toolNamed(h.tools(run), "swarm_add_member"), {
			name: "recon",
			role: "executor",
			workspace: " recon ws ",
			brief: "改源码并提交补丁。",
		});
		await drain();
		expect(result.isError).toBe(false);
		const recon = h.member(run, "recon");
		expect(recon.workspace).toBe("recon-ws");
		expect(existsSync(join(h.dir, "engines", engineSeg, "members", "recon-ws"))).toBe(true);
		expect(h.posts(run)[0]?.body).toContain(`隔离目录：/work/engines/${engineSeg}/members/recon-ws`);
		expect(h.asks[0]).toMatchObject({ taskTitle: "@recon", workspace: "recon-ws" });
		expect(h.asks[0]?.appendPrompt).toContain(`隔离工作目录：/work/engines/${engineSeg}/members/recon-ws`);
		expect(h.session(run, "recon").prompts[0]).toContain(
			`你的隔离工作目录：/work/engines/${engineSeg}/members/recon-ws`,
		);
	});

	test("workspace paths follow the project's executor kind and container root", async () => {
		const local = await setup({ project: { executorId: "local", container: "" } });
		const localSeg = engineWorkspaceSegment(local.first.engineId);
		await call(toolNamed(local.tools(local.first), "swarm_add_member"), {
			name: "recon",
			role: "executor",
			workspace: "ws-1",
			brief: "本机改代码。",
		});
		await drain();
		const localPath = join(local.dir, "engines", localSeg, "members", "ws-1");
		expect(existsSync(localPath)).toBe(true);
		expect(local.posts(local.first)[0]?.body).toContain(`隔离目录：${localPath}`);
		expect(local.asks[0]?.appendPrompt).toContain(`隔离工作目录：${localPath}`);

		const shared = await setup({ project: { workDirName: "abc123" } });
		const sharedSeg = engineWorkspaceSegment(shared.first.engineId);
		await call(toolNamed(shared.tools(shared.first), "swarm_add_member"), {
			name: "recon",
			role: "executor",
			workspace: "ws-1",
			brief: "共享容器改代码。",
		});
		await drain();
		expect(existsSync(join(shared.dir, "engines", sharedSeg, "members", "ws-1"))).toBe(true);
		expect(shared.posts(shared.first)[0]?.body).toContain(`隔离目录：/work/abc123/engines/${sharedSeg}/members/ws-1`);
		expect(shared.asks[0]?.appendPrompt).toContain(`隔离工作目录：/work/abc123/engines/${sharedSeg}/members/ws-1`);
	});

	test("spawning a group creates members, workspaces and assignments before waking anyone", async () => {
		const h = await setup();
		const run = h.first;
		const engineSeg = engineWorkspaceSegment(run.engineId);
		const spawned = await call(toolNamed(h.tools(run), "swarm_spawn_group"), {
			group: "solvers",
			workspace: true,
			brief: "解析仓库并提交修复补丁。",
			members: [{ name: "s1" }, { name: "s2", group: "web" }, { name: "s3", role: "verifier" }],
			tasks: [
				{ title: "任务一", objective: "修复登录校验", requires_review: false },
				{ title: "任务二", objective: "修复越权读取", requires_review: false, parallel_intents: true },
			],
		});
		await drain();
		expect(spawned.isError).toBe(false);
		const board = h.board(run);
		expect(board.members.map((item) => [item.name, item.groupName, item.role, item.workspace])).toEqual([
			["coordinator", null, "coordinator", null],
			["s1", "solvers", "executor", "s1"],
			["s2", "web", "executor", "s2"],
			["s3", "solvers", "verifier", null],
		]);
		expect(existsSync(join(h.dir, "engines", engineSeg, "members", "s1"))).toBe(true);
		expect(existsSync(join(h.dir, "engines", engineSeg, "members", "s2"))).toBe(true);
		expect(existsSync(join(h.dir, "engines", engineSeg, "members", "s3"))).toBe(false);
		expect(
			board.assignments.map((item) => [item.ownerName, item.title, item.requiresReview, item.parallelIntents]),
		).toEqual([
			["s1", "任务一", false, false],
			["s2", "任务二", false, true],
		]);

		const posts = h.posts(run);
		expect(posts.map((post) => post.kind)).toEqual(["brief", "assignment", "assignment"]);
		expect(posts[0]?.body).toContain("【成组入队 · 3 名成员】");
		expect(posts[0]?.body).toContain(
			`- @s1（执行者，分组 @solvers，隔离目录：/work/engines/${engineSeg}/members/s1）`,
		);
		expect(posts[0]?.body).toContain(`- @s2（执行者，分组 @web，隔离目录：/work/engines/${engineSeg}/members/s2）`);
		expect(posts[0]?.body).toContain("- @s3（验证者，分组 @solvers）");
		expect(posts[0]?.body).toContain("解析仓库并提交修复补丁。");
		expect(posts[0]?.mentions.flatMap((item) => item.memberIds)).toEqual([
			h.member(run, "s1").id,
			h.member(run, "s2").id,
			h.member(run, "s3").id,
		]);
		expect(posts[1]?.body).toContain(`【公开分工 ${board.assignments[0]?.id}】「任务一」`);
		expect(posts[2]?.body).toContain("多意图并发：已开启");

		// Each assignment is already on the board when the member wakes, so its first
		// wake carries both the shared brief and its own assignment.
		expect(h.asks.map((ask) => ask.taskTitle).sort()).toEqual(["@s1", "@s2"]);
		expect(h.asks.find((ask) => ask.taskTitle === "@s1")).toMatchObject({ workspace: "s1" });
		expect(h.asks.find((ask) => ask.taskTitle === "@s1")?.appendPrompt).toContain(
			`隔离工作目录：/work/engines/${engineSeg}/members/s1`,
		);
		expect(h.session(run, "s1").prompts).toHaveLength(1);
		expect(h.session(run, "s1").prompts[0]).toContain("【成组入队 · 3 名成员】");
		expect(h.session(run, "s1").prompts[0]).toContain("【公开分工");
		expect(h.session(run, "s1").prompts[0]).toContain("任务一");
		expect(h.session(run, "s1").prompts[0]).not.toContain("任务二");
		expect(memberState(h, run, "s3")).toEqual(["waiting", "queued_slot", "等待并发槽位"]);
		expect(h.attempts(run, "s3")).toBe(0);

		const task1 = board.assignments[0];
		const task2 = board.assignments[1];
		expect(spawned.text).toContain("已创建 3 名成员并发布 2 项分工（公开说明黑板 #1）：");
		expect(spawned.text).toContain(
			`- 执行者 @s1（分组 @solvers；隔离目录 /work/engines/${engineSeg}/members/s1） → 分工 ${task1?.id}「任务一」`,
		);
		expect(spawned.text).toContain(
			`- 执行者 @s2（分组 @web；隔离目录 /work/engines/${engineSeg}/members/s2） → 分工 ${task2?.id}「任务二」`,
		);
		expect(spawned.text).toContain("- 验证者 @s3（分组 @solvers）");
		expect(spawned.text).toContain("公开说明已发送给全体新成员，分工已就绪；已统一调度唤醒");
	});

	test("a spawn group that fails validation creates no members, posts or directories", async () => {
		const h = await setup();
		const run = h.first;
		const spawn = (params: Record<string, unknown>) => call(toolNamed(h.tools(run), "swarm_spawn_group"), params);
		const duplicate = await spawn({
			members: [{ name: "dup" }, { name: "dup" }],
			brief: "重复成员。",
		});
		expect(duplicate).toEqual({
			text: "成组建队失败：成员名「dup」已存在或在本批次重复，请换一个不重名的成员标识",
			isError: true,
		});
		expect(h.board(run).members.map((item) => item.name)).toEqual(["coordinator"]);
		expect(h.posts(run)).toEqual([]);
		expect(h.board(run).assignments).toEqual([]);
		expect(existsSync(join(h.dir, "members"))).toBe(false);

		await addWaiting(h, run, "auditor", "verifier");
		const postsBefore = h.posts(run).length;
		const badVerifier = await spawn({
			members: [{ name: "s1", workspace: "s1" }],
			tasks: [{ title: "t", objective: "o", owner: "s1", verifier: "s1" }],
		});
		expect(badVerifier).toEqual({
			text: "成组建队失败：第 1 项任务验证者 @s1 不是验证者角色",
			isError: true,
		});
		expect(h.board(run).members.map((item) => item.name)).toEqual(["coordinator", "auditor"]);
		expect(h.posts(run)).toHaveLength(postsBefore);
		expect(h.board(run).assignments).toEqual([]);
		expect(existsSync(join(h.dir, "members"))).toBe(false);
	});
});

describe("review loop", () => {
	test("an artifact wakes its verifier, a rework verdict wakes its author in the same conversation, and approval is a new decision", async () => {
		const h = await setup();
		const run = h.first;
		await addWaiting(h, run, "recon");
		await addWaiting(h, run, "auditor", "verifier");
		const assigned = await assign(h, run, "recon", { verifier: "auditor", title: "登录面排查" });
		const assignment = assignmentOwnedBy(h, run, "recon");
		expect(assigned).toEqual({
			text: `已发布分工 ${assignment.id}「登录面排查」给 @recon（黑板 #3）。直接结束本轮等待成员回报即可。`,
			isError: false,
		});
		// The owner starts working; the named verifier has nothing to look at yet.
		expect([assignment.status, h.attempts(run, "auditor")]).toEqual(["in_progress", 1]);

		const first = await h.use(run, "recon", "swarm_submit_artifact", {
			assignment_id: assignment.id,
			summary: "登录接口越权",
			conclusion: "已复现并记录请求",
			evidence_refs: EVIDENCE,
		});
		const v1 = h.board(run).artifacts[0];
		if (!v1) throw new Error("Missing artifact");
		expect(first).toEqual({
			text: `已提交候选成果 ${v1.id}（v1），并发布到黑板 #4。请结束本轮等待复核反馈或新通知。`,
			isError: false,
		});
		// The verifier is woken at once, so the assignment is being reviewed.
		expect(assignmentOwnedBy(h, run, "recon").status).toBe("in_review");

		// The verifier is woken with the artifact named, in its own conversation.
		expect(h.session(run, "auditor").prompts).toHaveLength(2);
		expect(h.session(run, "auditor").prompts[1]).toContain(
			`@auditor 请独立核查原始证据并提交复核结论（artifact_id=${v1.id}）。`,
		);
		await h.settle(run, "recon");
		await h.settle(run, "auditor");

		const rework = await h.use(run, "auditor", "swarm_submit_review", {
			artifact_id: v1.id,
			verdict: "rework_required",
			summary: "缺少修复版本对照",
			issues: ["补充修复版本的响应"],
			checked_evidence: EVIDENCE,
		});
		expect(rework.isError).toBe(false);
		expect([h.board(run).artifacts[0]?.status, assignmentOwnedBy(h, run, "recon").status]).toEqual([
			"rework_required",
			"rework_required",
		]);
		// The author is woken in the conversation it submitted from.
		expect(h.session(run, "recon").prompts).toHaveLength(3);
		expect(h.session(run, "recon").prompts[2]).toContain("@recon 请在原会话修正并提交新版本成果。");
		expect(h.session(run, "recon").prompts[2]).toContain("需补充/返工项：\n- 补充修复版本的响应");
		expect(h.asks.at(-1)).toMatchObject({
			memberId: h.member(run, "recon").id,
			memberSessionId: `session-${h.member(run, "recon").id}`,
			reopen: true,
		});
		expect(await h.told(run, "【独立复核 · 需返工】")).toContain("@recon 请在原会话修正并提交新版本成果。");

		// The second version supersedes the first and is open again.
		const second = await h.use(run, "recon", "swarm_submit_artifact", {
			assignment_id: assignment.id,
			summary: "补齐修复版本对照",
			conclusion: "对照一致",
			evidence_refs: EVIDENCE,
		});
		const v2 = h.board(run).artifacts[1];
		if (!v2) throw new Error("Missing artifact");
		expect(second.text).toContain(`已提交候选成果 ${v2.id}（v2）`);
		expect(h.board(run).artifacts.map((item) => [item.version, item.status])).toEqual([
			[1, "superseded"],
			[2, "submitted"],
		]);
		expect(assignmentOwnedBy(h, run, "recon").status).toBe("in_review");
		expect(h.session(run, "auditor").prompts).toHaveLength(3);

		// The superseded version can no longer be reviewed.
		const stale = await h.use(run, "auditor", "swarm_submit_review", {
			artifact_id: v1.id,
			verdict: "approved",
			summary: "s",
			checked_evidence: [],
		});
		expect(stale.isError).toBe(true);
		expect(h.internals.store.listReviews(run.engineId)).toHaveLength(1);

		const approved = await h.use(run, "auditor", "swarm_submit_review", {
			artifact_id: v2.id,
			verdict: "approved",
			summary: "独立复测一致",
			checked_evidence: EVIDENCE,
		});
		expect(approved.text).toContain("（结论：approved，版本：v2）");
		expect([h.board(run).artifacts[1]?.status, assignmentOwnedBy(h, run, "recon").status]).toEqual([
			"approved",
			"approved",
		]);
		// Approval is for the coordinator; the author is not woken again.
		expect(await h.told(run, "【独立复核 · 通过】")).toContain("@coordinator 请汇总推进或收尾。");
		expect(h.session(run, "recon").prompts).toHaveLength(3);
		await h.settle(run, "auditor");
		expect(
			h.internals.store.listReviews(run.engineId).map((review) => [review.artifactVersion, review.verdict]),
		).toEqual([
			[1, "rework_required"],
			[2, "approved"],
		]);
	});

	test("a submission on a review-free assignment settles it and tells only the coordinator", async () => {
		const h = await setup();
		const run = h.first;
		await addWaiting(h, run, "recon");
		const assigned = await assign(h, run, "recon", { requiresReview: false });
		expect(assigned.isError).toBe(false);
		const submitted = await h.use(run, "recon", "swarm_submit_artifact", {
			assignment_id: assignmentOwnedBy(h, run, "recon").id,
			summary: "未发现入口",
			conclusion: "条件不足",
			evidence_refs: [],
		});
		expect(submitted.isError).toBe(false);
		expect(assignmentOwnedBy(h, run, "recon").status).toBe("submitted");
		expect(await h.told(run, "该分工免独立复核，成果已提交。")).toContain(
			"@coordinator 该分工免独立复核，成果已提交。",
		);
	});

	test("a member submits only for its own assignment, and a held resource is refused to the next member", async () => {
		const h = await setup();
		const run = h.first;
		await addWaiting(h, run, "recon");
		await addWaiting(h, run, "web-1");
		const assigned = await assign(h, run, "recon", { resources: ["account:admin"] });
		expect(assigned.isError).toBe(false);
		const assignment = assignmentOwnedBy(h, run, "recon");

		const foreign = await h.use(run, "web-1", "swarm_submit_artifact", {
			assignment_id: assignment.id,
			summary: "s",
			conclusion: "c",
			evidence_refs: [],
		});
		expect(foreign.text).toBe("提交成果失败：只有分工负责人 @recon 可以提交成果");
		expect(h.board(run).artifacts).toEqual([]);
		// The assignment already holds the resource for its owner.
		const taken = await h.use(run, "web-1", "swarm_acquire_lock", { resource_key: "account:admin" });
		expect(taken.text).toBe("获取资源锁失败：资源「account:admin」当前被 @recon 独占，请协调后再使用。");
		expect((await h.use(run, "recon", "swarm_acquire_lock", { resource_key: "device:pixel" })).isError).toBe(false);
		expect((await h.use(run, "web-1", "swarm_release_lock", { resource_key: "device:pixel" })).text).toBe(
			"释放资源锁失败：你当前未持有资源锁「device:pixel」",
		);
		// A second assignment cannot claim what the first holds.
		const clash = await assign(h, run, "web-1", { title: "撞锁", resources: ["account:admin"] });
		expect(clash).toEqual({
			text: "分工失败：独占资源「account:admin」已被 @recon 占用，请调整分工或等其释放",
			isError: true,
		});
		expect(h.board(run).assignments).toHaveLength(1);
		expect((await h.use(run, "recon", "swarm_release_lock", { resource_key: "account:admin" })).isError).toBe(false);
	});

	test("an assignment can be reassigned, re-scoped and cancelled in public", async () => {
		const h = await setup();
		const run = h.first;
		const tools = h.tools(run);
		await addWaiting(h, run, "recon");
		await addWaiting(h, run, "web-1");
		await assign(h, run, "recon", { title: "旧分工" });
		await h.settle(run, "recon");
		const id = assignmentOwnedBy(h, run, "recon").id;
		expect(assignmentOwnedBy(h, run, "recon").status).toBe("in_progress");

		const reassigned = await call(toolNamed(tools, "swarm_update_assignment"), {
			assignment_id: id,
			owner: "web-1",
			criteria: ["新标准"],
		});
		await drain();
		// The new owner has not started the work the previous one had in hand.
		expect(reassigned.text).toBe(`已更新分工 ${id}（状态：assigned）。`);
		expect(assignmentOwnedBy(h, run, "web-1")).toMatchObject({ id, ownerName: "web-1", criteria: ["新标准"] });
		// The new owner is told and starts at once; the old one is not woken again.
		expect(h.session(run, "web-1").prompts.at(-1)).toContain("【分工调整】");
		expect(assignmentOwnedBy(h, run, "web-1").status).toBe("in_progress");
		expect(h.session(run, "recon").prompts).toHaveLength(2);

		const cancelled = await call(toolNamed(tools, "swarm_update_assignment"), {
			assignment_id: id,
			cancel_reason: "目标已下线",
		});
		expect(cancelled).toEqual({ text: `已更新分工 ${id}（状态：cancelled）。`, isError: false });
		expect(h.posts(run).at(-1)?.body).toBe(`【分工取消】${id}「旧分工」已取消：目标已下线`);

		const unknown = await call(toolNamed(tools, "swarm_update_assignment"), { assignment_id: "nope" });
		expect(unknown.text).toBe("更新分工失败：分工 nope 不存在");
		const notVerifier = await call(toolNamed(tools, "swarm_update_assignment"), {
			assignment_id: id,
			verifier: "recon",
		});
		expect(notVerifier.text).toBe("更新分工失败：验证者「recon」无效或不是活跃验证者");
		const removed = await call(toolNamed(tools, "swarm_remove_member"), { member: "web-1", reason: "换人" });
		expect(removed.isError).toBe(false);
		const removedOwner = await call(toolNamed(tools, "swarm_update_assignment"), {
			assignment_id: id,
			owner: "web-1",
		});
		expect(removedOwner.text).toBe("更新分工失败：新负责人「web-1」无效或不是活跃执行者");
	});
});

describe("the finish gate", () => {
	test("the run cannot be finished while Goal is open, members are working, or assignments are open", async () => {
		const h = await setup({ concurrency: 1 });
		const run = h.first;
		await setGoal(h, run);
		await completeGoal(h, run);
		await addWaiting(h, run, "recon");
		await addWaiting(h, run, "web-1");
		await assign(h, run, "recon", { title: "登录面排查" });
		await assign(h, run, "web-1", { title: "边界确认" });
		const finish = toolNamed(h.tools(run), "swarm_finish");
		const a1 = assignmentOwnedBy(h, run, "recon").id;
		const a2 = assignmentOwnedBy(h, run, "web-1").id;

		// recon is working; web-1 holds a notification and is waiting for the only slot.
		expect((await call(finish, { report: "# 报告" })).text).toBe(
			"不能结束工程：还有 1 名成员正在执行（@recon），请等他们完成或先移除",
		);
		await h.settle(run, "recon");
		expect(memberState(h, run, "web-1")).toEqual(["working", "working", "-"]);
		expect((await call(finish, { report: "# 报告" })).text).toBe(
			"不能结束工程：还有 1 名成员正在执行（@web-1），请等他们完成或先移除",
		);

		// Nobody is working, but both assignments are open.
		await h.settle(run, "web-1");
		const unsettled = await call(finish, { report: "# 报告" });
		expect(unsettled.text).toBe(
			`不能结束工程：还有 2 项必需分工未结案（${a1}[in_progress]、${a2}[in_progress]）：请等待提交/独立复核通过，或用 swarm_update_assignment 明确取消`,
		);

		// Cancel both, then finish.
		const update = toolNamed(h.tools(run), "swarm_update_assignment");
		for (const id of [a1, a2]) await call(update, { assignment_id: id, cancel_reason: "范围已缩小" });
		const done = await call(finish, { report: "  # 总报告\n\n结论。  ", fields: { cve: "无" } });
		expect(done).toEqual({ text: "工程已结束，总报告已归档。", isError: false });
		const engine = h.board(run);
		expect([engine.status, engine.report, engine.pauseNote, engine.reproduction]).toEqual([
			"completed",
			"# 总报告\n\n结论。",
			null,
			null,
		]);
		expect(engine.endedAt).not.toBeNull();
		expect(engine.reportVersions.map((item) => item.version)).toEqual([1]);
		expect(engine.reportTemplate?.id).toBe("builtin-pentest");
		expect(h.hooks.archiveReport.mock.calls).toHaveLength(1);
		const [archivedEngine, archivedReport, , archivedFields, archivedVersion] = h.hooks.archiveReport.mock
			.calls[0] as unknown[];
		expect([archivedEngine, archivedReport, archivedFields, archivedVersion]).toEqual([
			expect.objectContaining({ id: run.engineId, status: "running" }),
			"# 总报告\n\n结论。",
			{ cve: "无" },
			1,
		]);
		expect(h.manager.reportSnapshot(run.engineId, 1)).toEqual({
			filename: "内网打点-总报告-v1.md",
			markdown: "# 总报告\n\n结论。",
		});
		// Finishing again is refused: the run is no longer running.
		expect((await call(finish, { report: "再来" })).text).toBe(
			"不能结束工程：工程未在运行中，不能结束；请先继续工程",
		);
	});

	test("a team with a report template archives its final report in the report center", async () => {
		const h = await setup({ noRun: true });
		const run = await h.startRun({
			kind: "team",
			brief: "整理接口文档",
			reportTemplateId: "builtin-pentest",
		});
		expect((await setGoal(h, run)).isError).toBe(false);
		expect((await completeGoal(h, run)).isError).toBe(false);
		const archived = await call(toolNamed(h.tools(run), "swarm_finish"), { report: "# 总报告\n\n结论。" });
		expect(archived).toEqual({ text: "工程已结束，总报告已归档。", isError: false });
		expect(h.hooks.archiveReport).toHaveBeenCalledTimes(1);
		expect(h.board(run).reportTemplate?.id).toBe("builtin-pentest");
		expect(h.manager.reportSnapshot(run.engineId, 1)?.filename).toBe("内网打点-总报告-v1.md");
	});

	test("a failed archive leaves the run running so the report can be fixed and resubmitted", async () => {
		const h = await setup();
		const run = h.first;
		await setGoal(h, run);
		await completeGoal(h, run);
		h.hooks.archiveReport.mockRejectedValueOnce(new Error("磁盘已满"));
		const failed = await call(toolNamed(h.tools(run), "swarm_finish"), { report: "# 报告" });
		expect(failed).toEqual({ text: "不能结束工程：报告归档失败，请修正后重试：磁盘已满", isError: true });
		expect(h.board(run).status).toBe("running");
		expect((await call(toolNamed(h.tools(run), "swarm_finish"), { report: "# 报告" })).isError).toBe(false);
		expect(h.board(run).reportVersions.map((item) => item.version)).toEqual([1]);
	});

	test("a 1-day reproduction run needs a reproduction conclusion backed by an approved reproduction", async () => {
		const h = await setup({ input: { doctrines: ["oss-1day-repro"] } });
		const run = h.first;
		await setGoal(h, run);
		await completeGoal(h, run);
		const finish = toolNamed(h.tools(run), "swarm_finish");
		const reproduction = {
			outcome: "confirmed",
			summary: "崩溃已复现",
			pocPath: "/work/poc.c",
			vulnerableEvidence: "/work/vuln.txt",
			fixedEvidence: "/work/fixed.txt",
		};
		const needReproduction =
			"不能结束工程：请提交有效的 reproduction 结论及依据；confirmed 必须包含 pocPath、vulnerableEvidence 和 fixedEvidence。";

		expect((await call(finish, { report: "# 报告" })).text).toBe(needReproduction);
		expect(
			(await call(finish, { report: "# 报告", reproduction: { outcome: "confirmed", summary: "缺证据" } })).text,
		).toBe(needReproduction);
		expect((await call(finish, { report: "# 报告", reproduction })).text).toBe(
			"不能结束工程：尚无独立验证者复核通过的复现成果，请先完成独立复核，或使用 inconclusive / failed 如实记录阻塞。",
		);
		const honest = await call(finish, {
			report: "# 报告",
			reproduction: { outcome: "inconclusive", summary: "缺少可编译的修复版本" },
		});
		expect(honest.isError).toBe(false);
		expect(h.board(run).reproduction).toEqual({ outcome: "inconclusive", summary: "缺少可编译的修复版本" });
	});

	test("coordinator tools do nothing while the run is paused, and the coordinator can pause from inside its own turn", async () => {
		const h = await setup();
		const run = h.first;
		await addWaiting(h, run, "recon");
		await h.manager.pauseEngine(run.engineId);
		// The paused run holds no coordinator session; tools bound to the run as it is now refuse.
		const tools = h.tools(run);
		const paused = "工程未在运行中，不能执行该操作";
		expect((await call(toolNamed(tools, "swarm_post"), { body: "x" })).text).toBe(`黑板发帖失败：${paused}`);
		expect((await call(toolNamed(tools, "swarm_finish"), { report: "# 报告" })).text).toBe(
			"不能结束工程：工程未在运行中，不能结束；请先继续工程",
		);
		expect((await h.use(run, "recon", "swarm_post", { body: "x" })).text).toBe(
			"黑板发帖失败：工程未在运行中，不能发布黑板消息",
		);

		h.attach(run);
		const resuming = h.manager.resumeEngine(run.engineId);
		await vi.waitFor(() => expect(run.coordinator.prompts).toHaveLength(1));
		run.coordinator.finish();
		await resuming;
		await drain();
		expect(h.board(run).status).toBe("running");

		// A real session cannot finish aborting while the tool that asked for it is still
		// running, so the pause must not wait for that abort.
		run.coordinator.abortHeldByTool = true;
		const pausing = call(toolNamed(h.tools(run), "swarm_pause"), { reason: "等待授权" });
		const settled = await Promise.race([
			pausing.then(() => "returned"),
			new Promise((resolve) => setTimeout(() => resolve("hung"), 500)),
		]);
		expect(settled).toBe("returned");
		expect(await pausing).toEqual({
			text: "工程已暂停：等待授权\n本轮回复到此结束，不要再调用工具；操作员处理后会在工程层继续运行。",
			isError: false,
		});
		expect([h.board(run).status, h.board(run).pauseNote]).toEqual(["paused", "协调者暂停：等待授权"]);
		expect(memberState(h, run, "coordinator")).toEqual(["waiting", "paused", "协调者暂停：等待授权"]);
		// The manager has already let go of the session; it is released once the abort can finish.
		expect(run.entry.coordinator).toBeUndefined();
		run.coordinator.toolReturned();
		await drain();
		// A pause asked for twice is refused the second time.
		expect((await call(toolNamed(h.tools(run), "swarm_pause"), { reason: "再暂停" })).text).toBe(
			"暂停失败：工程未在运行中",
		);
	});
});

describe("running without independent verifiers", () => {
	test("an engagement with verifiers disabled rejects verifier members and forces review-waived assignments", async () => {
		const h = await setup({ concurrency: 4, input: { verifiersEnabled: false } });
		const run = h.first;
		expect(h.board(run).verifiersEnabled).toBe(false);
		expect(run.coordinator.prompts[0]).toContain("本工程已关闭独立验证者");
		expect(run.coordinator.prompts[0]).not.toContain("执行者与独立验证者团队");
		const brief = buildCoordinatorBrief(h.board(run), resolveDoctrines(h.dir, ["attack-defense-web"]), [], "initial");
		expect(brief).toContain("组建具名执行者团队（本工程已关闭独立验证者）");
		expect(brief).toContain("不能添加 role='verifier' 的成员");
		expect(brief).toContain("分工自动免复核");
		expect(brief).toContain("指挥思路中涉及独立验证者或独立复核的要求不适用");
		expect(brief).toContain("无独立复核记录");
		expect(brief).not.toContain("通常每 2-4 名执行者配 1 名独立验证者");
		expect(brief).not.toContain("全部必需分工完成且经独立验证后");

		expect(await addMember(h, run, "auditor", "verifier")).toEqual({
			text: "添加成员失败：本工程已关闭独立验证者，不能添加验证者",
			isError: true,
		});
		expect(
			await call(toolNamed(h.tools(run), "swarm_spawn_group"), {
				brief: "不要验证者",
				members: [{ name: "auditor", role: "verifier" }],
			}),
		).toEqual({ text: "成组建队失败：本工程已关闭独立验证者，不能添加验证者 @auditor", isError: true });
		expect(h.board(run).members.map((item) => item.name)).toEqual(["coordinator"]);

		await addWaiting(h, run, "recon");
		const appendPrompt = h.asks[0]?.appendPrompt ?? "";
		expect(appendPrompt).toContain("本工程已关闭独立验证者");
		expect(appendPrompt).toContain("收到协调者的返工要求时");
		expect(appendPrompt).toContain("必须提供 source_artifact_id");
		expect(appendPrompt).not.toContain("独立验证者复核");
		expect(appendPrompt).not.toContain("验证者派生");

		const assigned = await assign(h, run, "recon", { title: "入口核查", verifier: "auditor", requiresReview: true });
		expect(assigned.isError).toBe(false);
		const a1 = assignmentOwnedBy(h, run, "recon");
		expect(a1).toMatchObject({ verifierMemberId: null, verifierName: null, requiresReview: false });
		await h.settle(run, "recon");

		const spawned = await call(toolNamed(h.tools(run), "swarm_spawn_group"), {
			brief: "并行核查",
			members: [{ name: "web-1" }, { name: "web-2" }],
			verifier: "auditor",
			requires_review: true,
			tasks: [{ title: "边界", objective: "检查边界", verifier: "auditor", requires_review: true }],
		});
		expect(spawned.isError).toBe(false);
		const spawnedTasks = h.board(run).assignments.filter((item) => item.ownerName === "web-1");
		expect(spawnedTasks).toHaveLength(1);
		expect(spawnedTasks[0]).toMatchObject({ verifierMemberId: null, verifierName: null, requiresReview: false });
		await h.settle(run, "web-1");
		await h.settle(run, "web-2");

		const updated = await call(toolNamed(h.tools(run), "swarm_update_assignment"), {
			assignment_id: a1.id,
			verifier: "auditor",
			requires_review: true,
		});
		expect(updated.isError).toBe(false);
		expect(h.board(run).assignments.find((item) => item.id === a1.id)).toMatchObject({
			verifierMemberId: null,
			verifierName: null,
			requiresReview: false,
		});

		expect((await setGoal(h, run)).isError).toBe(false);
		expect((await completeGoal(h, run)).isError).toBe(false);
		const submitted = await h.use(run, "recon", "swarm_submit_artifact", {
			assignment_id: a1.id,
			summary: "入口确认",
			conclusion: "已确认",
			evidence_refs: EVIDENCE,
		});
		expect(submitted.isError).toBe(false);
		expect(submitted.text).toContain("等待协调者确认");
		expect(h.posts(run).find((post) => post.kind === "artifact")?.body).toContain(
			"@coordinator 本工程已关闭独立验证者，成果已提交，请确认。",
		);
		const artifact = h.board(run).artifacts[0];
		if (!artifact) throw new Error("Missing artifact");
		expect(h.board(run).assignments.find((item) => item.id === a1.id)?.status).toBe("submitted");

		const derived = await h.use(run, "recon", "swarm_derive_assignment", {
			source_artifact_id: artifact.id,
			title: "延伸核查",
			objective: "继续核查",
		});
		expect(derived.isError).toBe(false);
		const child = h.board(run).assignments.find((item) => item.title === "延伸核查");
		if (!child) throw new Error("Missing derived assignment");
		expect(child).toMatchObject({ verifierMemberId: null, verifierName: null, requiresReview: false });
		expect(
			(
				await h.use(run, "recon", "swarm_submit_artifact", {
					assignment_id: child.id,
					summary: "延伸完成",
					conclusion: "完成",
					evidence_refs: EVIDENCE,
				})
			).isError,
		).toBe(false);
		await h.settle(run, "recon");
		await call(toolNamed(h.tools(run), "swarm_update_assignment"), {
			assignment_id: spawnedTasks[0]!.id,
			cancel_reason: "无需继续",
		});
		const finished = await call(toolNamed(h.tools(run), "swarm_finish"), { report: "# 总报告\n\n已确认。" });
		expect(finished).toEqual({ text: "工程已结束，总报告已归档。", isError: false });
		expect(h.board(run).reviews).toEqual([]);
	});

	test("a team defaults to verifiers disabled and runs and finishes without review", async () => {
		const h = await setup({
			input: { kind: "team", brief: "整理接口文档", reportTemplateId: undefined },
		});
		const run = h.first;
		expect(h.board(run).verifiersEnabled).toBe(false);
		expect(run.coordinator.prompts[0]).toContain("本蜂群已关闭独立验证者");
		expect(run.coordinator.prompts[0]).not.toContain("执行者与独立验证者团队");
		const brief = buildCoordinatorBrief(h.board(run), [], [], "initial");
		expect(brief).toContain("组建具名执行者团队（本蜂群已关闭独立验证者）");
		expect(brief).toContain("不能添加 role='verifier' 的成员");
		expect(brief).not.toContain("通常每 2-4 名执行者配 1 名独立验证者");
		expect(await addMember(h, run, "auditor", "verifier")).toEqual({
			text: "添加成员失败：本工程已关闭独立验证者，不能添加验证者",
			isError: true,
		});

		await addWaiting(h, run, "recon");
		expect(h.asks[0]?.appendPrompt).toContain("本蜂群已关闭独立验证者");
		expect((await assign(h, run, "recon", { requiresReview: true })).isError).toBe(false);
		const a1 = assignmentOwnedBy(h, run, "recon");
		expect(a1).toMatchObject({ verifierMemberId: null, verifierName: null, requiresReview: false });
		expect((await setGoal(h, run)).isError).toBe(false);
		expect((await completeGoal(h, run)).isError).toBe(false);
		expect(
			(
				await h.use(run, "recon", "swarm_submit_artifact", {
					assignment_id: a1.id,
					summary: "文档清单",
					conclusion: "已整理",
					evidence_refs: EVIDENCE,
				})
			).isError,
		).toBe(false);
		await h.settle(run, "recon");
		const finished = await call(toolNamed(h.tools(run), "swarm_finish"), { report: "# 最终结论\n\n已整理。" });
		expect(finished).toEqual({ text: "已结束，最终结论已保存。", isError: false });
		expect(h.board(run).reviews).toEqual([]);
	});

	test("verifiers disabled waives the 1-day reproduction independent-approval gate", async () => {
		const h = await setup({ input: { doctrines: ["oss-1day-repro"], verifiersEnabled: false } });
		const run = h.first;
		await setGoal(h, run);
		await completeGoal(h, run);
		const reproduction = {
			outcome: "confirmed" as const,
			summary: "崩溃已复现",
			pocPath: "/work/poc.c",
			vulnerableEvidence: "/work/vuln.txt",
			fixedEvidence: "/work/fixed.txt",
		};
		const finished = await call(toolNamed(h.tools(run), "swarm_finish"), {
			report: "# 报告",
			reproduction,
		});
		expect(finished).toEqual({ text: "工程已结束，总报告已归档。", isError: false });
		expect(h.board(run).reproduction).toMatchObject({ outcome: "confirmed" });
	});
});

describe("pause and resume", () => {
	test("pausing stops working members, keeps what they were told, and resumes them in the same conversations", async () => {
		const h = await setup();
		const run = h.first;
		await addWaiting(h, run, "recon");
		await assign(h, run, "recon", { title: "登录面排查" });
		expect(h.session(run, "recon").prompts).toHaveLength(2);

		await h.manager.pauseEngine(run.engineId);
		expect([h.board(run).status, h.board(run).pauseNote]).toEqual(["paused", "操作员暂停"]);
		expect(h.session(run, "recon").abortCount).toBe(1);
		expect(memberState(h, run, "recon")).toEqual(["waiting", "paused", "操作员暂停"]);
		expect(h.deliveries(run, "recon").map((item) => item.status)).toEqual(["acked", "pending"]);
		expect(h.internals.store.getMemberRuntimeState(h.member(run, "recon").id).resumeKind).toBe("manual");
		expect(run.coordinator.abortCount).toBe(1);
		expect(run.entry.coordinator).toBeUndefined();
		expect(memberState(h, run, "coordinator")).toEqual(["waiting", "paused", "操作员暂停"]);

		// What the interrupted turn reports later changes nothing.
		const attempts = h.attempts(run, "recon");
		h.session(run, "recon").settle();
		await drain();
		expect([h.attempts(run, "recon"), h.session(run, "recon").prompts.length]).toEqual([attempts, 2]);
		expect(memberState(h, run, "recon")).toEqual(["waiting", "paused", "操作员暂停"]);

		// The operator can still widen the run; the coordinator reads it after resuming.
		h.manager.addTargets(run.engineId, "10.0.0.9\n10.0.0.10 备用");
		expect(h.board(run).targets).toHaveLength(4);
		expect(h.posts(run).at(-1)).toMatchObject({
			kind: "steering",
			authorRole: "operator",
			body: "操作员追加了 2 个目标：\n- 10.0.0.9\n- 10.0.0.10（备用）",
		});
		expect(h.deliveries(run, "coordinator").at(-1)?.status).toBe("pending");
		await expect(h.manager.pauseEngine(run.engineId)).rejects.toThrow("只有运行中的工程才能暂停");

		h.attach(run);
		const resuming = h.manager.resumeEngine(run.engineId);
		await vi.waitFor(() => expect(run.coordinator.prompts).toHaveLength(1));
		expect(run.coordinator.prompts[0]).toContain("Swarm 工程已恢复运行。");
		expect(run.coordinator.prompts[0]).toContain("- @recon [执行者] 等待，漏洞：0");
		run.coordinator.finish();
		await resuming;
		await drain();

		expect(h.board(run).status).toBe("running");
		expect(h.session(run, "recon").prompts).toHaveLength(3);
		expect(h.session(run, "recon").prompts[2]).toContain("【公开分工");
		expect(h.asks.at(-1)).toMatchObject({ memberSessionId: `session-${h.member(run, "recon").id}`, reopen: true });
		expect(h.internals.store.getMemberRuntimeState(h.member(run, "recon").id).resumeKind).toBeNull();
		expect(await h.told(run, "操作员追加了 2 个目标")).toContain("操作员追加了 2 个目标");
		await expect(h.manager.resumeEngine(run.engineId)).rejects.toThrow("只有已暂停的工程或已终止的蜂群才能继续");
	});

	test("a run interrupted by a restart comes back paused, and the interrupted member is told which writes were left unconfirmed", async () => {
		const h = await setup({
			noRun: true,
			seed: (dir) => {
				const store = new EngineStore(join(dir, "engines.db"));
				const engine = store.createEngine({
					projectId: "p1",
					projectName: "测试项目",
					name: "重启恢复",
					targets: [{ target: "10.0.0.5" }],
					doctrines: ["attack-defense-web"],
					limits: LIMITS,
					gateMode: "auto",
					reportTemplate: { id: "builtin-pentest", name: "渗透测试报告", revision: "seeded", markdown: "## 结论" },
				});
				const recon = store.createMember({ engineId: engine.id, role: "executor", name: "recon", handle: "recon" });
				store.updateMember(recon.id, { status: "working", stateReason: "working" });
				store.appendEvent(recon.id, {
					seq: 1,
					kind: "tool_start",
					at: 1,
					toolName: "bash",
					toolCallId: "call-1",
					args: { command: "curl -s 10.0.0.5" },
				});
				store.appendEvent(recon.id, { seq: 2, kind: "tool_start", at: 2, toolName: "read", toolCallId: "call-2" });
				store.close();
			},
		});
		const stored = h.manager.listEngines()[0];
		if (!stored) throw new Error("Missing engine");
		expect([stored.status, stored.pauseNote]).toEqual(["paused", "服务重启，工程已暂停；点「继续」恢复"]);
		expect(memberState(h, h.run(stored.id), "recon")).toEqual(["waiting", "paused", "服务重启中断"]);

		const run = h.run(stored.id);
		h.attach(run);
		const resuming = h.manager.resumeEngine(stored.id);
		await vi.waitFor(() => expect(run.coordinator.prompts).toHaveLength(1));
		run.coordinator.finish();
		await resuming;
		await drain();

		expect(h.session(run, "recon").prompts).toHaveLength(1);
		const wake = h.session(run, "recon").prompts[0] as string;
		expect(wake).toContain("【重启恢复提醒 — 待核实外部写操作】");
		expect(wake).toContain("- bash (call-1)");
		expect(wake).not.toContain("call-2");
		expect(wake).toContain("【工程恢复】此前执行因暂停或服务重启中断，请从中断处继续你的分工。");
		// The reminder belongs to that one wake.
		await h.settle(run, "recon");
		await h.post(run, "@recon 继续。");
		expect(h.session(run, "recon").prompts[1]).not.toContain("重启恢复提醒");
		expect(h.internals.store.getMemberRuntimeState(h.member(run, "recon").id).resumeKind).toBeNull();
	});
});

describe("stopping things", () => {
	test("aborting the run stops everyone, drops what was pending, and ignores what they report afterwards", async () => {
		const h = await setup();
		const run = h.first;
		await addWaiting(h, run, "recon");
		await assign(h, run, "recon");
		await h.post(run, "@recon 顺带看一下 8080。");
		const attempts = h.attempts(run, "recon");

		await h.manager.abortEngine(run.engineId);
		expect([h.board(run).status, h.board(run).pauseNote]).toEqual(["stopped", "操作员终止"]);
		expect(h.session(run, "recon").abortCount).toBe(1);
		expect(memberState(h, run, "recon")).toEqual(["waiting", "stopped", "工程已终止"]);
		expect(memberState(h, run, "coordinator")).toEqual(["waiting", "stopped", "工程已终止"]);
		expect(h.deliveries(run, "recon").map((item) => item.status)).toEqual(["acked", "skipped", "skipped"]);
		expect(engineHasWorkInFlight(h.board(run))).toBe(false);

		// A late settle, a late prompt end, and a second abort change nothing.
		h.session(run, "recon").settle();
		await h.endTurn(run);
		await h.manager.abortEngine(run.engineId);
		expect([
			h.attempts(run, "recon"),
			h.session(run, "recon").prompts.length,
			h.session(run, "recon").abortCount,
		]).toEqual([attempts, 2, 1]);

		const stopped = "工程未在运行中，不能执行该操作";
		expect((await call(toolNamed(h.tools(run), "swarm_post"), { body: "x" })).text).toBe(`黑板发帖失败：${stopped}`);
		await expect(h.manager.resumeEngine(run.engineId)).rejects.toThrow("只有已暂停的工程或已终止的蜂群才能继续");
		await expect(h.manager.pauseEngine(run.engineId)).rejects.toThrow("只有运行中的工程才能暂停");
		await expect(h.manager.steerCoordinator(run.engineId, "继续")).rejects.toThrow(
			"只有已暂停、运行中或已完成的工程可以向协调者追加要求",
		);
		await expect(h.manager.steerCoordinator("no-such-run", "继续")).rejects.toThrow("工程不存在");
	});

	test("a stopped team can be resumed from its saved board and keeps its members", async () => {
		const h = await setup({
			input: { kind: "team", brief: "收集并整理接口信息", reportTemplateId: undefined },
		});
		const run = h.first;
		await addWaiting(h, run, "recon");
		await assign(h, run, "recon");
		expect(h.session(run, "recon").prompts).toHaveLength(2);

		await h.manager.abortEngine(run.engineId);
		expect([h.board(run).status, h.board(run).pauseNote]).toEqual(["stopped", "操作员终止"]);
		expect(memberState(h, run, "recon")).toEqual(["waiting", "stopped", "工程已终止"]);

		h.attach(run);
		const resuming = h.manager.resumeEngine(run.engineId);
		await vi.waitFor(() => expect(run.coordinator.prompts).toHaveLength(1));
		expect(run.coordinator.prompts[0]).toContain("蜂群已恢复运行");
		expect(run.coordinator.prompts[0]).toContain("【结论摘要】（自动汇总自成果与复核，供参考）");
		expect(run.coordinator.prompts[0]).toContain("recon 的分工");
		expect(run.coordinator.prompts[0]).toContain("@recon");
		run.coordinator.finish();
		await resuming;
		await drain();

		const resumed = h.board(run);
		expect([resumed.status, resumed.pauseNote, resumed.endedAt]).toEqual(["running", null, null]);
		expect(memberState(h, run, "recon")).toEqual(["waiting", "idle", "-"]);

		await h.post(run, "@recon 继续。");
		await drain();
		expect(h.session(run, "recon").prompts).toHaveLength(3);
		expect(h.session(run, "recon").prompts[2]).toContain("继续。");
	});

	test("removing a member mid-turn ends its turn, frees its resources and blocks later wakes", async () => {
		const h = await setup();
		const run = h.first;
		const tools = h.tools(run);
		await addWaiting(h, run, "recon");
		await assign(h, run, "recon", { resources: ["account:admin"] });
		expect((await h.use(run, "recon", "swarm_acquire_lock", { resource_key: "device:pixel" })).isError).toBe(false);
		await h.post(run, "@recon 还有一条。");
		const attempts = h.attempts(run, "recon");

		const removed = await call(toolNamed(tools, "swarm_remove_member"), { member: " Recon ", reason: " 越界操作 " });
		expect(removed).toEqual({ text: "成员  Recon  已永久移除。", isError: false });
		const recon = h.member(run, "recon");
		expect(recon).toMatchObject({
			status: "removed",
			stateReason: "removed",
			stateDetail: "越界操作",
			removedAt: expect.any(Number),
		});
		expect(h.session(run, "recon").abortCount).toBe(1);
		expect(h.internals.store.listResourceLocks(run.engineId)).toEqual([]);
		expect(h.deliveries(run, "recon").map((item) => item.status)).toEqual(["acked", "skipped", "skipped"]);
		expect(h.posts(run).at(-1)).toMatchObject({
			kind: "system",
			authorRole: "coordinator",
			body: "已永久移除成员 recon：越界操作",
		});
		expect([h.attempts(run, "recon"), h.session(run, "recon").prompts.length]).toEqual([attempts, 2]);

		// A later mention is stored for the record and reaches nobody.
		await h.post(run, "@recon 还在吗？");
		expect(h.deliveries(run, "recon")).toHaveLength(3);
		expect((await h.use(run, "recon", "swarm_post", { body: "我还在" })).text).toBe(
			"黑板发帖失败：你已被移出团队，不能再发帖",
		);
		expect(await call(toolNamed(tools, "swarm_remove_member"), { member: "recon", reason: "再来一次" })).toEqual({
			text: "成员 recon 已永久移除。",
			isError: false,
		});

		// Its open assignment still blocks finishing until the coordinator deals with it.
		await setGoal(h, run);
		await completeGoal(h, run);
		const assignment = assignmentOwnedBy(h, run, "recon");
		expect((await call(toolNamed(tools, "swarm_finish"), { report: "# 报告" })).text).toContain(
			`还有 1 项必需分工未结案（${assignment.id}[in_progress]）`,
		);
		await call(toolNamed(tools, "swarm_update_assignment"), {
			assignment_id: assignment.id,
			cancel_reason: "成员已移除",
		});
		expect((await call(toolNamed(tools, "swarm_finish"), { report: "# 报告" })).isError).toBe(false);
	});

	test("a member whose model call fails is held with its notifications until something new reaches it", async () => {
		const h = await setup();
		const run = h.first;
		h.acquireFails.set("@recon", "HTTP 429 Too Many Requests");
		const added = await addMember(h, run, "recon");
		expect(added.isError).toBe(false);
		expect(memberState(h, run, "recon")).toEqual(["waiting", "quota_error", "HTTP 429 Too Many Requests"]);
		expect(h.deliveries(run, "recon").map((item) => item.status)).toEqual(["pending"]);
		expect(h.internals.store.getMemberRuntimeState(h.member(run, "recon").id).errorStreak).toBe(1);
		expect(await h.told(run, "遇到额度/限流错误")).toContain(
			"成员 @recon 遇到额度/限流错误，已保留待处理通知并停止自动重试：HTTP 429 Too Many Requests。",
		);

		// Nothing retries on its own, and no session was ever opened.
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(h.attempts(run, "recon")).toBe(1);
		expect(h.asks.filter((ask) => ask.taskTitle === "@recon")).toEqual([]);

		// A new message to the member is one controlled retry.
		h.acquireFails.clear();
		await h.post(run, "@recon 再试一次。");
		expect([h.attempts(run, "recon"), h.session(run, "recon").prompts.length]).toEqual([2, 1]);
		await h.settle(run, "recon");
		expect(memberState(h, run, "recon")).toEqual(["waiting", "idle", "-"]);

		// A model error during a turn is held the same way. The coordinator cannot
		// switch the member's model — the operator does that in settings — and the
		// notice it gets offers the ways out that do exist.
		await h.post(run, "@recon 再跑一轮。");
		await h.settle(run, "recon", { error: "model not found" });
		expect(memberState(h, run, "recon")).toEqual(["waiting", "model_error", "model not found"]);
		expect(h.deliveries(run, "recon").at(-1)?.status).toBe("pending");
		expect(h.tools(run).map((tool) => tool.name)).not.toContain("swarm_set_member_model");
		expect(await h.told(run, "成员 @recon 遇到模型错误")).toContain(
			"成员的模型由操作员在「设置 → 模型 → 工程角色分配」控制，协调者不能更换：可把分工转给其他成员，或发送新消息触发一次受控重试",
		);
	});

	test("a turn that keeps ending aborted is retried twice and then held", async () => {
		const h = await setup();
		const run = h.first;
		await addMember(h, run, "recon");
		await h.settle(run, "recon", { aborted: true });
		expect(h.session(run, "recon").prompts).toHaveLength(2);
		await h.settle(run, "recon", { aborted: true });
		expect(h.session(run, "recon").prompts).toHaveLength(3);
		await h.settle(run, "recon", { aborted: true });

		expect(memberState(h, run, "recon")).toEqual(["waiting", "model_error", "成员执行被中止"]);
		expect(h.deliveries(run, "recon").map((item) => item.status)).toEqual(["pending"]);
		expect(await h.told(run, "连续 3 轮执行被中止")).toContain(
			"成员 @recon 连续 3 轮执行被中止，已停止自动唤醒并保留待处理通知：成员执行被中止。",
		);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect([h.attempts(run, "recon"), h.session(run, "recon").prompts.length]).toEqual([3, 3]);
	});

	test("the token budget parks a member for the rest of the run; a turn time limit only ends that turn", async () => {
		const h = await setup({ input: { limits: { ...LIMITS, tokenLimit: 10 } } });
		const run = h.first;
		const tools = h.tools(run);
		await addMember(h, run, "recon");
		h.session(run, "recon").usage = { tokens: { input: 20, output: 5, total: 25 }, cost: 0 };
		await h.settle(run, "recon");
		expect(memberState(h, run, "recon")).toEqual(["waiting", "budget_exhausted", "超出成员 token 上限（已用 25）"]);
		expect(h.deliveries(run, "recon").map((item) => item.status)).toEqual(["acked"]);
		expect(await h.told(run, "已用尽本工程的 token 预算")).toContain(
			"成员 @recon 已用尽本工程的 token 预算并停止执行：超出成员 token 上限（已用 25）。",
		);
		await h.post(run, "@recon 还在吗？");
		expect([h.attempts(run, "recon"), h.deliveries(run, "recon").at(-1)?.status]).toEqual([1, "pending"]);
		// A parked member is not work the coordinator has to wait for.
		await setGoal(h, run);
		await completeGoal(h, run);
		expect((await call(toolNamed(tools, "swarm_finish"), { report: "# 报告" })).isError).toBe(false);

		const cut = await h.startRun({ name: "超时" });
		const runPrompts: string[] = [];
		const timeLimit = vi.spyOn(SwarmMemberTurnRunner.prototype, "runTurn").mockImplementation(async function (
			this: SwarmMemberTurnRunner,
			promptText: string,
		) {
			runPrompts.push(promptText);
			if (runPrompts.length === 1) {
				return {
					kind: "time_limit_exhausted",
					detail: "超出单轮时间上限（1 分钟）",
					usage: { input: 5, output: 1, total: 6, cost: 0 },
					sessionId: null,
				};
			}
			return {
				kind: "completed",
				usage: { input: 9, output: 2, total: 11, cost: 0 },
				sessionId: null,
			};
		});
		await addMember(h, cut, "recon");
		timeLimit.mockRestore();
		expect(runPrompts).toHaveLength(2);
		expect(runPrompts[1]).toContain("只做收尾，不再继续探索");
		expect(runPrompts[1]).toContain("swarm_submit_artifact");
		expect(memberState(h, cut, "recon")).toEqual(["waiting", "idle", "-"]);
		expect(h.member(cut, "recon").usage).toEqual({ input: 9, output: 2, total: 11, cost: 0 });
		expect(h.deliveries(cut, "recon").map((item) => item.status)).toEqual(["acked"]);
		expect(await h.told(cut, "本轮超出单轮时间上限")).toContain(
			"成员 @recon 本轮超出单轮时间上限，已被中止并要求收尾提交，随后回到等待：超出单轮时间上限（1 分钟）。",
		);
		// The conclude turn is attempted at most once.
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(runPrompts).toHaveLength(2);
		await h.post(cut, "@recon 重新开始。");
		expect(h.session(cut, "recon").prompts).toHaveLength(1);
	});

	test("a timeout reported after the run was paused does not start a conclude turn", async () => {
		const h = await setup();
		const run = h.first;
		const prompts: string[] = [];
		let reportTimeout: (() => void) | undefined;
		const spy = vi.spyOn(SwarmMemberTurnRunner.prototype, "runTurn").mockImplementation(function (
			this: SwarmMemberTurnRunner,
			promptText: string,
		) {
			prompts.push(promptText);
			return new Promise((resolve) => {
				reportTimeout = () =>
					resolve({
						kind: "time_limit_exhausted",
						detail: "超出单轮时间上限（1 分钟）",
						usage: { input: 1, output: 1, total: 2, cost: 0 },
						sessionId: null,
					});
			});
		});
		await addMember(h, run, "recon");
		expect(prompts).toHaveLength(1);
		const pausing = h.manager.pauseEngine(run.engineId);
		await drain();
		reportTimeout?.();
		await pausing;
		await drain();
		spy.mockRestore();
		expect(prompts).toHaveLength(1);
		expect(h.posts(run).some((post) => post.body.includes("本轮超出单轮时间上限"))).toBe(false);
		expect(h.board(run).status).toBe("paused");
		expect(memberState(h, run, "recon")).toEqual(["waiting", "paused", "操作员暂停"]);
	});

	test("members of all runs share eight slots, and a run with a member still waiting for one cannot be finished", async () => {
		const h = await setup({ noRun: true });
		const busy: Run[] = [];
		for (let index = 0; index < 4; index += 1) {
			const run = await h.startRun({ name: `占用 ${index + 1}` });
			await addMember(h, run, "recon");
			await addMember(h, run, "web-1");
			busy.push(run);
		}
		const late = await h.startRun({ name: "排队" });
		await setGoal(h, late);
		await completeGoal(h, late);
		await addMember(h, late, "recon");
		expect(memberState(h, late, "recon")).toEqual(["waiting", "queued_slot", "等待并发槽位"]);
		expect((await call(toolNamed(h.tools(late), "swarm_finish"), { report: "# 报告" })).text).toBe(
			"不能结束工程：还有成员存在未处理的黑板通知（@recon），请等待处理完毕",
		);

		// One slot frees up far away, and the waiting member starts.
		await h.settle(busy[0] as Run, "recon");
		expect(memberState(h, late, "recon")).toEqual(["working", "working", "-"]);
		expect(h.session(late, "recon").prompts).toHaveLength(1);
	});
});

describe("a coordinator that cannot run", () => {
	test("a failed model call holds the coordinator with its notifications and pauses the run instead of retrying", async () => {
		const h = await setup();
		const run = h.first;
		await addMember(h, run, "recon");
		const reported = await h.use(run, "recon", "swarm_post", { body: "@coordinator 发现登录接口越权。" });
		expect(reported.isError).toBe(false);
		const prompts = run.coordinator.prompts.length;

		await h.endTurn(run, { stopReason: "error", errorMessage: "HTTP 500 Internal Server Error" });
		expect(memberState(h, run, "coordinator")).toEqual([
			"waiting",
			"model_error",
			"协调者运行失败：HTTP 500 Internal Server Error",
		]);
		expect(h.hooks.onCoordinatorEvent).toHaveBeenCalledWith(
			run.engineId,
			expect.objectContaining({
				kind: "status",
				status: "error",
				note: "协调者运行失败：HTTP 500 Internal Server Error",
			}),
		);
		// The report was not consumed, nothing was asked again, and a member still working keeps the run up.
		expect(h.deliveries(run, "coordinator").at(-1)?.status).toBe("pending");
		expect(h.board(run).status).toBe("running");
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(run.coordinator.prompts).toHaveLength(prompts);

		// Once nobody is working, the run is paused for the operator with the reason.
		await h.settle(run, "recon");
		const note = "协调者模型调用失败，工程已暂停等待操作员：协调者运行失败：HTTP 500 Internal Server Error";
		expect([h.board(run).status, h.board(run).pauseNote]).toEqual(["paused", note]);
		expect(memberState(h, run, "coordinator")).toEqual(["waiting", "paused", note]);

		// Resuming opens a fresh coordinator turn, and the held report is what it reads next.
		h.attach(run);
		const resuming = h.manager.resumeEngine(run.engineId);
		await vi.waitFor(() => expect(run.coordinator.prompts).toHaveLength(1));
		run.coordinator.finish();
		await resuming;
		await drain();
		expect(h.board(run).status).toBe("running");
		expect(memberState(h, run, "coordinator")).toEqual(["working", "working", "-"]);
		expect(run.coordinator.prompts[1]).toContain("#2 [执行者 @recon → @coordinator] (message)");
		expect(h.deliveries(run, "coordinator").at(-1)?.status).toBe("delivered");
		await h.endTurn(run);
		expect(h.deliveries(run, "coordinator").at(-1)?.status).toBe("acked");
		// The report is dealt with; what the coordinator has open now is the quiet-team prompt.
		expect(run.coordinator.prompts.at(-1)).toContain("工程当前静默，尚未设定 Goal");
	});

	test("a quota error and an error without a message are told apart", async () => {
		const h = await setup({ noRun: true });
		// A member left working keeps each run up, so the hold itself can be read.
		const quota = await h.startRun({ name: "限流" });
		await addMember(h, quota, "recon");
		await h.endTurn(quota, { stopReason: "error", errorMessage: "429 Too Many Requests" });
		expect(memberState(h, quota, "coordinator")).toEqual([
			"waiting",
			"quota_error",
			"协调者运行失败：429 Too Many Requests",
		]);
		expect(h.board(quota).status).toBe("running");

		const blank = await h.startRun({ name: "无说明" });
		await addMember(h, blank, "recon");
		await h.endTurn(blank, { stopReason: "error", errorMessage: undefined });
		expect(memberState(h, blank, "coordinator")).toEqual(["waiting", "model_error", "协调者运行失败：模型请求失败"]);
		expect(h.board(blank).status).toBe("running");
	});
});

describe("the coordinator's own tools", () => {
	test("re-reading the whole board in a tight loop is refused; reading one assignment or artifact is not", async () => {
		const h = await setup();
		const run = h.first;
		await addWaiting(h, run, "recon");
		await assign(h, run, "recon");
		const read = toolNamed(h.tools(run), "swarm_read_board");
		for (let index = 0; index < 6; index += 1) expect((await call(read, {})).isError).toBe(false);
		await expect(call(read, {})).rejects.toThrow(
			"读取黑板过于频繁：成员会在黑板汇报，提及你的通知会自动唤醒你，无需反复查看。",
		);
		expect((await call(read, { assignment_id: assignmentOwnedBy(h, run, "recon").id })).isError).toBe(false);
		expect((await call(read, { artifact_id: "nope" })).text).toBe("成果 nope 不存在。");
	});

	test("the coordinator reads the run's structured input in bounded pages", async () => {
		const h = await setup({ noRun: true });
		const submission = {
			source: "security-check",
			key: "req-2",
			brief: "检查规则",
			doctrines: resolveDoctrines(h.dir, ["security-check"]),
			data: {
				rules: Array.from({ length: 3 }, (_, index) => ({ id: `R-${index + 1}`, name: `规则 ${index + 1}` })),
				ips: ["10.0.0.1", "10.0.0.2"],
			},
		};
		const run = await h.startRun({ name: "读输入" }, submission);
		const read = toolNamed(h.tools(run), "swarm_read_input");
		expect((await call(read, { section: "rules", offset: 1, limit: 1 })).text).toBe(
			'共 3 条规则（当前返回 1..2）：\n[\n  {\n    "id": "R-2",\n    "name": "规则 2"\n  }\n]',
		);
		expect((await call(read, { rule_id: "R-3" })).text).toBe('{\n  "id": "R-3",\n  "name": "规则 3"\n}');
		expect((await call(read, { rule_id: "R-9" })).text).toBe("未找到规则 R-9。");
		expect((await call(read, { section: "ips" })).text).toBe("共 2 个 IP（当前返回 0..2）：\n10.0.0.1\n10.0.0.2");
		expect(JSON.parse((await call(read, {})).text)).toMatchObject({
			source: "security-check",
			brief: "检查规则",
			rulesCount: 3,
			ips: ["10.0.0.1", "10.0.0.2"],
		});

		const bare = await h.startRun({ name: "无输入" });
		expect((await call(toolNamed(h.tools(bare), "swarm_read_input"), {})).text).toBe(
			"当前工程没有附加结构化提交输入。",
		);
	});
});

describe("steering and reopening", () => {
	test("steering a running run queues the operator's requirement for the coordinator and puts it on the board", async () => {
		const h = await setup();
		const run = h.first;
		run.entry.nudges = 4;
		const prompts = run.coordinator.prompts.length;

		await h.manager.steerCoordinator(run.engineId, "  优先检查登录面。  ");
		expect(h.posts(run).at(-1)).toMatchObject({
			kind: "steering",
			authorName: "operator",
			authorRole: "operator",
			body: "优先检查登录面。",
		});
		expect(h.hooks.onCoordinatorEvent).toHaveBeenCalledWith(
			run.engineId,
			expect.objectContaining({ kind: "text", text: "优先检查登录面。", from: "operator" }),
		);
		expect(run.entry.nudges).toBe(0);
		// The requirement waits behind the open turn and is delivered as one prompt.
		expect(run.coordinator.prompts).toHaveLength(prompts);
		await h.endTurn(run);
		expect(run.coordinator.prompts).toHaveLength(prompts + 1);
		expect(run.coordinator.prompts.at(-1)).toContain("操作员要求：优先检查登录面。");

		await expect(h.manager.steerCoordinator(run.engineId, "   ")).rejects.toThrow("消息不能为空");
		await expect(h.manager.steerCoordinator("no-such-run", "继续")).rejects.toThrow("工程不存在");
	});

	test("a question on a finished run is answered without reopening it; a tool call reopens it and the next report is a new version", async () => {
		const h = await setup();
		const run = h.first;
		await setGoal(h, run);
		await completeGoal(h, run);
		const finish = () =>
			call(toolNamed(h.tools(run), "swarm_finish"), { report: `# 报告 v${h.board(run).reportVersions.length + 1}` });
		expect((await finish()).isError).toBe(false);
		expect(h.board(run).status).toBe("completed");
		// A finished run keeps no coordinator session open.
		await h.endTurn(run);
		expect(run.entry.coordinator).toBeUndefined();

		h.attach(run);
		const asked = h.manager.steerCoordinator(run.engineId, "漏洞总数是多少？");
		await vi.waitFor(() => expect(run.coordinator.prompts).toHaveLength(1));
		expect(run.coordinator.prompts[0]).toContain("工程当前已完成。操作员消息：漏洞总数是多少？");
		run.coordinator.finish();
		await asked;
		await drain();
		expect(h.board(run).status).toBe("completed");
		expect(h.board(run).reportVersions).toHaveLength(1);
		expect(run.entry.coordinator).toBeUndefined();

		// Asking for more work lets the coordinator's tools run again.
		h.attach(run);
		const steered = h.manager.steerCoordinator(run.engineId, "请补查 8443 端口");
		await vi.waitFor(() => expect(run.coordinator.prompts).toHaveLength(1));
		expect((await addMember(h, run, "recon")).isError).toBe(false);
		await h.settle(run, "recon");
		expect(h.board(run).status).toBe("running");
		expect(h.hooks.onCoordinatorEvent).toHaveBeenCalledWith(
			run.engineId,
			expect.objectContaining({ kind: "status", status: "running", note: "操作员追加工作，工程恢复执行" }),
		);
		run.coordinator.finish();
		await steered;
		await assign(h, run, "recon");
		await h.settle(run, "recon");
		await call(toolNamed(h.tools(run), "swarm_update_assignment"), {
			assignment_id: assignmentOwnedBy(h, run, "recon").id,
			cancel_reason: "无需复核",
		});
		expect((await finish()).isError).toBe(false);
		expect(h.board(run).reportVersions.map((item) => item.version)).toEqual([1, 2]);
		expect(h.hooks.archiveReport).toHaveBeenCalledTimes(2);
		expect(h.manager.reportSnapshot(run.engineId, 2).filename).toBe("内网打点-总报告-v2.md");
	});

	test("reopening is refused, and the run stays finished, when its environment is no longer usable", async () => {
		const h = await setup();
		const run = h.first;
		await setGoal(h, run);
		await completeGoal(h, run);
		expect((await call(toolNamed(h.tools(run), "swarm_finish"), { report: "# 报告" })).isError).toBe(false);
		await h.endTurn(run);
		h.hooks.beforeStart.mockResolvedValueOnce({ ok: false, error: "容器未运行" });
		const reopened = await call(toolNamed(h.tools(run), "swarm_add_member"), {
			name: "recon",
			role: "executor",
			brief: "b",
		});
		expect(reopened).toEqual({ text: "添加成员失败：容器未运行", isError: true });
		expect(h.board(run).status).toBe("completed");
		expect(h.board(run).members).toHaveLength(1);
	});
});

describe("deleting", () => {
	test("deleting a run stops it first and removes it with everything it owned", async () => {
		const h = await setup();
		const run = h.first;
		await addWaiting(h, run, "recon");
		await assign(h, run, "recon");
		const recon = h.session(run, "recon");
		await h.manager.deleteEngine(run.engineId);
		expect(h.manager.getEngine(run.engineId)).toBeUndefined();
		expect(h.manager.listEngines()).toEqual([]);
		expect(h.internals.live.size).toBe(0);
		expect(recon.abortCount).toBe(1);
		expect(h.internals.store.listPosts(run.engineId)).toEqual([]);
		await expect(h.manager.deleteEngine(run.engineId)).rejects.toThrow("工程不存在");
	});
});

describe("the schedule", () => {
	/** Freeze the clock an hour before the plan starts. */
	function clockAtStart(): void {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(START - HOUR);
	}

	/**
	 * Move the clock and run the scheduler once, as its timer would. A start or a
	 * resume opens a coordinator turn; every turn this pass opened is ended here.
	 */
	async function clock(h: Harness, time: number): Promise<void> {
		vi.setSystemTime(time);
		const pass = h.internals.runScheduler();
		await drain();
		for (const entry of h.internals.live.values()) {
			while (entry.coordinator?.held()) entry.coordinator.finish();
		}
		await pass;
		await drain();
	}

	test("a scheduled run does nothing until its start time, then starts like any other", async () => {
		clockAtStart();
		const h = await setup({ noRun: true });
		const run = await h.startRun({
			schedule: {
				timezone: "UTC",
				startAt: START,
				pauseAt: START + HOUR,
				resumeAt: START + 2 * HOUR,
				deadlineAt: START + 3 * HOUR,
				repeatDaily: false,
			},
		});
		expect(h.board(run)).toMatchObject({
			status: "scheduled",
			startedAt: null,
			schedule: { phase: "waiting_start", applied: [] },
		});
		expect(run.coordinator.prompts).toEqual([]);
		await clock(h, START - 1);
		expect([h.board(run).status, h.hooks.beforeStart.mock.calls.length]).toEqual(["scheduled", 0]);

		await clock(h, START);
		expect([h.board(run).status, h.board(run).startedAt]).toEqual(["running", START]);
		expect(h.board(run).schedule).toMatchObject({ phase: "running", applied: ["start"] });
		expect(run.coordinator.prompts[0]).toContain("Swarm 工程「内网打点」已启动");
		expect(h.hooks.beforeStart).toHaveBeenCalledTimes(1);
	});

	test("a scheduled start whose environment is not usable pauses the run and retires the plan", async () => {
		clockAtStart();
		const h = await setup({ noRun: true });
		h.hooks.beforeStart.mockResolvedValueOnce({ ok: false, error: "容器未运行" });
		const run = await h.startRun({ schedule: { timezone: "UTC", startAt: START, repeatDaily: false } });
		await clock(h, START);
		expect([h.board(run).status, h.board(run).pauseNote]).toEqual(["paused", "定时启动失败：容器未运行"]);
		expect(h.board(run).schedule).toMatchObject({ phase: "finished", finishedReason: "start_failed" });
	});

	test("the scheduled pause and resume hand members back their work", async () => {
		clockAtStart();
		const h = await setup({ noRun: true });
		const run = await h.startRun({
			schedule: {
				timezone: "UTC",
				startAt: START,
				pauseAt: START + HOUR,
				resumeAt: START + 2 * HOUR,
				repeatDaily: false,
			},
		});
		await clock(h, START);
		await addMember(h, run, "recon");
		expect(memberState(h, run, "recon")).toEqual(["working", "working", "-"]);

		await clock(h, START + HOUR);
		expect([h.board(run).status, h.board(run).pauseNote]).toEqual(["paused", "定时暂停，将在计划时间自动恢复"]);
		expect(h.session(run, "recon").abortCount).toBe(1);
		expect(memberState(h, run, "recon")).toEqual(["waiting", "paused", "定时暂停，将在计划时间自动恢复"]);
		expect(h.board(run).schedule).toMatchObject({ phase: "paused", applied: ["start", "pause"] });
		// Nothing runs while paused, even when something is posted.
		h.manager.addTargets(run.engineId, "10.0.0.9");
		expect(h.attempts(run, "recon")).toBe(1);

		h.attach(run);
		await clock(h, START + 2 * HOUR);
		expect(h.board(run).schedule).toMatchObject({ phase: "running", applied: ["start", "pause", "resume"] });
		expect(run.coordinator.prompts[0]).toContain("Swarm 工程已恢复运行。");
		expect(h.board(run).status).toBe("running");
		// The member is woken again for what it was told before the pause, in the same session.
		expect([h.attempts(run, "recon"), h.session(run, "recon").prompts.length]).toEqual([2, 2]);
		expect(h.session(run, "recon").prompts[1]).toContain("【成员入队 · 执行者】@recon");
		expect(h.internals.store.getMemberRuntimeState(h.member(run, "recon").id).resumeKind).toBeNull();
	});

	test("a run still going at its deadline is paused and its schedule retired", async () => {
		clockAtStart();
		const h = await setup({ noRun: true });
		const run = await h.startRun({
			schedule: { timezone: "UTC", startAt: START, deadlineAt: START + HOUR, repeatDaily: false },
		});
		await clock(h, START);
		expect(h.board(run).status).toBe("running");

		await clock(h, START + HOUR);
		expect([h.board(run).status, h.board(run).pauseNote]).toEqual([
			"paused",
			"定时计划到点，工程未完成，已暂停；计划已停用",
		]);
		expect(h.board(run).schedule).toMatchObject({ phase: "finished", finishedReason: "deadline" });
		expect(run.entry.coordinator).toBeUndefined();
	});

	test("a manual pause or a finish retires the schedule, so no later time fires", async () => {
		clockAtStart();
		const h = await setup({ noRun: true });
		const run = await h.startRun({
			schedule: {
				timezone: "UTC",
				startAt: START,
				pauseAt: START + HOUR,
				resumeAt: START + 2 * HOUR,
				repeatDaily: false,
			},
		});
		await clock(h, START);
		await h.manager.pauseEngine(run.engineId);
		expect(h.board(run).schedule).toMatchObject({ phase: "finished", finishedReason: "manual" });
		await clock(h, START + HOUR);
		await clock(h, START + 2 * HOUR);
		expect(h.board(run).status).toBe("paused");

		vi.setSystemTime(START - HOUR);
		const finished = await h.startRun({
			name: "按点收尾",
			schedule: { timezone: "UTC", startAt: START, repeatDaily: false },
		});
		await clock(h, START);
		await setGoal(h, finished);
		await completeGoal(h, finished);
		expect((await call(toolNamed(h.tools(finished), "swarm_finish"), { report: "# 报告" })).isError).toBe(false);
		expect(h.board(finished).schedule).toMatchObject({ phase: "finished", finishedReason: "completed" });
	});

	test("a schedule can be edited or cancelled before the run starts; cancelling stops the run", async () => {
		clockAtStart();
		const h = await setup({ noRun: true });
		const run = await h.startRun({ schedule: { timezone: "UTC", startAt: START, repeatDaily: false } });
		h.manager.setSchedule(run.engineId, { timezone: "UTC", startAt: START + HOUR, repeatDaily: false });
		expect(h.board(run).schedule?.startAt).toBe(START + HOUR);
		expect(() =>
			h.manager.setSchedule(run.engineId, {
				timezone: "UTC",
				startAt: START + 2 * HOUR,
				pauseAt: START + 3 * HOUR,
				resumeAt: START + 2 * HOUR,
				repeatDaily: false,
			}),
		).toThrow("恢复时间必须晚于暂停时间");

		h.manager.cancelSchedule(run.engineId);
		expect([h.board(run).status, h.board(run).pauseNote]).toEqual(["stopped", "计划已取消"]);
		expect(h.board(run).schedule).toMatchObject({ phase: "finished", finishedReason: "canceled" });
		expect(() => h.manager.cancelSchedule(run.engineId)).toThrow("该工程没有生效中的定时计划");
	});

	test("a daily run queues its next occurrence when one finishes", async () => {
		clockAtStart();
		const h = await setup({ noRun: true });
		const run = await h.startRun({
			schedule: { timezone: "UTC", startAt: START, repeatDaily: true },
			verifiersEnabled: false,
		});
		await clock(h, START);
		await setGoal(h, run);
		await completeGoal(h, run);
		expect((await call(toolNamed(h.tools(run), "swarm_finish"), { report: "# 第一轮" })).isError).toBe(false);
		expect(h.board(run).schedule).toMatchObject({ phase: "finished", finishedReason: "completed" });

		const engines = h.manager.listEngines();
		expect(engines.map((engine) => engine.status).sort()).toEqual(["completed", "scheduled"]);
		const next = engines.find((engine) => engine.status === "scheduled");
		if (!next) throw new Error("Missing next run");
		expect([next.name, next.startedAt, next.schedule?.startAt, next.schedule?.repeatDaily, next.doctrines]).toEqual([
			"内网打点",
			null,
			START + 24 * HOUR,
			true,
			["attack-defense-web"],
		]);
		expect(next.verifiersEnabled).toBe(false);
		expect(next.targets).toEqual(h.board(run).targets);
		expect(h.internals.live.has(next.id)).toBe(true);
	});
});

describe("an old commander run", () => {
	const seedLegacy = (dir: string): void =>
		writeLegacyEngineDatabase(
			join(dir, "engines.db"),
			LIMITS,
			[{ id: "old-1", name: "旧工程", status: "running" }],
			[
				{
					id: "task-1",
					engineId: "old-1",
					title: "Web 面侦察",
					objective: "找入口",
					target: null,
					status: "done",
					vulns: 2,
				},
			],
		);

	test("is read-only history: it can be read and deleted, and nothing else", async () => {
		const h = await setup({ noRun: true, seed: seedLegacy });
		const legacy = h.manager.listEngines()[0];
		if (!legacy) throw new Error("Missing legacy run");
		// A run that was executing when the old release stopped is not picked up again.
		expect([legacy.architecture, legacy.status, legacy.pauseNote]).toEqual([
			"legacy",
			"stopped",
			"旧版指挥官工程仅作只读历史保留，已停止执行",
		]);
		expect([legacy.kind, legacy.brief]).toEqual(["engagement", null]);
		expect(legacy.members).toEqual([]);
		expect(legacy.tasks.map((task) => [task.id, task.status, task.vulns])).toEqual([["task-1", "done", 2]]);
		expect(engineHasWorkInFlight(legacy)).toBe(false);
		expect(h.manager.taskEvents("task-1")).toEqual([]);
		expect(h.manager.reportSnapshot("old-1").markdown).toContain("## 历史任务看板");
		expect(h.manager.taskSessionIndex().size).toBe(0);

		const id = legacy.id;
		const refused: Array<[label: string, act: () => unknown]> = [
			["pause", () => h.manager.pauseEngine(id)],
			["resume", () => h.manager.resumeEngine(id)],
			["abort", () => h.manager.abortEngine(id)],
			["steer", () => h.manager.steerCoordinator(id, "继续")],
			["addTargets", () => h.manager.addTargets(id, "10.0.0.9")],
			["setGateMode", () => h.manager.setGateMode(id, "auto")],
			["setPresets", () => h.manager.setPresets(id, [])],
			["setPresetOptional", () => h.manager.setPresetOptional(id, true)],
			["setReportTemplate", () => h.manager.setReportTemplate(id, "builtin-pentest")],
			[
				"setSchedule",
				() => h.manager.setSchedule(id, { timezone: "UTC", startAt: START + HOUR, repeatDaily: false }),
			],
			["cancelSchedule", () => h.manager.cancelSchedule(id)],
		];
		for (const [label, act] of refused) await expect(Promise.resolve().then(act), label).rejects.toThrow(READ_ONLY);

		// A Swarm run created next to it is untouched by the guard.
		const fresh = await h.startRun({ name: "新工程" });
		expect(h.board(fresh).architecture).toBe("swarm");
		expect(
			h.manager
				.listEngines()
				.map((engine) => engine.architecture)
				.sort(),
		).toEqual(["legacy", "swarm"]);

		await h.manager.deleteEngine(id);
		expect(h.manager.listEngines().map((engine) => engine.id)).toEqual([fresh.engineId]);
	});
});

describe("objects and derived assignments", () => {
	function objectNamed(h: Harness, run: Run, label: string) {
		const object = h.board(run).objects.find((item) => item.label === label);
		if (!object) throw new Error(`Missing object ${label}`);
		return object;
	}

	test("the coordinator manages objects and links assignments to them or to a derivation source", async () => {
		const h = await setup();
		const run = h.first;
		await addWaiting(h, run, "recon");
		await addWaiting(h, run, "web-1");
		await addWaiting(h, run, "auditor", "verifier");
		const tools = h.tools(run);

		// The run's targets became its first objects.
		expect(h.board(run).objects.map((item) => [item.label, item.kind, item.source])).toEqual([
			["10.0.0.5", "general", "target"],
			["example.test", "general", "target"],
		]);

		const added = await call(toolNamed(tools, "swarm_object"), {
			action: "add",
			kind: " repository ",
			label: " 源码仓库 ",
			ref: " /work/repo ",
			note: " 主分支 ",
		});
		expect(added.isError).toBe(false);
		expect(added.text).toMatch(/^已添加对象 obj-/);
		const repo = objectNamed(h, run, "源码仓库");
		expect(repo).toMatchObject({ kind: "repository", ref: "/work/repo", note: "主分支", source: "tool" });
		expect(
			await call(toolNamed(tools, "swarm_object"), { action: "add", label: "源码仓库", ref: "/work/repo/" }),
		).toEqual({ text: `已有相同对象 ${repo.id}「源码仓库」（类型：代码仓库）。`, isError: false });
		expect(
			await call(toolNamed(tools, "swarm_object"), {
				action: "update",
				object_id: repo.id,
				kind: " service ",
				note: " 后端 ",
			}),
		).toEqual({ text: `已更新对象 ${repo.id}「源码仓库」（类型：服务）。`, isError: false });
		expect(objectNamed(h, run, "源码仓库")).toMatchObject({ kind: "service", note: "后端" });
		expect(
			await call(toolNamed(tools, "swarm_object"), { action: "update", object_id: "obj-missing", label: "x" }),
		).toEqual({ text: "更新对象失败：对象 obj-missing 不存在", isError: true });

		const target10 = objectNamed(h, run, "10.0.0.5");
		const assigned = await call(toolNamed(tools, "swarm_assign"), {
			title: "对象分工",
			objective: "检查 10.0.0.5",
			owner: "recon",
			verifier: "auditor",
			object_id: target10.id,
			kind: " check ",
			target: "  ",
			scope_rules: "只测目标",
			criteria: ["提供响应"],
		});
		expect(assigned.isError).toBe(false);
		const first = h.board(run).assignments.find((item) => item.title === "对象分工");
		if (!first) throw new Error("Missing assignment");
		expect(first).toMatchObject({
			objectId: target10.id,
			kind: "check",
			target: "10.0.0.5",
			ownerName: "recon",
			verifierName: "auditor",
			criteria: ["提供响应"],
		});
		const firstPost = h.posts(run).find((post) => post.kind === "assignment" && post.assignmentId === first.id);
		expect(firstPost?.body).toContain("对象：10.0.0.5");
		expect(firstPost?.body).toContain("事项类型：核查");

		const auto = await call(toolNamed(tools, "swarm_assign"), {
			title: "自动对象",
			objective: "检查新入口",
			owner: "web-1",
			target: "https://auto.example/",
		});
		expect(auto.isError).toBe(false);
		const autoObject = objectNamed(h, run, "https://auto.example/");
		expect(autoObject).toMatchObject({ ref: "https://auto.example/", source: "assignment" });
		expect(h.board(run).assignments.find((item) => item.title === "自动对象")).toMatchObject({
			objectId: autoObject.id,
			target: "https://auto.example/",
			kind: "general",
		});

		const countBefore = h.board(run).assignments.length;
		const bad = await call(toolNamed(tools, "swarm_assign"), {
			title: "坏对象",
			objective: "o",
			owner: "recon",
			object_id: "obj-nope",
		});
		expect(bad).toEqual({ text: "分工失败：对象 obj-nope 不存在或不属于当前工程", isError: true });
		expect(h.board(run).assignments).toHaveLength(countBefore);

		const submitted = await h.use(run, "recon", "swarm_submit_artifact", {
			assignment_id: first.id,
			summary: "入口确认",
			conclusion: "已复现",
			evidence_refs: EVIDENCE,
			kind: "profile",
		});
		expect(submitted.isError).toBe(false);
		const artifact = h.board(run).artifacts[0];
		if (!artifact) throw new Error("Missing artifact");
		expect(artifact.kind).toBe("profile");
		expect(h.posts(run).find((post) => post.kind === "artifact")?.body).toContain("结论类型：画像");
		await h.settle(run, "recon");
		await h.settle(run, "auditor");

		const derived = await call(toolNamed(tools, "swarm_assign"), {
			title: "协调者派生",
			objective: "继续检查",
			owner: "recon",
			verifier: "auditor",
			source_artifact_id: artifact.id,
		});
		expect(derived.isError).toBe(false);
		const child = h.board(run).assignments.find((item) => item.title === "协调者派生");
		if (!child) throw new Error("Missing derived assignment");
		expect(child).toMatchObject({
			objectId: target10.id,
			target: "10.0.0.5",
			kind: "check",
			sourceArtifactId: artifact.id,
			sourceReviewId: null,
		});
		const childPost = h.posts(run).find((post) => post.kind === "assignment" && post.assignmentId === child.id);
		expect(childPost?.body).toContain(`派生自成果：${artifact.id}`);
		expect(childPost?.body).toContain("对象：10.0.0.5");
		expect(childPost?.body).toContain("事项类型：核查");

		expect(
			await call(toolNamed(tools, "swarm_assign"), {
				title: "双来源",
				objective: "o",
				owner: "recon",
				source_artifact_id: artifact.id,
				source_review_id: "rev-x",
			}),
		).toEqual({
			text: "分工失败：分工来源只能二选一：source_artifact_id 或 source_review_id",
			isError: true,
		});
	});

	test("an executor-derived assignment belongs to the deriving executor, inherits the source, and wakes itself", async () => {
		const h = await setup();
		const run = h.first;
		await addWaiting(h, run, "recon");
		await addWaiting(h, run, "auditor", "verifier");
		const object = objectNamed(h, run, "10.0.0.5");
		const tools = h.tools(run);
		const assigned = await call(toolNamed(tools, "swarm_assign"), {
			title: "登录面",
			objective: "验证认证边界",
			owner: "recon",
			verifier: "auditor",
			object_id: object.id,
			target: "10.0.0.5",
			kind: "test",
			scope_rules: "只测目标域名",
			criteria: ["提供请求与响应"],
		});
		expect(assigned.isError).toBe(false);
		const source = h.board(run).assignments[0];
		if (!source) throw new Error("Missing source assignment");
		const submitted = await h.use(run, "recon", "swarm_submit_artifact", {
			assignment_id: source.id,
			summary: "越权",
			conclusion: "已复现",
			evidence_refs: EVIDENCE,
			kind: "finding",
		});
		expect(submitted.isError).toBe(false);
		const artifact = h.board(run).artifacts[0];
		if (!artifact) throw new Error("Missing artifact");
		expect(artifact.kind).toBe("finding");
		expect(h.posts(run).find((post) => post.kind === "artifact")?.body).toContain("结论类型：发现");
		await h.settle(run, "recon");
		await h.settle(run, "auditor");

		expect(await h.use(run, "recon", "swarm_derive_assignment", { title: "缺来源", objective: "o" })).toEqual({
			text: "派生分工失败：必须且只能提供一个来源：source_artifact_id 或 source_review_id",
			isError: true,
		});
		expect(
			await h.use(run, "recon", "swarm_derive_assignment", {
				source_artifact_id: artifact.id,
				source_review_id: "rev-1",
				title: "双来源",
				objective: "o",
			}),
		).toEqual({
			text: "派生分工失败：必须且只能提供一个来源：source_artifact_id 或 source_review_id",
			isError: true,
		});
		expect(
			await h.use(run, "recon", "swarm_derive_assignment", {
				source_artifact_id: "art-missing",
				title: "无成果",
				objective: "o",
			}),
		).toEqual({
			text: "派生分工失败：来源成果 art-missing 不存在或不属于当前工程",
			isError: true,
		});

		const promptsBefore = h.session(run, "recon").prompts.length;
		const attemptsBefore = h.attempts(run, "recon");
		const postsBefore = h.posts(run).length;
		const derived = await h.use(run, "recon", "swarm_derive_assignment", {
			source_artifact_id: artifact.id,
			title: " 延伸排查 ",
			objective: " 检查其他接口 ",
		});
		expect(derived.isError).toBe(false);
		const child = h.board(run).assignments.find((item) => item.title === "延伸排查");
		if (!child) throw new Error("Missing derived assignment");
		const post = h.posts(run)[postsBefore];
		if (!post) throw new Error("Missing derived post");
		expect(derived.text).toBe(
			`已派生分工 ${child.id}「延伸排查」，负责人 @recon，验证者 @auditor，已发布到黑板 #${post.seq}。`,
		);
		expect(child).toMatchObject({
			objective: "检查其他接口",
			ownerMemberId: h.member(run, "recon").id,
			ownerName: "recon",
			verifierMemberId: h.member(run, "auditor").id,
			verifierName: "auditor",
			objectId: object.id,
			target: "10.0.0.5",
			kind: "test",
			scopeRules: "只测目标域名",
			criteria: [],
			requiresReview: true,
			parallelIntents: false,
			sourceArtifactId: artifact.id,
			sourceReviewId: null,
		});
		expect(post).toMatchObject({
			kind: "assignment",
			authorMemberId: h.member(run, "recon").id,
			authorName: "recon",
			authorRole: "executor",
			assignmentId: child.id,
		});
		expect(post.mentions.map((item) => item.raw)).toContain("@recon");
		for (const fragment of [
			"【派生分工",
			`派生自成果 ${artifact.id}`,
			"负责人：@recon｜独立验证者：auditor｜对象：10.0.0.5",
			"事项类型：测试｜需独立复核",
			"任务说明：\n检查其他接口",
			"范围与禁止项：\n只测目标域名",
			"负责人是你自己",
		]) {
			expect(post.body).toContain(fragment);
		}
		expect(h.deliveries(run, "recon").some((delivery) => delivery.postId === post.id)).toBe(true);
		expect(h.session(run, "recon").prompts.length).toBeGreaterThan(promptsBefore);
		expect(h.attempts(run, "recon")).toBe(attemptsBefore + 1);
		const wake = h.session(run, "recon").prompts.at(-1) ?? "";
		expect(wake).toContain("【派生分工");
		expect(wake).toContain("负责人是你自己");

		// The derived assignment is unsettled work, so the run cannot be finished.
		await h.settle(run, "recon");
		await setGoal(h, run);
		await completeGoal(h, run);
		const finish = await call(toolNamed(tools, "swarm_finish"), { report: "# 报告" });
		expect(finish.isError).toBe(true);
		expect(finish.text).toContain("未结案");
	});

	test("an executor derives for itself even when another executor wrote the artifact", async () => {
		const h = await setup();
		const run = h.first;
		await addWaiting(h, run, "recon");
		await addWaiting(h, run, "web-1");
		await addWaiting(h, run, "auditor", "verifier");
		await assign(h, run, "recon", { verifier: "auditor" });
		const source = assignmentOwnedBy(h, run, "recon");
		expect(
			(
				await h.use(run, "recon", "swarm_submit_artifact", {
					assignment_id: source.id,
					summary: "v1",
					conclusion: "结论",
					evidence_refs: EVIDENCE,
				})
			).isError,
		).toBe(false);
		const artifact = h.board(run).artifacts[0];
		if (!artifact) throw new Error("Missing artifact");
		await h.settle(run, "recon");
		await h.settle(run, "auditor");

		const promptsBefore = h.session(run, "web-1").prompts.length;
		const result = await h.use(run, "web-1", "swarm_derive_assignment", {
			source_artifact_id: artifact.id,
			title: "另一执行者的派生",
			objective: "独立跟进",
		});
		expect(result.isError).toBe(false);
		const child = h.board(run).assignments.find((item) => item.title === "另一执行者的派生");
		if (!child) throw new Error("Missing derived assignment");
		expect(child).toMatchObject({
			ownerMemberId: h.member(run, "web-1").id,
			ownerName: "web-1",
			verifierMemberId: h.member(run, "auditor").id,
			verifierName: "auditor",
			sourceArtifactId: artifact.id,
		});
		expect(h.session(run, "web-1").prompts.length).toBeGreaterThan(promptsBefore);
		expect(h.session(run, "web-1").prompts.at(-1)).toContain("【派生分工");
		expect(h.session(run, "recon").prompts.at(-1)).not.toContain("【派生分工");
	});

	test("a verifier-derived assignment belongs to the source artifact author and reuses the source verifier", async () => {
		const h = await setup();
		const run = h.first;
		await addWaiting(h, run, "recon");
		await addWaiting(h, run, "auditor", "verifier");
		const object = objectNamed(h, run, "10.0.0.5");
		const tools = h.tools(run);
		await call(toolNamed(tools, "swarm_assign"), {
			title: "登录面",
			objective: "验证认证边界",
			owner: "recon",
			verifier: "auditor",
			object_id: object.id,
			target: "10.0.0.5",
			kind: "audit",
			scope_rules: "不修改数据",
			criteria: ["提供响应"],
		});
		const source = h.board(run).assignments[0];
		if (!source) throw new Error("Missing source assignment");
		expect(
			(
				await h.use(run, "recon", "swarm_submit_artifact", {
					assignment_id: source.id,
					summary: "v1",
					conclusion: "结论",
					evidence_refs: EVIDENCE,
				})
			).isError,
		).toBe(false);
		const artifact = h.board(run).artifacts[0];
		if (!artifact) throw new Error("Missing artifact");
		await h.settle(run, "recon");
		await h.settle(run, "auditor");

		const promptsBefore = h.session(run, "recon").prompts.length;
		const viaArtifact = await h.use(run, "auditor", "swarm_derive_assignment", {
			source_artifact_id: artifact.id,
			title: "验证延伸",
			objective: "补充验证",
		});
		expect(viaArtifact.isError).toBe(false);
		const childArtifact = h.board(run).assignments.find((item) => item.title === "验证延伸");
		if (!childArtifact) throw new Error("Missing derived assignment");
		expect(childArtifact).toMatchObject({
			ownerMemberId: h.member(run, "recon").id,
			ownerName: "recon",
			verifierMemberId: h.member(run, "auditor").id,
			verifierName: "auditor",
			objectId: object.id,
			target: "10.0.0.5",
			kind: "audit",
			scopeRules: "不修改数据",
			criteria: [],
			requiresReview: true,
			parallelIntents: false,
			sourceArtifactId: artifact.id,
			sourceReviewId: null,
		});
		const post1 = h.posts(run).find((post) => post.kind === "assignment" && post.assignmentId === childArtifact.id);
		if (!post1) throw new Error("Missing derived post");
		expect(post1).toMatchObject({ authorName: "auditor", authorRole: "verifier" });
		expect(post1.body).toContain(`派生自成果 ${artifact.id}`);
		expect(post1.body).toContain("@recon 请开始执行该派生分工。");
		expect(h.session(run, "recon").prompts.length).toBeGreaterThan(promptsBefore);
		expect(h.session(run, "recon").prompts.at(-1)).toContain("【派生分工");
		expect(h.deliveries(run, "auditor").filter((delivery) => delivery.postId === post1.id)).toEqual([]);
		await h.settle(run, "recon");

		expect(
			(
				await h.use(run, "auditor", "swarm_submit_review", {
					artifact_id: artifact.id,
					verdict: "approved",
					summary: "一致",
					checked_evidence: EVIDENCE,
				})
			).isError,
		).toBe(false);
		const review = h.board(run).reviews[0];
		if (!review) throw new Error("Missing review");
		const reviewResult = await h.use(run, "auditor", "swarm_derive_assignment", {
			source_review_id: review.id,
			title: "复核延伸",
			objective: "补测边界",
		});
		expect(reviewResult.isError).toBe(false);
		const childReview = h.board(run).assignments.find((item) => item.title === "复核延伸");
		if (!childReview) throw new Error("Missing review-derived assignment");
		expect(childReview).toMatchObject({
			ownerMemberId: h.member(run, "recon").id,
			ownerName: "recon",
			verifierMemberId: h.member(run, "auditor").id,
			verifierName: "auditor",
			objectId: object.id,
			target: "10.0.0.5",
			kind: "audit",
			criteria: [],
			sourceArtifactId: null,
			sourceReviewId: review.id,
		});
		const post2 = h.posts(run).find((post) => post.kind === "assignment" && post.assignmentId === childReview.id);
		expect(post2?.body).toContain(`派生自复核 ${review.id}`);
		await h.settle(run, "recon");

		// Removing the source author leaves the verifier nothing to derive to.
		const removed = await call(toolNamed(tools, "swarm_remove_member"), { member: "recon", reason: "测试" });
		expect(removed.isError).toBe(false);
		expect(
			await h.use(run, "auditor", "swarm_derive_assignment", {
				source_artifact_id: artifact.id,
				title: "无作者",
				objective: "o",
			}),
		).toEqual({
			text: "派生分工失败：来源成果作者 @recon 不是活跃执行者，不能作为派生分工负责人",
			isError: true,
		});
	});

	test("a verifier-derived assignment falls back to the deriving verifier when the source had none", async () => {
		const h = await setup();
		const run = h.first;
		await addWaiting(h, run, "recon");
		await addWaiting(h, run, "auditor", "verifier");
		const tools = h.tools(run);
		const assigned = await call(toolNamed(tools, "swarm_assign"), {
			title: "无验证者分工",
			objective: "产出证据",
			owner: "recon",
			requires_review: true,
			target: "10.0.0.5",
		});
		expect(assigned.isError).toBe(false);
		const source = h.board(run).assignments[0];
		if (!source) throw new Error("Missing source assignment");
		expect(source.verifierMemberId).toBeNull();
		expect(
			(
				await h.use(run, "recon", "swarm_submit_artifact", {
					assignment_id: source.id,
					summary: "s",
					conclusion: "c",
					evidence_refs: [],
				})
			).isError,
		).toBe(false);
		const artifact = h.board(run).artifacts[0];
		if (!artifact) throw new Error("Missing artifact");
		await h.settle(run, "recon");
		const viaVerifier = await h.use(run, "auditor", "swarm_derive_assignment", {
			source_artifact_id: artifact.id,
			title: "补验证",
			objective: "补充证据",
		});
		expect(viaVerifier.isError).toBe(false);
		const child = h.board(run).assignments.find((item) => item.title === "补验证");
		if (!child) throw new Error("Missing derived assignment");
		expect(child).toMatchObject({
			ownerMemberId: h.member(run, "recon").id,
			ownerName: "recon",
			verifierMemberId: h.member(run, "auditor").id,
			verifierName: "auditor",
			requiresReview: true,
		});
	});
});

describe("resource lock lifecycle, workspace snapshots, session forks, board folding, and stall monitor", () => {
	test("exclusive resources bind to assignmentId, transfer on owner reassignment, and release on cancellation or settlement", async () => {
		const h = await setup();
		const run = h.first;
		await addWaiting(h, run, "recon");
		await addWaiting(h, run, "web-1");
		await addWaiting(h, run, "auditor", "verifier");
		const tools = h.tools(run);

		await assign(h, run, "recon", { verifier: "auditor", title: "锁测试一", resources: ["account:admin"] });
		const first = assignmentOwnedBy(h, run, "recon");
		expect(h.internals.store.listResourceLocks(run.engineId)).toMatchObject([
			{ resourceKey: "account:admin", ownerName: "recon", assignmentId: first.id },
		]);

		// Reassigning transfers the assignment's lock to the new owner.
		await h.settle(run, "recon");
		await call(toolNamed(tools, "swarm_update_assignment"), { assignment_id: first.id, owner: "web-1" });
		await drain();
		expect(h.internals.store.listResourceLocks(run.engineId)).toMatchObject([
			{ resourceKey: "account:admin", ownerName: "web-1", assignmentId: first.id },
		]);
		await h.settle(run, "web-1");

		// Cancelling releases the assignment's lock automatically.
		await call(toolNamed(tools, "swarm_update_assignment"), { assignment_id: first.id, cancel_reason: "取消测试" });
		expect(h.internals.store.listResourceLocks(run.engineId)).toEqual([]);

		// Approving an assignment also releases its exclusive lock.
		await assign(h, run, "recon", { verifier: "auditor", title: "锁测试二", resources: ["device:pixel"] });
		const second = assignmentOwnedBy(h, run, "recon");
		expect(h.internals.store.listResourceLocks(run.engineId)).toMatchObject([
			{ resourceKey: "device:pixel", ownerName: "recon", assignmentId: second.id },
		]);
		await h.use(run, "recon", "swarm_submit_artifact", {
			assignment_id: second.id,
			summary: "已完成",
			conclusion: "结论",
			evidence_refs: EVIDENCE,
		});
		const art = h.board(run).artifacts[0];
		if (!art) throw new Error("Missing artifact");
		await h.settle(run, "recon");
		await h.use(run, "auditor", "swarm_submit_review", {
			artifact_id: art.id,
			verdict: "approved",
			summary: "复核通过",
			checked_evidence: EVIDENCE,
		});
		expect(h.internals.store.listResourceLocks(run.engineId)).toEqual([]);
	});

	test("workspace_source snapshots a project-relative source tree into engine-isolated directories, and deleting the engine cleans them up", async () => {
		const h = await setup();
		const run = h.first;
		const engineSeg = engineWorkspaceSegment(run.engineId);
		const srcDir = join(h.dir, "src-app", "sub");
		mkdirSync(srcDir, { recursive: true });
		writeFileSync(join(srcDir, "auth.ts"), "export const ok = true;\n");

		// Path traversal outside project root is rejected before creating any member.
		const badSource = await call(toolNamed(h.tools(run), "swarm_add_member"), {
			name: "bad",
			role: "executor",
			workspace_source: "../outside",
			brief: "越界测试",
		});
		expect(badSource.isError).toBe(true);
		expect(h.board(run).members.map((m) => m.name)).toEqual(["coordinator"]);

		const added = await call(toolNamed(h.tools(run), "swarm_add_member"), {
			name: "patcher",
			role: "executor",
			workspace_source: "src-app",
			brief: "独立修改副本。",
		});
		await drain();
		expect(added.isError).toBe(false);
		const copiedFile = join(h.dir, "engines", engineSeg, "members", "patcher", "sub", "auth.ts");
		expect(existsSync(copiedFile)).toBe(true);
		expect(readFileSync(copiedFile, "utf-8")).toBe("export const ok = true;\n");
		expect(h.posts(run)[0]?.body).toContain("已拷贝基准源码 src-app");

		await h.settle(run, "patcher");
		await h.manager.deleteEngine(run.engineId);
		expect(existsSync(join(h.dir, "engines", engineSeg))).toBe(false);
		// Original project source stays untouched.
		expect(existsSync(join(srcDir, "auth.ts"))).toBe(true);
	});

	test("fork_from passes the existing member's session id on first wake only, and rejects invalid fork sources", async () => {
		const h = await setup();
		const run = h.first;
		const tools = h.tools(run);

		// Cannot fork from coordinator or non-existent member.
		expect(
			(
				await call(toolNamed(tools, "swarm_add_member"), {
					name: "f0",
					role: "executor",
					fork_from: "coordinator",
					brief: "b",
				})
			).isError,
		).toBe(true);

		await addWaiting(h, run, "explorer");
		const explorerSessionId = h.member(run, "explorer").sessionId;
		expect(explorerSessionId).toBeTruthy();

		const forked = await call(toolNamed(tools, "swarm_add_member"), {
			name: "branch-1",
			role: "executor",
			fork_from: "explorer",
			brief: "沿用鉴权探索上下文继续排查 SQLi。",
		});
		await drain();
		expect(forked.isError).toBe(false);
		expect(h.posts(run).at(-1)?.body).toContain("继承 @explorer 会话上下文");
		const firstAsk = h.asks.find((ask) => ask.taskTitle === "@branch-1");
		expect(firstAsk).toMatchObject({
			reopen: false,
			memberSessionId: null,
			forkFromSessionId: explorerSessionId,
		});

		// Subsequent wakes reopen branch-1's own session without re-forking.
		await h.settle(run, "branch-1");
		await h.post(run, "@branch-1 补充检查报错回显。");
		const secondAsk = [...h.asks].reverse().find((ask) => ask.taskTitle === "@branch-1");
		expect(secondAsk?.reopen).toBe(true);
		expect(secondAsk?.forkFromSessionId).toBeUndefined();
	});

	test("swarm_read_board folds settled assignments once total assignments exceed 12 unless include_settled is true", async () => {
		const h = await setup();
		const run = h.first;
		await addWaiting(h, run, "recon");
		for (let i = 1; i <= 13; i += 1) {
			await assign(h, run, "recon", { title: `事项-${i}`, requiresReview: false });
			const current = h.board(run).assignments.find((a) => a.title === `事项-${i}`);
			if (!current) throw new Error("Missing assignment");
			if (i <= 12) {
				await h.use(run, "recon", "swarm_submit_artifact", {
					assignment_id: current.id,
					summary: `完成 ${i}`,
					conclusion: `无问题 ${i}`,
					evidence_refs: [],
				});
			}
			await h.settle(run, "recon");
		}
		const compact = await h.use(run, "recon", "swarm_read_board", {});
		expect(compact.text).toContain("事项-13");
		expect(compact.text).toContain("已折叠已结案 12 项");
		expect(compact.text).not.toContain("负责人：@recon，目标：全局，免复核，最新成果");

		const expanded = await h.use(run, "recon", "swarm_read_board", { include_settled: true });
		expect(expanded.text).toContain("事项-1」负责人：@recon");
		expect(expanded.text).not.toContain("已折叠已结案 12 项");
	});

	test("stall monitor wakes the coordinator when a working member produces no board output past the heartbeat threshold", async () => {
		const h = await setup();
		const run = h.first;
		await addMember(h, run, "recon");
		// End coordinator's opening quiet nudge so we can observe the stall wake cleanly.
		await h.endTurn(run);
		const promptsBefore = run.coordinator.prompts.length;

		// Before threshold: no stall notice.
		h.internals.checkStalledMembers(Date.now() + MEMBER_STALL_HEARTBEAT_MS - 1_000);
		await drain();
		expect(h.posts(run).some((p) => p.body.includes("成员长耗时停滞提醒"))).toBe(false);

		// Past threshold: one system notice wakes coordinator, and repeating right away is throttled.
		const triggerAt = Date.now() + MEMBER_STALL_HEARTBEAT_MS + 5_000;
		h.internals.checkStalledMembers(triggerAt);
		await drain();
		const stallPosts = h.posts(run).filter((p) => p.body.includes("成员长耗时停滞提醒"));
		expect(stallPosts).toHaveLength(1);
		expect(stallPosts[0]?.body).toContain("@recon");
		expect(run.coordinator.prompts.length).toBe(promptsBefore + 1);
		expect(run.coordinator.prompts.at(-1)).toContain("【成员长耗时停滞提醒】");

		h.internals.checkStalledMembers(triggerAt + 60_000);
		await drain();
		expect(h.posts(run).filter((p) => p.body.includes("成员长耗时停滞提醒"))).toHaveLength(1);
	});

	test("member limit counts active members only, so removed members can be replaced in long-running engines", async () => {
		const h = await setup();
		const run = h.first;
		const tools = h.tools(run);
		// Coordinator occupies 1 active slot; add 31 executors to reach 32 active members.
		for (let i = 1; i <= 31; i += 1) {
			const res = await addMember(h, run, `worker-${i}`);
			expect(res.isError).toBe(false);
		}
		const overflow = await addMember(h, run, "worker-32");
		expect(overflow.isError).toBe(true);
		expect(overflow.text).toContain("活跃成员数量已达上限（32）");

		const batchOverflow = await call(toolNamed(tools, "swarm_spawn_group"), {
			members: [{ name: "batch-1" }],
			brief: "超限批次",
		});
		expect(batchOverflow.isError).toBe(true);
		expect(batchOverflow.text).toContain("活跃成员数量将超过上限（上限 32，当前活跃 32，本次新增 1）");

		// Removing one member frees an active slot, even though total historical rows > 32.
		const removed = await call(toolNamed(tools, "swarm_remove_member"), {
			member: "worker-1",
			reason: "轮换干净上下文",
		});
		expect(removed.isError).toBe(false);

		const replacement = await addMember(h, run, "worker-32");
		expect(replacement.isError).toBe(false);
		expect(h.board(run).members.length).toBe(33);
		expect(h.board(run).members.filter((m) => m.status !== "removed")).toHaveLength(32);
	});
});

describe("multi-hive partitioning", () => {
	async function runTool(h: Harness, run: Run, name: string, params: Record<string, unknown> = {}): Promise<ToolCall> {
		const result = await call(toolNamed(h.tools(run), name), params);
		await drain();
		return result;
	}

	async function hiveSetup(overrides: Partial<SentinelEngineCreateInput> = {}): Promise<Harness> {
		return setup({
			input: {
				kind: "team",
				brief: "多蜂巢任务说明",
				reportTemplateId: undefined,
				verifiersEnabled: true,
				capabilities: { hives: true, localBoard: false },
				...overrides,
			},
		});
	}

	async function createHive(h: Harness, run: Run, name: string, description?: string): Promise<void> {
		const result = await runTool(h, run, "swarm_hive_create", { name, ...(description ? { description } : {}) });
		expect(result.isError).toBe(false);
	}

	async function setHiveGoal(
		h: Harness,
		run: Run,
		hive: string,
		options: { objective?: string; criteria?: string[] } = {},
	): Promise<ToolCall> {
		return runTool(h, run, "swarm_goal_set", {
			hive,
			objective: options.objective ?? `完成 ${hive} 蜂巢的全部要求`,
			criteria: options.criteria ?? [`提供 ${hive} 的原始证据`],
		});
	}

	async function completeHiveGoal(h: Harness, run: Run, hive: string): Promise<ToolCall> {
		const row = h.board(run).hives?.find((item) => item.name === hive || item.handle === hive || item.id === hive);
		const goal = row?.goal;
		if (!goal) throw new Error(`Missing goal for hive ${hive}`);
		return runTool(h, run, "swarm_goal_complete", {
			hive,
			goal_id: goal.id,
			summary: `${hive} 已全部完成`,
			evidence: [`/work/evidence/${hive}.md`],
			criteria: goal.criteria.map((criterion) => ({ criterion, met: true, evidence: `证据-${hive}` })),
		});
	}

	async function addHiveWaiting(
		h: Harness,
		run: Run,
		hive: string,
		name: string,
		role: "executor" | "verifier" = "executor",
	): Promise<void> {
		const added = await runTool(h, run, "swarm_add_member", {
			hive,
			name,
			role,
			brief: `${name} 负责 ${hive} 蜂巢的任务。`,
		});
		expect(added.isError).toBe(false);
		await h.settle(run, name);
	}

	test("a hive-enabled run starts with hive guidance and gates writes until a hive exists", async () => {
		const h = await hiveSetup();
		const run = h.first;
		const engine = h.board(run);
		expect(engine.capabilities).toMatchObject({ hives: true });
		expect(engine.hives).toEqual([]);
		expect(engine.goal).toBeNull();
		expect(run.coordinator.prompts[0]).toContain("已开启多蜂巢分区");
		expect(run.coordinator.prompts[0]).toContain("swarm_hive_create");
		expect(run.coordinator.prompts[0]).toContain('swarm_goal_set（hive="蜂巢名"）');

		const toolNames = h.tools(run).map((tool) => tool.name);
		expect(toolNames).toEqual(expect.arrayContaining(["swarm_hive_create", "swarm_hive_close"]));
		expect(await runTool(h, run, "swarm_post", { body: "还没有蜂巢" })).toEqual({
			text: "黑板发帖失败：尚未创建任何蜂巢：请先调用 swarm_hive_create 创建蜂巢分区",
			isError: true,
		});
		expect(await runTool(h, run, "swarm_goal_set", { objective: "o", criteria: ["c"] })).toEqual({
			text: "设定 Goal 失败：尚未创建任何蜂巢：请先调用 swarm_hive_create 创建蜂巢分区",
			isError: true,
		});

		await createHive(h, run, "web", "主站");
		expect(h.board(run).hives).toMatchObject([{ name: "web", handle: "web", status: "open", goal: null }]);
		expect(await runTool(h, run, "swarm_hive_create", { name: "WEB" })).toEqual({
			text: "创建蜂巢失败：已存在同名蜂巢「web」",
			isError: true,
		});

		// With exactly one hive, omitting hive selects it; the engine-level Goal stays null.
		const goal = await setHiveGoal(h, run, "web");
		expect(goal.isError).toBe(false);
		expect(h.board(run).goal).toBeNull();
		expect(h.board(run).hives?.[0]?.goal?.objective).toBe("完成 web 蜂巢的全部要求");
		const posted = await runTool(h, run, "swarm_post", { body: "单巢自动落位" });
		expect(posted.isError).toBe(false);
		const hivePost = h.posts(run).find((post) => post.body === "单巢自动落位");
		expect(hivePost?.hiveId).toBe(h.board(run).hives?.[0]?.id);
	});

	test("hive isolation covers members, assignments, posts, objects and member board reads", async () => {
		const h = await hiveSetup();
		const run = h.first;
		await createHive(h, run, "web");
		await createHive(h, run, "pwn");
		const web = h.board(run).hives?.find((hive) => hive.name === "web");
		const pwn = h.board(run).hives?.find((hive) => hive.name === "pwn");
		if (!web || !pwn) throw new Error("Missing hives");
		expect((await setHiveGoal(h, run, "web")).isError).toBe(false);

		await addHiveWaiting(h, run, "web", "web1");
		await addHiveWaiting(h, run, "web", "webcheck", "verifier");
		await addHiveWaiting(h, run, "pwn", "pwn1");
		await addHiveWaiting(h, run, "pwn", "pwncheck", "verifier");
		const engine = h.board(run);
		expect(engine.members.find((member) => member.name === "web1")?.hiveId).toBe(web.id);
		expect(engine.members.find((member) => member.name === "pwn1")?.hiveId).toBe(pwn.id);
		expect(engine.members.find((member) => member.role === "coordinator")?.hiveId ?? null).toBeNull();
		const web1Ask = [...h.asks].reverse().find((ask) => ask.taskTitle === "@web1");
		expect(web1Ask?.appendPrompt).toContain("蜂巢隔离：你属于蜂巢「web」");

		expect((await runTool(h, run, "swarm_object", { action: "add", label: "web-portal", hive: "web" })).isError).toBe(
			false,
		);
		expect((await runTool(h, run, "swarm_object", { action: "add", label: "pwn-binary", hive: "pwn" })).isError).toBe(
			false,
		);
		const objects = h.board(run).objects;
		expect(objects.find((object) => object.label === "web-portal")?.hiveId).toBe(web.id);
		const pwnObject = objects.find((object) => object.label === "pwn-binary");
		expect(pwnObject?.hiveId).toBe(pwn.id);
		if (!pwnObject) throw new Error("Missing pwn object");

		const assigned = await runTool(h, run, "swarm_assign", {
			hive: "web",
			title: "Web 入口排查",
			objective: "检查登录口",
			owner: "web1",
			criteria: ["提供证据"],
			requires_review: false,
		});
		expect(assigned.isError).toBe(false);
		await h.settle(run, "web1");
		const webAssignment = h.board(run).assignments.find((assignment) => assignment.title === "Web 入口排查");
		if (!webAssignment) throw new Error("Missing web assignment");
		expect(webAssignment.hiveId).toBe(web.id);
		expect(h.posts(run).find((post) => post.assignmentId === webAssignment.id)?.hiveId).toBe(web.id);

		// Cross-hive owner, verifier, object and hive-less writes are refused.
		const crossOwner = await runTool(h, run, "swarm_assign", {
			hive: "web",
			title: "越权负责人",
			objective: "o",
			owner: "pwn1",
			criteria: ["c"],
			requires_review: false,
		});
		expect(crossOwner.isError).toBe(true);
		expect(crossOwner.text).toContain("负责人 @pwn1 不在当前蜂巢「web」，不能跨巢分工");
		const crossVerifier = await runTool(h, run, "swarm_assign", {
			hive: "web",
			title: "越权验证者",
			objective: "o",
			owner: "web1",
			verifier: "pwncheck",
			criteria: ["c"],
		});
		expect(crossVerifier.isError).toBe(true);
		expect(crossVerifier.text).toContain("验证者 @pwncheck 不在当前蜂巢「web」，不能跨巢复核");
		const crossObject = await runTool(h, run, "swarm_assign", {
			hive: "web",
			title: "越权对象",
			objective: "o",
			owner: "web1",
			object_id: pwnObject.id,
			criteria: ["c"],
			requires_review: false,
		});
		expect(crossObject.isError).toBe(true);
		expect(crossObject.text).toContain(`对象 ${pwnObject.id} 不属于当前蜂巢「web」，不能跨巢使用`);
		expect(await runTool(h, run, "swarm_post", { body: "未指定蜂巢" })).toEqual({
			text: "黑板发帖失败：当前有 2 个蜂巢（web、pwn），请通过 hive 参数指定要操作的蜂巢",
			isError: true,
		});

		// Members never see hive or goal tools, and only read their own hive.
		const memberToolNames = h.asks.at(-1)?.memberTools.map((tool) => tool.name) ?? [];
		expect(memberToolNames).not.toContain("swarm_hive_create");
		expect(memberToolNames).not.toContain("swarm_goal_set");
		await runTool(h, run, "swarm_post", { hive: "web", body: "web 专属内容" });
		await runTool(h, run, "swarm_post", { hive: "pwn", body: "pwn 专属内容" });
		const webRead = await h.use(run, "web1", "swarm_read_board", {});
		expect(webRead.isError).toBe(false);
		expect(webRead.text).toContain("【当前蜂巢】web");
		expect(webRead.text).toContain("web 专属内容");
		expect(webRead.text).toContain("Web 入口排查");
		expect(webRead.text).not.toContain("pwn 专属内容");
		expect(webRead.text).not.toContain("pwn-binary");
		expect(webRead.text).not.toContain("完成 web 蜂巢的全部要求");
		const pwnRead = await h.use(run, "pwn1", "swarm_read_board", {});
		expect(pwnRead.text).toContain("pwn 专属内容");
		expect(pwnRead.text).not.toContain("web 专属内容");
		expect(pwnRead.text).not.toContain("Web 入口排查");
		const crossRead = await h.use(run, "pwn1", "swarm_read_board", { assignment_id: webAssignment.id });
		expect(crossRead.text).toBe(`分工 ${webAssignment.id} 不存在。`);

		// Cross-hive mentions do not resolve or notify, while @all stays inside the hive.
		const crossMention = await runTool(h, run, "swarm_post", {
			hive: "web",
			body: "@pwn1 来看一下",
			mentions: ["pwn1"],
		});
		expect(crossMention.isError).toBe(false);
		const crossPost = h.posts(run).at(-1);
		expect(crossPost).toMatchObject({ hiveId: web.id, mentions: [] });
		expect(h.deliveries(run, "pwn1").some((delivery) => delivery.postId === crossPost?.id)).toBe(false);
		const broadcast = await runTool(h, run, "swarm_post", { hive: "web", body: "@all 本巢集合" });
		expect(broadcast.isError).toBe(false);
		const broadcastPost = h.posts(run).at(-1);
		const notified = h.internals.store
			.listEngineDeliveries(run.engineId)
			.filter((delivery) => delivery.postId === broadcastPost?.id)
			.map((delivery) => h.board(run).members.find((member) => member.id === delivery.recipientMemberId)?.name)
			.sort();
		expect(notified).toEqual(["web1", "webcheck"]);

		// A member post is written inside its own hive.
		const memberPost = await h.use(run, "web1", "swarm_post", { body: "web1 的进展" });
		expect(memberPost.isError).toBe(false);
		expect(h.posts(run).at(-1)).toMatchObject({ authorName: "web1", hiveId: web.id });
		await h.settle(run, "web1");

		// Coordinator reads: overview, single hive and auto-locate by assignment id.
		const overview = await runTool(h, run, "swarm_read_board", {});
		expect(overview.text).toContain("【蜂巢总览】");
		expect(overview.text).toContain("「web」");
		expect(overview.text).toContain("「pwn」");
		const webBoard = await runTool(h, run, "swarm_read_board", { hive: "web" });
		expect(webBoard.text).toContain(`【当前蜂巢】web（${web.id}）`);
		expect(webBoard.text).toContain("完成 web 蜂巢的全部要求");
		expect(webBoard.text).toContain("web 专属内容");
		expect(webBoard.text).not.toContain("pwn 专属内容");
		const detail = await runTool(h, run, "swarm_read_board", { assignment_id: webAssignment.id });
		expect(detail.text).toContain(`【分工 ${webAssignment.id}】「Web 入口排查」`);
		expect(detail.text).toContain("检查登录口");
		expect(detail.text).not.toContain("pwn 专属内容");
		expect(await runTool(h, run, "swarm_read_board", { hive: "nope" })).toEqual({
			text: "读板失败：蜂巢「nope」不存在；现有蜂巢：web、pwn",
			isError: false,
		});
	});

	test("each hive owns its Goal; closing requires settled work and closed hives reject writes; finish needs every hive closed", async () => {
		const h = await hiveSetup();
		const run = h.first;
		await createHive(h, run, "web");
		await createHive(h, run, "pwn");
		await addHiveWaiting(h, run, "web", "web1");
		await addHiveWaiting(h, run, "pwn", "pwn1");

		expect(await runTool(h, run, "swarm_hive_close", { hive: "nope" })).toEqual({
			text: "结案蜂巢失败：蜂巢「nope」不存在",
			isError: true,
		});
		const noGoal = await runTool(h, run, "swarm_hive_close", { hive: "web" });
		expect(noGoal.isError).toBe(true);
		expect(noGoal.text).toContain('蜂巢「web」还没有 Goal：请先调用 swarm_goal_set（hive="web"）设定 Goal');

		expect((await setHiveGoal(h, run, "web")).isError).toBe(false);
		expect((await setHiveGoal(h, run, "pwn")).isError).toBe(false);
		expect(await setHiveGoal(h, run, "web")).toEqual({
			text: "设定 Goal 失败：蜂巢「web」已有 Goal（进行中），不能重复设定或覆盖；请围绕现有 Goal 推进。",
			isError: true,
		});
		expect(h.board(run).goal).toBeNull();
		const goals = h.board(run).hives?.map((hive) => hive.goal?.id);
		expect(goals).toHaveLength(2);
		expect(goals?.[0]).not.toBe(goals?.[1]);
		const ambiguous = await runTool(h, run, "swarm_goal_progress", { done: [], todo: [] });
		expect(ambiguous.isError).toBe(true);
		expect(ambiguous.text).toContain("请通过 hive 参数指定要操作的蜂巢");

		const activeClose = await runTool(h, run, "swarm_hive_close", { hive: "web" });
		expect(activeClose.isError).toBe(true);
		expect(activeClose.text).toContain("蜂巢「web」的 Goal 尚未达成");

		expect(
			(
				await runTool(h, run, "swarm_assign", {
					hive: "web",
					title: "Web 入口排查",
					objective: "检查登录口",
					owner: "web1",
					criteria: ["提供证据"],
					requires_review: false,
				})
			).isError,
		).toBe(false);
		await h.settle(run, "web1");
		const assignment = h.board(run).assignments.find((item) => item.title === "Web 入口排查");
		if (!assignment) throw new Error("Missing assignment");
		expect((await completeHiveGoal(h, run, "web")).isError).toBe(false);
		expect((await completeHiveGoal(h, run, "pwn")).isError).toBe(false);
		expect(h.board(run).hives?.find((hive) => hive.name === "web")?.goal?.status).toBe("completed");
		expect(h.board(run).hives?.find((hive) => hive.name === "pwn")?.goal?.status).toBe("completed");

		const openWork = await runTool(h, run, "swarm_hive_close", { hive: "web" });
		expect(openWork.isError).toBe(true);
		expect(openWork.text).toContain("蜂巢「web」还有 1 项必需分工未结案");

		const submitted = await h.use(run, "web1", "swarm_submit_artifact", {
			assignment_id: assignment.id,
			summary: "已确认登录口",
			conclusion: "登录接口缺少限速",
			evidence_refs: [{ kind: "file", ref: "/work/evidence/web.txt", label: "响应样本" }],
		});
		expect(submitted.isError).toBe(false);
		const closedWeb = await runTool(h, run, "swarm_hive_close", { hive: "web", note: "Web 已交付" });
		expect(closedWeb.isError).toBe(false);
		expect(closedWeb.text).toContain("蜂巢");
		expect(closedWeb.text).toContain("已结案");
		expect(h.board(run).hives?.find((hive) => hive.name === "web")).toMatchObject({
			status: "closed",
			closeNote: "Web 已交付",
		});
		expect(h.posts(run).at(-1)).toMatchObject({ hiveId: h.board(run).hives?.[0]?.id, kind: "system" });

		for (const attempt of [
			await runTool(h, run, "swarm_post", { hive: "web", body: "结案后发帖" }),
			await runTool(h, run, "swarm_add_member", { hive: "web", name: "web2", role: "executor", brief: "b" }),
			await runTool(h, run, "swarm_object", { action: "add", hive: "web", label: "迟到对象" }),
			await runTool(h, run, "swarm_assign", {
				hive: "web",
				title: "迟到分工",
				objective: "o",
				owner: "web1",
				criteria: ["c"],
				requires_review: false,
			}),
			await h.use(run, "web1", "swarm_post", { body: "结案后成员发帖" }),
		]) {
			expect(attempt.isError).toBe(true);
			expect(attempt.text).toContain("蜂巢「web」已结案，不能再执行该操作");
		}
		expect(await runTool(h, run, "swarm_hive_close", { hive: "web" })).toEqual({
			text: "结案蜂巢失败：蜂巢「web」已结案",
			isError: true,
		});

		const finishEarly = await runTool(h, run, "swarm_finish", { report: "# 最终结论" });
		expect(finishEarly.isError).toBe(true);
		expect(finishEarly.text).toContain("还有 1 个蜂巢未结案（pwn）");
		expect((await runTool(h, run, "swarm_hive_close", { hive: "pwn", note: "PWN 完成" })).isError).toBe(false);
		const finished = await runTool(h, run, "swarm_finish", { report: "# 最终结论\n\n全部蜂巢结案。" });
		expect(finished).toEqual({ text: "已结束，最终结论已保存。", isError: false });
		expect(h.board(run).status).toBe("completed");
		expect(h.board(run).report).toBe("# 最终结论\n\n全部蜂巢结案。");
	});

	test("coordinator reads the overview, single hive and auto-located detail", async () => {
		const h = await hiveSetup();
		const run = h.first;
		await createHive(h, run, "web");
		await createHive(h, run, "pwn");
		await addHiveWaiting(h, run, "web", "web1");
		await setHiveGoal(h, run, "web", { objective: "Web 总目标" });
		await setHiveGoal(h, run, "pwn", { objective: "PWN 总目标" });
		await h.settle(run, "web1");

		const overview = await runTool(h, run, "swarm_read_board", {});
		expect(overview.text).toContain("【蜂巢总览】");
		expect(overview.text).toContain("Goal：进行中");
		expect(overview.text).toContain("目标：Web 总目标");
		expect(overview.text).toContain("目标：PWN 总目标");
		expect(overview.text).not.toContain("【当前蜂巢】");

		const one = await runTool(h, run, "swarm_read_board", { hive: "web" });
		expect(one.text).toContain("【当前蜂巢】web（");
		expect(one.text).toContain("目标：Web 总目标");
		expect(one.text).not.toContain("目标：PWN 总目标");
		expect(one.text).not.toContain("pwn1");
	});

	test("a run without hives rejects hive options at the port", async () => {
		const h = await setup();
		const run = h.first;
		const port = h.internals.coordinatorPort(run.entry);
		expect(await port.createHive({ name: "web" })).toEqual({
			error: "当前工程未开启多蜂巢分区，不能创建蜂巢",
		});
		expect(await port.closeHive({ hive: "web" })).toEqual({
			error: "当前工程未开启多蜂巢分区，不能结案蜂巢",
		});
		expect(await port.post({ body: "hello", hive: "web" })).toEqual({
			error: "当前工程未开启多蜂巢分区，不能使用 hive 参数",
		});
		expect(port.readBoard({ hive: "web" }).error).toBe("当前工程未开启多蜂巢分区，不能使用 hive 参数");
		expect(port.goalState?.("web")).toEqual({ goal: null, error: "当前工程未开启多蜂巢分区，不能使用 hive 参数" });
	});

	test("quiet checks auto-continue one hive at a time with per-hive rounds and progress", async () => {
		const h = await hiveSetup({ limits: { ...LIMITS, roundLimit: 10 } });
		const run = h.first;
		await createHive(h, run, "web");
		await createHive(h, run, "pwn");
		await setHiveGoal(h, run, "web");
		await setHiveGoal(h, run, "pwn");

		// Close the opening quiet nudge: the first hive starts its first automatic round.
		await h.endTurn(run);
		expect(run.coordinator.prompts.at(-1)).toContain("【Goal 自动续跑】[web] 第 1/10 轮");
		expect(run.coordinator.prompts.at(-1)).toContain("当前续跑范围：蜂巢「web」");
		expect(run.coordinator.prompts.at(-1)).toContain('hive="web"');
		expect(run.coordinator.prompts.at(-1)).toContain("swarm_hive_close");
		expect(h.board(run).hives?.find((hive) => hive.name === "web")?.goal).toMatchObject({
			roundsUsed: 1,
			noProgressStreak: 0,
		});
		expect(h.board(run).hives?.find((hive) => hive.name === "pwn")?.goal?.roundsUsed).toBe(0);

		// An empty round counts a strike on web, and the next check moves on to pwn.
		await h.endTurn(run);
		expect(run.coordinator.prompts.at(-1)).toContain("【Goal 自动续跑】[pwn] 第 1/10 轮");
		expect(h.board(run).hives?.find((hive) => hive.name === "web")?.goal).toMatchObject({
			roundsUsed: 1,
			noProgressStreak: 1,
		});
		expect(h.board(run).hives?.find((hive) => hive.name === "pwn")?.goal).toMatchObject({
			roundsUsed: 1,
			noProgressStreak: 0,
		});

		// New state in pwn resets its fuse and immediately starts its next round;
		// web stays stuck at its own strike count.
		expect((await runTool(h, run, "swarm_object", { action: "add", label: "pwn 材料", hive: "pwn" })).isError).toBe(
			false,
		);
		await h.endTurn(run);
		expect(run.coordinator.prompts.at(-1)).toContain("【Goal 自动续跑】[pwn] 第 2/10 轮");
		expect(h.board(run).hives?.find((hive) => hive.name === "pwn")?.goal).toMatchObject({
			roundsUsed: 2,
			noProgressStreak: 0,
		});
		expect(h.board(run).hives?.find((hive) => hive.name === "web")?.goal).toMatchObject({
			roundsUsed: 1,
			noProgressStreak: 2,
		});
	});

	test("a hive Goal that reaches the round limit pauses the run; operator resume resets it", async () => {
		const h = await hiveSetup({ limits: { ...LIMITS, roundLimit: 1 } });
		const run = h.first;
		await createHive(h, run, "web");
		await setHiveGoal(h, run, "web");

		await h.endTurn(run);
		expect(run.coordinator.prompts.at(-1)).toContain("【Goal 自动续跑】[web] 第 1/1 轮");
		expect(h.board(run).hives?.[0]?.goal?.roundsUsed).toBe(1);

		await h.endTurn(run);
		const paused = h.board(run);
		expect([paused.status, paused.pauseNote]).toEqual([
			"paused",
			"蜂巢 Goal 无法继续自动续跑，工程已暂停等待操作员：蜂巢「web」Goal 未达成且自动续跑已达上限（1/1 轮）",
		]);
		expect(paused.hives?.[0]?.goal).toMatchObject({
			status: "active",
			roundsUsed: 1,
			pauseReason: "limit",
		});

		h.attach(run);
		const resuming = h.manager.resumeEngine(run.engineId);
		await vi.waitFor(() => expect(run.coordinator.prompts).toHaveLength(1));
		expect(run.coordinator.prompts[0]).toContain("已开启多蜂巢分区");
		expect(run.coordinator.prompts[0]).toContain("仍有蜂巢 Goal 进行中：「web」（0/1 轮）");
		expect(run.coordinator.prompts[0]).toContain("全部蜂巢都结案后，再调用 swarm_finish");
		run.coordinator.finish();
		await resuming;
		await drain();
		const resumed = h.board(run);
		expect(resumed.status).toBe("running");
		expect(resumed.hives?.[0]?.goal).toMatchObject({
			status: "active",
			roundsUsed: 1,
			noProgressStreak: 0,
		});
		expect(resumed.hives?.[0]?.goal?.pauseReason).toBeUndefined();
	});
});

describe("multi-intent dispatch per assignment", () => {
	test("coordinator toggles parallel_intents and executor prompts, local_board hints, and claims follow it", async () => {
		vi.stubEnv("SENTINEL_SWARM_INTENT_PROMPT", "");
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH", "blocking");
		try {
			const h = await setup();
			const run = h.first;
			const brief = buildCoordinatorBrief(
				h.board(run),
				resolveDoctrines(h.dir, ["attack-defense-web"]),
				[],
				"initial",
			);
			expect(brief).toContain("多意图并发（explore_intents）默认关闭");
			expect(brief).toContain("parallel_intents: true");
			await addWaiting(h, run, "alice");
			await addWaiting(h, run, "bob");

			const plain = await call(toolNamed(h.tools(run), "swarm_assign"), {
				title: "常规综合排查",
				objective: "按顺序排查所有入口并提交结论",
				owner: "alice",
				requires_review: false,
			});
			expect(plain.isError).toBe(false);
			await drain();
			await h.settle(run, "alice");
			const plainAssignment = h.board(run).assignments.find((item) => item.title === "常规综合排查");
			if (!plainAssignment) throw new Error("missing plain assignment");
			expect(plainAssignment.parallelIntents).toBe(false);
			const aliceAwake = h.session(run, "alice").prompts.at(-1) ?? "";
			expect(aliceAwake).not.toContain("explore_intents");
			expect(aliceAwake).toContain("私有小黑板");

			const aliceIntents = await h.use(run, "alice", "local_board", {
				action: "upsert",
				items: [
					{ kind: "intent", key: "dir-a", content: "检查登录接口" },
					{ kind: "intent", key: "dir-b", content: "检查管理接口" },
				],
			});
			expect(aliceIntents.isError).toBe(false);
			const aliceFact = await h.use(run, "alice", "local_board", {
				action: "upsert",
				kind: "fact",
				key: "f1",
				content: "入口已确认",
			});
			expect(aliceFact.text).not.toContain("并发提示");
			expect(aliceFact.text).not.toContain("explore_intents");
			const aliceOptions = [...h.asks].reverse().find((ask) => ask.memberId === h.member(run, "alice").id);
			if (!aliceOptions?.intentDispatchPort) throw new Error("alice has no intent dispatch port");
			expect(aliceOptions.appendPrompt).not.toContain("explore_intents");
			const aliceRejected = await aliceOptions.intentDispatchPort.claimLocalBoardIntents({ maxCount: 2 });
			expect(aliceRejected.error).toContain("未开启多意图并发");

			const optIn = await call(toolNamed(h.tools(run), "swarm_assign"), {
				title: "只读多方向探测",
				objective: "对三个只读入口并行验证",
				owner: "bob",
				requires_review: false,
				parallel_intents: true,
			});
			expect(optIn.isError).toBe(false);
			await drain();
			const bobAssignment = h.board(run).assignments.find((item) => item.title === "只读多方向探测");
			if (!bobAssignment) throw new Error("missing opt-in assignment");
			expect(bobAssignment.parallelIntents).toBe(true);
			const bobAwake = h.session(run, "bob").prompts.at(-1) ?? "";
			expect(bobAwake).toContain("意图并发探索（explore_intents）— 本分工已开启多意图并发");
			expect(bobAwake).toContain("并发提示：当前分工已开启多意图并发");

			await h.use(run, "bob", "local_board", {
				action: "upsert",
				items: [
					{ kind: "intent", key: "dir-c", content: "验证入口 C" },
					{ kind: "intent", key: "dir-d", content: "验证入口 D" },
				],
			});
			const bobFact = await h.use(run, "bob", "local_board", {
				action: "upsert",
				kind: "fact",
				key: "f2",
				content: "响应一致",
			});
			expect(bobFact.text).toContain("并发提示：当前有 2 条未阻塞 open intent");
			expect(bobFact.text).toContain("本分工已开启多意图并发");
			const bobOptions = [...h.asks].reverse().find((ask) => ask.memberId === h.member(run, "bob").id);
			if (!bobOptions?.intentDispatchPort) throw new Error("bob has no intent dispatch port");
			const bobClaimed = await bobOptions.intentDispatchPort.claimLocalBoardIntents({ maxCount: 2 });
			expect(bobClaimed.error).toBeUndefined();
			expect(bobClaimed.claimed?.map((item) => item.key)).toEqual(["dir-c", "dir-d"]);

			// Coordinator switches an existing assignment on, then off, mid-run.
			await call(toolNamed(h.tools(run), "swarm_update_assignment"), {
				assignment_id: plainAssignment.id,
				parallel_intents: true,
			});
			await drain();
			await h.post(run, "@alice 继续排查");
			await drain();
			const aliceEnabledWake = h.session(run, "alice").prompts.at(-1) ?? "";
			expect(aliceEnabledWake).toContain("本分工已开启多意图并发");
			await h.settle(run, "alice");
			const aliceHint = await h.use(run, "alice", "local_board", {
				action: "upsert",
				kind: "fact",
				key: "f3",
				content: "继续写入",
			});
			expect(aliceHint.text).toContain("本分工已开启多意图并发");
			const aliceEnabledClaim = await aliceOptions.intentDispatchPort.claimLocalBoardIntents({ maxCount: 1 });
			expect(aliceEnabledClaim.error).toBeUndefined();
			expect(aliceEnabledClaim.claimed?.map((item) => item.key)).toEqual(["dir-a"]);
			await aliceOptions.intentDispatchPort.releaseLocalBoardIntentClaims({
				assignmentId: plainAssignment.id,
				intentKeys: ["dir-a"],
			});

			await call(toolNamed(h.tools(run), "swarm_update_assignment"), {
				assignment_id: plainAssignment.id,
				parallel_intents: false,
			});
			await drain();
			await h.post(run, "@alice 最后确认");
			await drain();
			const aliceDisabledWake = h.session(run, "alice").prompts.at(-1) ?? "";
			expect(aliceDisabledWake).not.toContain("explore_intents");
			const aliceDisabledClaim = await aliceOptions.intentDispatchPort.claimLocalBoardIntents({ maxCount: 1 });
			expect(aliceDisabledClaim.error).toContain("未开启多意图并发");
		} finally {
			vi.unstubAllEnvs();
		}
	});
});
