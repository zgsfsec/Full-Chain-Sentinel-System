/**
 * The cross-task observer of one engineering run: the analysis is parsed
 * defensively, the advice reaches the commander or a running task, the operator
 * confirms what was held back, and the hourly budget bounds what the run spends
 * on the observer model.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { EngineStore } from "../src/engine-store.ts";
import {
	buildEngineSupervisorInput,
	EngineSupervisor,
	parseEngineSupervisorAnalysis,
} from "../src/engine-supervisor.ts";
import { addLibraryEntry, setLibraryRole } from "../src/model-library.ts";
import type {
	SentinelEngine,
	SentinelEngineLimits,
	SentinelEngineSupervision,
	SentinelEngineTask,
	SentinelSupervisorState,
	SentinelSupervisorView,
} from "../src/protocol.ts";
import { SUPERVISOR_DEFAULTS, writeSupervisorConfig } from "../src/supervisor-config.ts";

const limits: SentinelEngineLimits = {
	concurrency: 2,
	roundLimit: 3,
	tokenLimit: null,
	timeLimitMin: null,
	maxRetries: 1,
};

/** A task-level supervision view as the console would hand it to the observer. */
function taskView(taskId: string, state: Partial<SentinelSupervisorState> = {}): SentinelSupervisorView {
	return {
		sessionId: `session-${taskId}`,
		sessionPath: null,
		sessionName: `任务 ${taskId}`,
		projectId: "p1",
		projectName: "项目一",
		engineId: "engine-1",
		taskId,
		mode: "intervene",
		delivery: "auto",
		strategy: "steady",
		strategyCustomId: null,
		strategyName: "稳健交付",
		strategyInstructions: "",
		strategies: [{ strategy: "steady", customStrategyId: null, name: "稳健交付", instructions: "" }],
		strategyNote: "",
		status: "running",
		armedAt: 1,
		startedAt: 2,
		endedAt: null,
		model: null,
		state: {
			phase: "vuln_mapping",
			intent: "枚举接口",
			progress: "advancing",
			tested: [{ target: "/api/user", test: "sqli", result: "no-difference" }],
			deadEnds: ["/api/old"],
			newEvidence: [],
			openQuestions: [],
			nextCandidates: [],
			duplicateSignals: [],
			...state,
		},
		episodeCount: 1,
		callCount: 3,
		lastEpisodeAt: 3,
		lastCallAt: 4,
		usage: { input: 1, output: 1, total: 2 },
		lastError: null,
		running: false,
		pendingAdvice: null,
		recentCalls: [],
		logs: [],
	};
}

let root = "";
let agentDir = "";
let store: EngineStore;
let supervisor: EngineSupervisor;
let engine: SentinelEngine;
let taskOne: SentinelEngineTask;
let taskTwo: SentinelEngineTask;
let commanderNotes: string[];
let steered: { taskId: string; text: string }[];
let steerAnswers: Map<string, boolean>;
let modelCalls: number;
let reply: string;

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Store the supervision settings of the run and let the observer pick them up. */
function enableSupervision(overrides: Partial<SentinelEngineSupervision> = {}): void {
	const config: SentinelEngineSupervision = {
		enabled: true,
		mode: "intervene",
		delivery: "auto",
		strategies: [{ strategy: "steady", customStrategyId: null }],
		note: "关注重复劳动",
		...overrides,
	};
	store.setEngineSupervision(engine.id, config);
	const stored = store.getEngine(engine.id);
	if (!stored) throw new Error("工程不见了");
	supervisor.sync(stored);
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sentinel-engine-supervisor-"));
	agentDir = join(root, "agent");
	addLibraryEntry(agentDir, { name: "主模型", baseUrl: "http://main/v1", apiKey: "", modelId: "main-model" });
	const supervisorEntry = addLibraryEntry(agentDir, {
		name: "监督模型",
		baseUrl: "http://supervisor/v1",
		apiKey: "",
		modelId: "supervisor-model",
	});
	setLibraryRole(agentDir, "supervisor", supervisorEntry.id);
	store = new EngineStore(join(root, "engines.db"));
	engine = store.createEngine({
		projectId: "p1",
		projectName: "项目一",
		name: "第一批",
		targets: [{ target: "10.0.0.1" }],
		doctrines: ["standard"],
		limits,
		gateMode: "auto",
	});
	taskOne = store.createTask({
		engineId: engine.id,
		title: "10.0.0.1 Web 侦察",
		objective: "枚举接口",
		target: "10.0.0.1",
		workspace: "w1",
		roundLimit: 3,
		attempt: 1,
	});
	taskTwo = store.createTask({
		engineId: engine.id,
		title: "10.0.0.1 越权验证",
		objective: "验证越权",
		target: "10.0.0.1",
		workspace: "w2",
		roundLimit: 3,
		attempt: 1,
	});
	commanderNotes = [];
	steered = [];
	steerAnswers = new Map();
	modelCalls = 0;
	reply = JSON.stringify({
		progress: "advancing",
		summary: "整体在推进",
		findings: [],
		duplicateWork: [],
		nextActions: [],
		confidence: 0.9,
		advice: [],
	});
	supervisor = new EngineSupervisor({
		agentDir,
		store,
		hooks: {
			engine: (engineId) => store.getEngine(engineId),
			board: (engineId) => store.getEngine(engineId)?.tasks ?? [],
			taskStates: () => [taskView(taskOne.id)],
			promptCommander: (_engineId, text) => {
				commanderNotes.push(text);
			},
			steerTask: async (_engineId, taskId, text) => {
				steered.push({ taskId, text });
				return steerAnswers.get(taskId) ?? true;
			},
			onChange: () => {},
		},
	});
	supervisor.call = async () => {
		modelCalls += 1;
		return {
			raw: reply,
			usage: { input: 10, output: 10, total: 20 },
			model: "supervisor-model",
		};
	};
});

afterEach(() => {
	supervisor.close();
	vi.useRealTimers();
	store.close();
	rmSync(root, { recursive: true, force: true });
});

test("parses a normal analysis", () => {
	const parsed = parseEngineSupervisorAnalysis(
		JSON.stringify({
			progress: "stalled",
			summary: "两个任务在测同一处",
			findings: ["都在测 /api/user"],
			duplicateWork: ["同一个接口"],
			nextActions: ["停掉一个"],
			confidence: 0.8,
			advice: [{ target: "task", taskId: "task-1", kind: "duplicate", text: "重复劳动" }],
		}),
	);

	expect(parsed.progress).toBe("stalled");
	expect(parsed.summary).toBe("两个任务在测同一处");
	expect(parsed.findings).toEqual(["都在测 /api/user"]);
	expect(parsed.duplicateWork).toEqual(["同一个接口"]);
	expect(parsed.nextActions).toEqual(["停掉一个"]);
	expect(parsed.confidence).toBe(0.8);
	expect(parsed.advice).toEqual([{ target: "task", taskId: "task-1", kind: "duplicate", text: "重复劳动" }]);
});

test("advice for a task without a task id becomes commander advice", () => {
	const parsed = parseEngineSupervisorAnalysis(
		JSON.stringify({ advice: [{ target: "task", kind: "off-track", text: "跑偏了" }] }),
	);

	expect(parsed.advice[0]?.target).toBe("commander");
	expect(parsed.advice[0]?.taskId).toBeNull();
	expect(parsed.advice[0]?.kind).toBe("off-track");
});

test("keeps at most three advice entries and turns an unknown kind into other", () => {
	const parsed = parseEngineSupervisorAnalysis(
		JSON.stringify({
			advice: [
				{ target: "commander", kind: "duplicate", text: "一" },
				{ target: "commander", kind: "off-track", text: "二" },
				{ target: "commander", kind: "rethink", text: "三" },
				{ target: "commander", kind: "wrap-up", text: "四" },
				{ target: "commander", kind: "invented", text: "五" },
			],
		}),
	);

	expect(parsed.advice).toHaveLength(3);
	expect(parsed.advice.map((entry) => entry.text)).toEqual(["一", "二", "三"]);

	const unknown = parseEngineSupervisorAnalysis(
		JSON.stringify({ advice: [{ target: "commander", kind: "invented", text: "x" }] }),
	);
	expect(unknown.advice[0]?.kind).toBe("other");
});

test("the input carries the engine, the board, the task states and the previous reading", () => {
	const board = store.getEngine(engine.id)?.tasks ?? [];
	const input = buildEngineSupervisorInput({
		engine,
		tasks: board,
		states: [taskView(taskOne.id)],
		state: {
			progress: "stalled",
			summary: "上一版判断",
			findings: ["都卡在登录"],
			duplicateWork: ["同一个接口"],
			nextActions: ["先收尾"],
		},
		strategies: [{ strategy: "steady", customStrategyId: null, name: "稳健交付", instructions: "" }],
		note: "关注重复劳动",
		trigger: "manual",
	});

	expect(input).toContain("名称：第一批");
	expect(input).toContain(`【${taskOne.id}「10.0.0.1 Web 侦察」】`);
	expect(input).toContain("任务看板");
	expect(input).toContain("意图：枚举接口");
	expect(input).toContain("上一版判断");
	expect(input).toContain("重复劳动：同一个接口");
});

test("auto delivery notes the commander and steers the running tasks", async () => {
	reply = JSON.stringify({
		progress: "stalled",
		confidence: 0.9,
		advice: [
			{ target: "commander", kind: "duplicate", text: "两个任务重复" },
			{ target: "task", taskId: taskOne.id, kind: "rethink", text: "换个思路" },
			{ target: "task", taskId: taskTwo.id, kind: "off-track", text: "已经跑偏" },
		],
	});
	// The second task just ended, so the steer cannot be delivered.
	steerAnswers.set(taskTwo.id, false);
	enableSupervision();

	supervisor.runNow(engine.id);
	await sleep(20);

	expect(commanderNotes).toHaveLength(1);
	expect(commanderNotes[0]).toContain("两个任务重复");
	expect(steered.map((entry) => entry.taskId)).toEqual([taskOne.id, taskTwo.id]);

	const advice = store.listEngineSupervisionAdvice(engine.id);
	expect(advice).toHaveLength(3);
	const byTarget = new Map(advice.map((entry) => [entry.taskId ?? "commander", entry]));
	expect(byTarget.get("commander")?.status).toBe("sent");
	expect(byTarget.get(taskOne.id)?.status).toBe("sent");
	expect(byTarget.get(taskTwo.id)?.status).toBe("ignored");
	expect(byTarget.get(taskTwo.id)?.sentAt).toBeNull();
});

test("confirm delivery holds the advice until the operator acts on it", async () => {
	reply = JSON.stringify({
		confidence: 0.9,
		advice: [{ target: "commander", kind: "wrap-up", text: "可以收尾了" }],
	});
	enableSupervision({ delivery: "confirm" });

	supervisor.runNow(engine.id);
	await sleep(20);

	expect(commanderNotes).toHaveLength(0);
	const pending = store.listEngineSupervisionAdvice(engine.id);
	expect(pending).toHaveLength(1);
	expect(pending[0]?.status).toBe("pending");

	const sent = await supervisor.actOnAdvice(engine.id, pending[0].id, "send");
	expect(sent.status).toBe("sent");
	expect(commanderNotes).toHaveLength(1);
	expect(commanderNotes[0]).toContain("可以收尾了");
	expect(store.listEngineSupervisionAdvice(engine.id)[0]?.status).toBe("sent");
});

test("an ignored advice is never delivered", async () => {
	reply = JSON.stringify({
		confidence: 0.9,
		advice: [{ target: "commander", kind: "other", text: "看一眼" }],
	});
	enableSupervision({ delivery: "confirm" });

	supervisor.runNow(engine.id);
	await sleep(20);
	const pending = store.listEngineSupervisionAdvice(engine.id);

	const ignored = await supervisor.actOnAdvice(engine.id, pending[0].id, "ignore");

	expect(ignored.status).toBe("ignored");
	expect(commanderNotes).toHaveLength(0);
	expect(store.listEngineSupervisionAdvice(engine.id)[0]?.status).toBe("ignored");
});

test("a weak reading produces no advice at all", async () => {
	reply = JSON.stringify({
		confidence: 0.2,
		advice: [{ target: "commander", kind: "other", text: "不太确定" }],
	});
	enableSupervision();

	supervisor.runNow(engine.id);
	await sleep(20);

	expect(store.listEngineSupervisionAdvice(engine.id)).toHaveLength(0);
	expect(store.getEngineSupervisionRecord(engine.id)?.analysisCount).toBe(1);
});

test("the hourly budget stops the run's own analyses, but a manual one still runs", async () => {
	writeSupervisorConfig(agentDir, { ...SUPERVISOR_DEFAULTS, engineAnalysesPerHour: 1 });
	vi.useFakeTimers();
	enableSupervision();

	// The first tick analyzes the run and spends the hourly budget.
	await vi.advanceTimersByTimeAsync(60_000);
	expect(modelCalls).toBe(1);

	// A task finished, so the run wants a fresh look; the budget says no.
	supervisor.onTaskTerminal(engine.id);
	await vi.advanceTimersByTimeAsync(60_000);
	await vi.advanceTimersByTimeAsync(60_000);
	expect(modelCalls).toBe(1);

	// The operator asking for an analysis now always gets one.
	supervisor.runNow(engine.id);
	await vi.advanceTimersByTimeAsync(0);
	expect(modelCalls).toBe(2);
});

test("the analysis and the advice are written to the engine store", async () => {
	reply = JSON.stringify({
		progress: "advancing",
		summary: "整体在推进",
		findings: ["都在推进"],
		duplicateWork: [],
		nextActions: ["继续"],
		confidence: 0.9,
		advice: [{ target: "commander", kind: "other", text: "注意" }],
	});
	enableSupervision();

	supervisor.runNow(engine.id);
	await sleep(20);

	const record = store.getEngineSupervisionRecord(engine.id);
	expect(record?.analysisCount).toBe(1);
	expect(record?.state.progress).toBe("advancing");
	expect(record?.state.summary).toBe("整体在推进");
	expect(record?.state.findings).toEqual(["都在推进"]);
	expect(record?.lastAnalysisAt).not.toBeNull();
	expect(record?.usage.total).toBe(20);

	const advice = store.listEngineSupervisionAdvice(engine.id);
	expect(advice).toHaveLength(1);
	expect(advice[0]?.text).toBe("注意");
	expect(advice[0]?.status).toBe("sent");
});
