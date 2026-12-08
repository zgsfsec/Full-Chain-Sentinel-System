import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test, vi } from "vitest";
import { createHarness } from "../../coding-agent/test/suite/harness.ts";
import { blockGoal, completeGoal } from "../src/goal.ts";
import type { SentinelGoal, SentinelGoalUsage, SentinelSubagentRun } from "../src/protocol.ts";
import { SentinelRuntime } from "../src/sentinel-session.ts";
import { writeTestModel } from "./model-fixtures.ts";

interface ManagedGoal {
	goal: SentinelGoal;
	running: boolean;
	usage: SentinelGoalUsage;
	subagentIds: string[];
	roundUsageStart: SentinelGoalUsage;
	roundToolCalls: number;
	submitted: number;
	stutterStreak: number;
	notifiedStop?: string;
}

interface Managed {
	session: AgentSession;
	manager: SessionManager;
	goal: ManagedGoal;
}

interface RuntimeInternals {
	active: Managed;
	restoreGoal(managed: Managed): ManagedGoal;
	afterRoundSettled(managed: Managed, aborted: boolean): void;
	notifyGoal(managed: Managed, goal: ManagedGoal): void;
	ensureModelRuntime(): Promise<void>;
	syncMainModel(managed: Managed): Promise<void>;
	subagents: { list(sessionId: string, limit?: number): SentinelSubagentRun[]; count(sessionId: string): number };
}

const cleanups: (() => void)[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

async function createRuntime(onStateChange: () => void = () => {}) {
	const dir = mkdtempSync(join(tmpdir(), "sentinel-goal-lifecycle-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const cwd = join(dir, "work");
	mkdirSync(cwd);
	writeTestModel(dir, { baseUrl: "http://127.0.0.1:1/v1", apiKey: "test", modelId: "test" });
	const runtime = new SentinelRuntime({
		cwd,
		agentDir: dir,
		activeProject: { id: "p1", name: "Project", container: "test", cwd },
		hooks: {
			onSessionEvent: () => {},
			onStateChange,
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
	await runtime.newSession();
	runtime.setMode("auto");
	const internal = runtime as unknown as RuntimeInternals;
	const managed = internal.active;
	const original = managed.session.getSessionStats();
	let tokens = 0;
	vi.spyOn(managed.session, "getSessionStats").mockImplementation(() => ({
		...original,
		tokens: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, total: tokens },
	}));
	return {
		runtime,
		internal,
		managed,
		setTokens: (value: number) => {
			tokens = value;
		},
	};
}

async function setup() {
	const f = await createRuntime();
	const prompt = vi.spyOn(f.managed.session, "prompt").mockResolvedValue(undefined);
	const abort = vi.spyOn(f.managed.session, "abort").mockImplementation(async () => {
		f.internal.afterRoundSettled(f.managed, true);
	});
	await f.runtime.startGoal("Inspect original target", [], 3);
	return { ...f, prompt, abort };
}

test("starting a goal publishes it before its first round settles", async () => {
	const stateChanges = vi.fn();
	const f = await createRuntime(stateChanges);
	let finish: () => void = () => {};
	const round = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const prompt = vi.spyOn(f.managed.session, "prompt").mockImplementation(() => round);
	const before = stateChanges.mock.calls.length;
	const starting = f.runtime.startGoal("Long first round", [], 3);
	await vi.waitFor(() => expect(prompt).toHaveBeenCalled());
	// The run is still in flight: nothing after the start can have published it.
	expect(stateChanges.mock.calls.length).toBeGreaterThan(before);
	expect(f.runtime.snapshot().goal).toMatchObject({ status: "active", objective: "Long first round" });
	finish();
	await starting;
});

test("paused chat has a goal boundary and does not affect goal usage, subagents or running state", async () => {
	const f = await setup();
	f.setTokens(150);
	await f.runtime.pauseGoal();
	const round = structuredClone(f.managed.goal.goal.rounds[0]);
	const sends = vi.spyOn(f.managed.session, "sendCustomMessage");
	await f.runtime.prompt("Explain an unrelated topic");
	expect(sends).toHaveBeenCalledWith(
		expect.objectContaining({
			content: expect.stringContaining("按普通对话处理"),
			display: false,
		}),
		{ triggerTurn: false },
	);
	f.setTokens(500);
	vi.spyOn(f.internal.subagents, "list").mockReturnValue([
		{
			id: "unrelated",
			sessionId: "s1",
			task: "chat work",
			status: "done",
			turns: 4,
			startedAt: new Date(f.managed.goal.goal.endedAt! + 1).toISOString(),
		},
	]);
	vi.spyOn(f.managed.session, "isStreaming", "get").mockReturnValue(true);
	f.internal.afterRoundSettled(f.managed, false);
	expect(f.runtime.snapshot().goal).toMatchObject({ usage: { total: 150 }, running: false, subagent: { runs: 0 } });
	expect(f.managed.goal.goal.rounds[0]).toEqual(round);
});

test("resuming excludes ordinary chat usage and retains accounting after restore", async () => {
	const f = await setup();
	f.setTokens(150);
	await f.runtime.pauseGoal();
	f.setTokens(500);
	const sends = vi.spyOn(f.managed.session, "sendCustomMessage").mockResolvedValue(undefined);
	f.runtime.resumeGoal();
	expect(sends).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("持续目标续跑") }), {
		triggerTurn: true,
	});
	f.setTokens(550);
	await f.runtime.pauseGoal();
	expect(f.runtime.snapshot().goal?.usage.total).toBe(200);
	f.setTokens(900);
	f.managed.goal = f.internal.restoreGoal(f.managed);
	expect(f.runtime.snapshot().goal?.usage.total).toBe(200);
});

test("restore closes an interrupted round before chat or resume can modify it", async () => {
	const f = await setup();
	f.setTokens(150);
	f.managed.goal = f.internal.restoreGoal(f.managed);
	expect(f.managed.goal.goal).toMatchObject({ status: "paused", pauseReason: "interrupted" });
	expect(f.managed.goal.goal.rounds[0]).toMatchObject({
		outcome: "aborted",
		usage: { total: 150 },
		endedAt: expect.any(Number),
	});
	const round = structuredClone(f.managed.goal.goal.rounds[0]);
	await f.runtime.prompt("Unrelated question");
	f.setTokens(500);
	f.internal.afterRoundSettled(f.managed, false);
	expect(f.managed.goal.goal.rounds[0]).toEqual(round);
	vi.spyOn(f.managed.session, "sendCustomMessage").mockResolvedValue(undefined);
	f.runtime.resumeGoal();
	expect(f.managed.goal.goal.rounds.filter((item) => item.endedAt === undefined)).toHaveLength(1);
});

test("clearing or pausing an old goal never aborts ordinary conversation", async () => {
	const f = await setup();
	await f.runtime.pauseGoal();
	f.abort.mockClear();
	vi.spyOn(f.managed.session, "isStreaming", "get").mockReturnValue(true);
	await f.runtime.pauseGoal();
	await f.runtime.clearGoal();
	expect(f.abort).not.toHaveBeenCalled();
	expect(f.runtime.snapshot().goal).toBeNull();
});

test("clearing a running goal stops it without scheduling a continuation", async () => {
	const f = await setup();
	const sends = vi.spyOn(f.managed.session, "sendCustomMessage");
	await f.runtime.clearGoal();
	expect(f.abort).toHaveBeenCalledOnce();
	expect(sends.mock.calls.every(([, options]) => options?.triggerTurn === false)).toBe(true);
	expect(f.runtime.snapshot().goal).toBeNull();
});

test("manual compaction blocks start and resume without changing rounds or sending requests", async () => {
	const f = await setup();
	await f.runtime.pauseGoal();
	const before = structuredClone(f.managed.goal.goal);
	vi.spyOn(f.managed.session, "isCompacting", "get").mockReturnValue(true);
	const sends = vi.spyOn(f.managed.session, "sendCustomMessage");
	expect(() => f.runtime.resumeGoal()).toThrow("Agent 正在运行");
	await expect(f.runtime.startGoal("new", [], 3)).rejects.toThrow("Agent 正在运行");
	expect(f.managed.goal.goal).toEqual(before);
	expect(sends).not.toHaveBeenCalled();
});

test("pause and completion announce a terminal transition once despite later settle", async () => {
	const f = await setup();
	const sends = vi.spyOn(f.managed.session, "sendCustomMessage");
	await f.runtime.pauseGoal();
	expect(sends).toHaveBeenCalledTimes(1);
	f.internal.notifyGoal(f.managed, f.managed.goal);
	expect(sends).toHaveBeenCalledTimes(1);
	sends.mockResolvedValue(undefined);
	f.runtime.resumeGoal();
	sends.mockClear();
	f.managed.goal.goal = completeGoal(f.managed.goal.goal, {
		summary: "done",
		evidence: ["local output"],
		submitted: 0,
		findingsNote: "none",
		criteria: [],
		at: Date.now(),
	});
	f.internal.notifyGoal(f.managed, f.managed.goal);
	f.internal.afterRoundSettled(f.managed, false);
	expect(sends).toHaveBeenCalledTimes(1);
});

test("blocked goals retain their verdict and notify only once when the run settles", async () => {
	const f = await setup();
	const sends = vi.spyOn(f.managed.session, "sendCustomMessage");
	f.managed.goal.goal = blockGoal(f.managed.goal.goal, "no credentials", ["401"], 3, Date.now());
	f.internal.notifyGoal(f.managed, f.managed.goal);
	f.internal.afterRoundSettled(f.managed, false);
	expect(f.managed.goal.goal).toMatchObject({ status: "blocked", blocked: { reason: "no credentials" } });
	expect(sends).toHaveBeenCalledTimes(1);
});

test("subagent attribution survives pause, ordinary chat and later goal rounds", async () => {
	const f = await setup();
	let runs: SentinelSubagentRun[] = [
		{
			id: "goal-agent",
			sessionId: "s1",
			task: "goal work",
			status: "done",
			turns: 2,
			startedAt: new Date(f.managed.goal.goal.startedAt + 1).toISOString(),
		},
	];
	vi.spyOn(f.internal.subagents, "list").mockImplementation(() => runs);
	vi.spyOn(f.internal.subagents, "count").mockImplementation(() => runs.length);
	await f.runtime.pauseGoal();
	runs = [...runs, { ...runs[0], id: "chat-agent", turns: 7 }];
	expect(f.runtime.snapshot().goal?.subagent).toEqual({ runs: 1, turns: 2 });
	f.managed.goal = f.internal.restoreGoal(f.managed);
	expect(f.runtime.snapshot().goal?.subagent).toEqual({ runs: 1, turns: 2 });
});

test("failed continuation closes its round and a stale failure cannot pause another goal", async () => {
	const f = await setup();
	await f.runtime.pauseGoal();
	const sends = vi.spyOn(f.managed.session, "sendCustomMessage").mockImplementation(async (_message, options) => {
		if (options?.triggerTurn) throw new Error("offline startup failed");
	});
	f.runtime.resumeGoal();
	await Promise.resolve();
	await Promise.resolve();
	expect(f.managed.goal.goal).toMatchObject({
		status: "paused",
		pauseNote: expect.stringContaining("offline startup failed"),
	});
	expect(f.managed.goal.goal.rounds.at(-1)?.endedAt).toBeDefined();
	let rejectStart: (error: Error) => void = () => {};
	sends.mockImplementation(async (_message, options) => {
		if (options?.triggerTurn)
			await new Promise<void>((_resolve, reject) => {
				rejectStart = reject;
			});
	});
	f.runtime.resumeGoal();
	await f.runtime.clearGoal();
	await f.runtime.startGoal("Another goal", [], 3);
	rejectStart(new Error("stale startup"));
	await Promise.resolve();
	await Promise.resolve();
	expect(f.runtime.snapshot().goal).toMatchObject({ status: "active", objective: "Another goal" });
});

test("chat waits for an in-flight pause, while resume is refused until stop finishes", async () => {
	const f = await setup();
	let finish: () => void = () => {};
	const gate = new Promise<void>((resolve) => {
		finish = resolve;
	});
	f.abort.mockImplementation(async () => {
		await gate;
		f.internal.afterRoundSettled(f.managed, true);
	});
	f.prompt.mockClear();
	const pausing = f.runtime.pauseGoal();
	const chat = f.runtime.prompt("A new question after pause");
	expect(() => f.runtime.resumeGoal()).toThrow("Agent 正在运行");
	await Promise.resolve();
	expect(f.prompt).not.toHaveBeenCalled();
	finish();
	await Promise.all([pausing, chat]);
	expect(f.prompt).toHaveBeenCalledOnce();
	expect(f.managed.goal.goal.status).toBe("paused");
});

test("faux provider runs real tool and settle events across completion, chat, pause and resume", async () => {
	const f = await setup();
	await f.runtime.clearGoal();
	const originalSession = f.managed.session;
	const h = await createHarness({
		sessionManager: f.managed.manager,
		tools: originalSession.agent.state.tools.filter((tool) => tool.name.startsWith("goal_")),
	});
	cleanups.push(() => originalSession.dispose());
	cleanups.push(h.cleanup);
	f.managed.session = h.session;
	vi.spyOn(f.internal, "ensureModelRuntime").mockResolvedValue(undefined);
	vi.spyOn(f.internal, "syncMainModel").mockResolvedValue(undefined);
	h.session.subscribe((event) => {
		if (event.type === "tool_execution_start" && f.managed.goal?.running) f.managed.goal.roundToolCalls += 1;
		if (event.type === "agent_settled") f.internal.afterRoundSettled(f.managed, event.aborted);
	});
	h.setResponses([
		fauxAssistantMessage(fauxToolCall("goal_progress", { done: ["checked"], todo: ["verify"] }), {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage("initial round complete"),
		fauxAssistantMessage(
			fauxToolCall("goal_complete", {
				summary: "verified",
				evidence: ["local output"],
				findings: { submitted: 0, note: "no findings" },
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("goal completed"),
	]);
	await f.runtime.startGoal("Local verification", [], 1);
	expect(h.faux.state.callCount).toBe(4);
	expect(f.runtime.snapshot().goal).toMatchObject({ status: "completed", roundsUsed: 1, running: false });
	expect(f.managed.goal.goal.rounds.every((round) => round.endedAt !== undefined)).toBe(true);
	const usage = structuredClone(f.runtime.snapshot().goal?.usage);
	h.setResponses([fauxAssistantMessage("ordinary chat answer")]);
	await f.runtime.prompt("Unrelated chat");
	expect(f.runtime.snapshot().goal?.usage).toEqual(usage);
	expect(h.faux.state.callCount).toBe(5);
	await f.runtime.clearGoal();
	let started: () => void = () => {};
	const ready = new Promise<void>((resolve) => {
		started = resolve;
	});
	h.setResponses([
		async (_context, options) => {
			started();
			await new Promise<void>((resolve) => {
				if (options?.signal?.aborted) resolve();
				else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return fauxAssistantMessage("interrupted");
		},
	]);
	const running = f.runtime.startGoal("Pause verification", [], 1);
	await ready;
	await f.runtime.pauseGoal();
	await running;
	expect(f.runtime.snapshot().goal).toMatchObject({ status: "paused", running: false });
	h.setResponses([
		fauxAssistantMessage(
			fauxToolCall("goal_complete", {
				summary: "resumed",
				evidence: ["verified"],
				findings: { submitted: 0, note: "none" },
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("finished after resume"),
	]);
	const settled = h.session.waitForIdle;
	f.runtime.resumeGoal();
	await settled.call(h.session);
	expect(f.runtime.snapshot().goal).toMatchObject({ status: "completed", running: false });
	expect(f.managed.goal.goal.rounds.filter((round) => round.endedAt === undefined)).toHaveLength(0);
});
