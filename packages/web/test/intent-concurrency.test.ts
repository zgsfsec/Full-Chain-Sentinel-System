import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ToolCall, validateToolArguments } from "@earendil-works/pi-ai";
import { parseCodemodeSource } from "@earendil-works/pi-codemode";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import * as sdk from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	resolveSwarmIntentDispatchMode,
	resolveSwarmIntentPromptMode,
	swarmIntentCheckpointCue,
	swarmIntentDispatchChildGraceMs,
	swarmIntentDispatchChildTimeoutMs,
	swarmIntentDispatchConcurrency,
	swarmIntentDispatchEarlyReturn,
	swarmIntentDispatchEarlyReturnGraceMs,
	swarmIntentDispatchMaxTurns,
	swarmIntentDispatchMode,
	swarmIntentExecutorPrompt,
	swarmIntentPromptMode,
	swarmIntentWakeCue,
} from "../src/intent-concurrency.ts";
import {
	buildIntentChildTask,
	createExploreIntentsTool,
	type IntentChildRunner,
	type IntentChildRunRequest,
	type IntentChildRunResult,
	type IntentDispatchAssignmentContext,
	type IntentDispatchClaimInput,
	type IntentDispatchSkipped,
	type IntentDispatchWritebackInput,
	type IntentDispatchWritebackResult,
	parseIntentChildResult,
	type SwarmIntentDispatchPort,
} from "../src/intent-dispatch-tool.ts";
import { defaultPermissions, writePermissionsConfig } from "../src/permissions.ts";
import type { SentinelSwarmLocalBoard, SentinelSwarmLocalBoardItem } from "../src/protocol.ts";
import { type MemberSessionOptions, SentinelRuntime } from "../src/sentinel-session.ts";
import * as subagentModule from "../src/subagent.ts";
import {
	EXECUTOR_APPEND_PROMPT,
	executorAppendPrompt,
	TEAM_EXECUTOR_APPEND_PROMPT,
} from "../src/swarm-member-runner.ts";
import { createLocalBoardTool, type SwarmLocalBoardPort } from "../src/swarm-tools.ts";
import { writeTestModel } from "./model-fixtures.ts";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function callTool(
	tool: ToolDefinition,
	params: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<{ text: string; isError: boolean; details: Record<string, unknown> }> {
	const result = await tool.execute("tool-call", params, signal, undefined, {} as never);
	const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("");
	return {
		text,
		isError: result.isError === true,
		details: (result.details ?? {}) as Record<string, unknown>,
	};
}

function intentItem(key: string, content: string, overrides: Partial<SentinelSwarmLocalBoardItem> = {}) {
	return {
		key,
		content,
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	} satisfies SentinelSwarmLocalBoardItem;
}

function makeBoard(overrides: Partial<SentinelSwarmLocalBoard> = {}): SentinelSwarmLocalBoard {
	return {
		engineId: "e1",
		memberId: "m1",
		assignmentId: "a1",
		goal: "goal",
		origin: "origin",
		facts: [{ key: "fact-1", content: "fact content", createdAt: 1, updatedAt: 10 }],
		intents: [
			{ key: "i-open", content: "open intent", createdAt: 1, updatedAt: 20, status: "open", requires: [] },
			{
				key: "i-blocked",
				content: "blocked intent",
				createdAt: 1,
				updatedAt: 15,
				status: "blocked",
				requires: ["fact-1"],
			},
		],
		deadEnds: [{ key: "d-1", content: "dead end", createdAt: 1, updatedAt: 5 }],
		hints: [{ key: "h-1", content: "hint", createdAt: 1, updatedAt: 3 }],
		revision: 7,
		createdAt: 1,
		updatedAt: 30,
		...overrides,
	};
}

function stubBoardPort(board: SentinelSwarmLocalBoard): SwarmLocalBoardPort {
	return {
		readLocalBoard: () => ({ board, mirrorPath: "/work/.swarm/local-board.md" }),
		upsertLocalBoardItem: () => ({ error: "should not write" }),
		concludeLocalBoardIntent: () => ({ error: "should not write" }),
		removeLocalBoardItem: () => ({ error: "should not write" }),
		clearLocalBoard: () => ({ error: "should not write" }),
		setLocalBoardGoal: () => ({ error: "should not write" }),
	};
}

function writeBoardPort(
	board: SentinelSwarmLocalBoard,
	options: { intentDispatchEnabled?: boolean } = {},
): SwarmLocalBoardPort {
	const result = { board, mirrorPath: "/work/.swarm/local-board.md" };
	return {
		readLocalBoard: () => result,
		upsertLocalBoardItem: () => result,
		upsertLocalBoardItems: () => result,
		applyLocalBoardBatch: (input) => ({
			...result,
			results: input.items.map((item, index) => ({ index, ok: true, op: item.op ?? "upsert" })),
			evicted: [],
			applied: input.items.length,
		}),
		concludeLocalBoardIntent: () => result,
		removeLocalBoardItem: () => ({ ...result, changed: true }),
		clearLocalBoard: () => result,
		setLocalBoardGoal: () => result,
		intentDispatchEnabled: () => options.intentDispatchEnabled === true,
	};
}

interface FakeDispatchPort extends SwarmIntentDispatchPort {
	claimCalls: IntentDispatchClaimInput[];
	writebackCalls: IntentDispatchWritebackInput[];
	releaseCalls: Array<{ assignmentId: string; intentKeys: string[] }>;
}

function fakeDispatchPort(
	input: {
		context?: Partial<IntentDispatchAssignmentContext>;
		claimed?: SentinelSwarmLocalBoardItem[];
		skipped?: IntentDispatchSkipped[];
		claimError?: string;
		onClaim?: () => void;
		writeback?: (
			input: IntentDispatchWritebackInput,
		) => IntentDispatchWritebackResult | Promise<IntentDispatchWritebackResult>;
	} = {},
): FakeDispatchPort {
	const context: IntentDispatchAssignmentContext = {
		assignmentId: "a1",
		title: "主任务",
		objective: "拿 RCE",
		target: "http://192.168.31.6:18082/",
		scopeRules: "只测该目标",
		criteria: ["读取 flag"],
		boardRevision: 3,
		boardDigest: "【私有小黑板 a1 · rev 3】未完成意图(2)：- a: yes",
		mirrorPath: "/work/.swarm/local-board.md",
		...input.context,
	};
	const claimCalls: IntentDispatchClaimInput[] = [];
	const writebackCalls: IntentDispatchWritebackInput[] = [];
	const releaseCalls: Array<{ assignmentId: string; intentKeys: string[] }> = [];
	return {
		claimCalls,
		writebackCalls,
		releaseCalls,
		claimLocalBoardIntents: (claimInput) => {
			input.onClaim?.();
			claimCalls.push(claimInput);
			if (input.claimError) return { error: input.claimError };
			return {
				assignmentId: context.assignmentId,
				context,
				claimed: (input.claimed ?? []).map((item) => ({
					...item,
					...(item.requires ? { requires: [...item.requires] } : {}),
				})),
				skipped: input.skipped ?? [],
			};
		},
		releaseLocalBoardIntentClaims: (releaseInput) => {
			releaseCalls.push(releaseInput);
		},
		writebackLocalBoardIntents: async (writebackInput) => {
			writebackCalls.push(writebackInput);
			if (input.writeback) return input.writeback(writebackInput);
			return {
				board: makeBoard({ revision: 4 }),
				results: writebackInput.items.map((item, index) => ({ index, ok: true, op: item.op ?? "upsert" })),
				evicted: [],
				applied: writebackInput.items.length,
				mirrorPath: "/work/.swarm/local-board.md",
			};
		},
	};
}

function setupRuntime(options: { spawnAgent?: boolean; subagentMaxTurns?: number } = {}): {
	runtime: SentinelRuntime;
	dir: string;
	cwd: string;
} {
	const dir = mkdtempSync(join(tmpdir(), "sentinel-intent-concurrency-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const cwd = join(dir, "work");
	mkdirSync(cwd);
	writeTestModel(dir, { baseUrl: "http://127.0.0.1:1/v1", apiKey: "test", modelId: "test" });
	if (options.spawnAgent === false || options.subagentMaxTurns !== undefined) {
		const config = defaultPermissions();
		if (options.spawnAgent === false) config.main.spawn_agent = false;
		if (options.subagentMaxTurns !== undefined) config.subagentMaxTurns = options.subagentMaxTurns;
		writePermissionsConfig(dir, config);
	}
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

function memberOptions(cwd: string, overrides: Partial<MemberSessionOptions> = {}): MemberSessionOptions {
	return {
		project: { id: "p1", name: "Project", container: "test", cwd },
		appendPrompt: "Member test role.",
		presetId: null,
		taskTitle: "@alice",
		engineId: "e1",
		memberId: "m1",
		memberRole: "executor",
		gateMode: "auto",
		memberSessionId: null,
		reopen: false,
		memberTools: [],
		onFinding: () => {},
		...overrides,
	};
}

describe("intent concurrency env helpers", () => {
	test("dispatch defaults on, prompt mode defaults off, and env values clamp to the documented ranges", () => {
		vi.stubEnv("SENTINEL_SWARM_INTENT_PROMPT", "");
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH", "");
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_CONCURRENCY", "");
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_MAX_TURNS", "");
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_TIMEOUT_MS", "");
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_GRACE_MS", "");
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_EARLY_RETURN", "");
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_EARLY_RETURN_GRACE_MS", "");
		expect(swarmIntentPromptMode()).toBe("off");
		expect(swarmIntentDispatchMode()).toBe("blocking");
		expect(resolveSwarmIntentPromptMode("SPAWN_BATCH")).toBe("spawn_batch");
		expect(resolveSwarmIntentPromptMode("codemode")).toBe("codemode");
		expect(resolveSwarmIntentPromptMode("bogus")).toBe("off");
		expect(resolveSwarmIntentDispatchMode("blocking")).toBe("blocking");
		expect(resolveSwarmIntentDispatchMode("off")).toBe("off");
		expect(resolveSwarmIntentDispatchMode("OFF")).toBe("off");
		expect(resolveSwarmIntentDispatchMode("false")).toBe("off");
		expect(resolveSwarmIntentDispatchMode("0")).toBe("off");
		expect(resolveSwarmIntentDispatchMode("disabled")).toBe("off");
		expect(swarmIntentExecutorPrompt()).toContain("意图并发探索（explore_intents）");
		expect(swarmIntentWakeCue()).toContain("explore_intents");
		expect(swarmIntentCheckpointCue()).toContain("explore_intents");
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH", "off");
		expect(swarmIntentExecutorPrompt()).toBe("");
		expect(swarmIntentWakeCue()).toBeUndefined();
		expect(swarmIntentCheckpointCue()).toBeUndefined();
		expect(swarmIntentDispatchConcurrency()).toBe(4);
		expect(swarmIntentDispatchMaxTurns()).toBe(40);
		expect(swarmIntentDispatchMaxTurns(27)).toBe(27);
		expect(swarmIntentDispatchMaxTurns(150)).toBe(60);
		expect(swarmIntentDispatchMaxTurns(0)).toBe(1);
		expect(swarmIntentDispatchChildTimeoutMs()).toBe(300_000);
		expect(swarmIntentDispatchChildGraceMs()).toBe(45_000);
		expect(swarmIntentDispatchEarlyReturn()).toBe(true);
		expect(swarmIntentDispatchEarlyReturnGraceMs()).toBe(30_000);

		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_TIMEOUT_MS", "9999999");
		expect(swarmIntentDispatchChildTimeoutMs()).toBe(3_600_000);
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_TIMEOUT_MS", "-5");
		expect(swarmIntentDispatchChildTimeoutMs()).toBe(0);
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_TIMEOUT_MS", "abc");
		expect(swarmIntentDispatchChildTimeoutMs()).toBe(300_000);
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_GRACE_MS", "999999");
		expect(swarmIntentDispatchChildGraceMs()).toBe(300_000);
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_GRACE_MS", "-5");
		expect(swarmIntentDispatchChildGraceMs()).toBe(0);
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_GRACE_MS", "abc");
		expect(swarmIntentDispatchChildGraceMs()).toBe(45_000);
		for (const off of ["off", "OFF", "0", "false", "disabled"]) {
			vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_EARLY_RETURN", off);
			expect(swarmIntentDispatchEarlyReturn()).toBe(false);
		}
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_EARLY_RETURN", "on");
		expect(swarmIntentDispatchEarlyReturn()).toBe(true);
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_EARLY_RETURN_GRACE_MS", "999999");
		expect(swarmIntentDispatchEarlyReturnGraceMs()).toBe(120_000);
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_EARLY_RETURN_GRACE_MS", "-1");
		expect(swarmIntentDispatchEarlyReturnGraceMs()).toBe(0);
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_EARLY_RETURN_GRACE_MS", "abc");
		expect(swarmIntentDispatchEarlyReturnGraceMs()).toBe(30_000);

		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_CONCURRENCY", "99");
		expect(swarmIntentDispatchConcurrency()).toBe(8);
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_CONCURRENCY", "0");
		expect(swarmIntentDispatchConcurrency()).toBe(1);
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_CONCURRENCY", "not-a-number");
		expect(swarmIntentDispatchConcurrency()).toBe(4);
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_MAX_TURNS", "999");
		expect(swarmIntentDispatchMaxTurns(27)).toBe(60);
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_MAX_TURNS", "-5");
		expect(swarmIntentDispatchMaxTurns()).toBe(1);
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_MAX_TURNS", "abc");
		expect(swarmIntentDispatchMaxTurns()).toBe(40);
		expect(swarmIntentDispatchMaxTurns(27)).toBe(27);
	});

	test("executor prompt and cues stay byte-identical when off and inject only active modes", () => {
		vi.stubEnv("SENTINEL_SWARM_INTENT_PROMPT", "");
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH", "off");
		expect(executorAppendPrompt(false, true)).toBe(EXECUTOR_APPEND_PROMPT);
		expect(executorAppendPrompt(true, true)).toBe(TEAM_EXECUTOR_APPEND_PROMPT);

		vi.stubEnv("SENTINEL_SWARM_INTENT_PROMPT", "spawn_batch");
		const spawnPrompt = executorAppendPrompt(false, true);
		expect(spawnPrompt.startsWith(`${EXECUTOR_APPEND_PROMPT}\n`)).toBe(true);
		expect(spawnPrompt).toContain("意图并发探索（spawn_batch）");
		expect(spawnPrompt).toContain("4 个 spawn_agent");
		expect(spawnPrompt).toContain("16k");
		expect(spawnPrompt).toContain('action:"upsert", items:[...]');
		expect(spawnPrompt).not.toContain('action:"items"');
		expect(swarmIntentWakeCue()).toContain("同一条助手消息");
		expect(swarmIntentWakeCue()).toContain('action:"upsert", items:[...]');
		expect(swarmIntentCheckpointCue()).toContain("同一条消息批量 spawn_agent");
		expect(executorAppendPrompt(false, false)).not.toContain("意图并发探索");

		vi.stubEnv("SENTINEL_SWARM_INTENT_PROMPT", "codemode");
		const codemodePrompt = executorAppendPrompt(true, true);
		expect(codemodePrompt.startsWith(`${TEAM_EXECUTOR_APPEND_PROMPT}\n`)).toBe(true);
		expect(codemodePrompt).toContain("Promise.allSettled");
		expect(codemodePrompt).toContain('format:"json"');
		expect(codemodePrompt).toContain('action:"upsert", items:');
		expect(codemodePrompt).not.toContain('action:"items"');
		expect(codemodePrompt).toContain('// @options: {"max_output_tokens": 20000, "timeout_ms": 1800000}');
		expect(codemodePrompt).toContain("2147483647");
		expect(codemodePrompt).toContain("300000");
		expect(swarmIntentExecutorPrompt()).toContain("codemode");
		expect(swarmIntentExecutorPrompt()).not.toContain('action:"items"');
		expect(swarmIntentWakeCue()).toContain("codemode");
		expect(swarmIntentWakeCue()).toContain('action:"upsert", items:[...]');
		expect(swarmIntentWakeCue()).toContain("timeout_ms>=1200000");
		expect(swarmIntentWakeCue()).not.toContain('action:"items"');
		expect(swarmIntentCheckpointCue()).toContain("codemode Promise.allSettled");
		expect(swarmIntentCheckpointCue()).toContain("timeout_ms");

		vi.stubEnv("SENTINEL_SWARM_INTENT_PROMPT", "");
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH", "blocking");
		const dispatchPrompt = executorAppendPrompt(false, true);
		expect(dispatchPrompt).toBe(EXECUTOR_APPEND_PROMPT);
		expect(dispatchPrompt).not.toContain("explore_intents");
		const optInPrompt = swarmIntentExecutorPrompt();
		expect(optInPrompt).toContain("意图并发探索（explore_intents）");
		expect(optInPrompt).toContain("已开启多意图并发");
		expect(optInPrompt).toContain("串行逐条探测");
		expect(optInPrompt).toContain("硬时间上限");
		expect(optInPrompt).toContain("提前返回");
		expect(optInPrompt).not.toContain("必须使用");
		expect(swarmIntentExecutorPrompt(false)).toBe("");
		expect(swarmIntentWakeCue()).toContain("立即调用一次 explore_intents");
		expect(swarmIntentWakeCue()).toContain("批量记为 open intent");
		expect(swarmIntentWakeCue(false)).toBeUndefined();
		expect(swarmIntentCheckpointCue()).toContain("立即调用一次 explore_intents");
		expect(swarmIntentCheckpointCue()).toContain("不要串行逐条探测");
		expect(swarmIntentCheckpointCue(false)).toBeUndefined();
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH", "");
		expect(executorAppendPrompt(false, true)).toBe(EXECUTOR_APPEND_PROMPT);
	});
});

describe("local_board format json", () => {
	test("dispatch off and spawn_batch keep the existing description and schema without format", async () => {
		vi.stubEnv("SENTINEL_SWARM_INTENT_PROMPT", "");
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH", "off");
		const board = makeBoard();
		const tool = createLocalBoardTool(stubBoardPort(board));
		const props = (tool.parameters as { properties?: Record<string, unknown> }).properties ?? {};
		expect(props).not.toHaveProperty("format");
		expect(tool.description).not.toContain('format:"json"');
		expect(tool.promptGuidelines).toBeUndefined();
		const result = await callTool(tool, { action: "get", kind: "intent" });
		expect(result.isError).toBe(false);
		expect(result.text).toContain("【私有小黑板】分工 a1 · rev 7");
		expect(result.text).not.toContain('"assignmentId"');

		vi.stubEnv("SENTINEL_SWARM_INTENT_PROMPT", "spawn_batch");
		const spawnBatchTool = createLocalBoardTool(stubBoardPort(board));
		const spawnProps = (spawnBatchTool.parameters as { properties?: Record<string, unknown> }).properties ?? {};
		expect(spawnProps).not.toHaveProperty("format");
		expect(spawnBatchTool.promptGuidelines).toBeUndefined();
	});

	test("codemode mode exposes format and returns compact JSON filtered by kind/limit/since_revision", async () => {
		vi.stubEnv("SENTINEL_SWARM_INTENT_PROMPT", "codemode");
		const board = makeBoard();
		const tool = createLocalBoardTool(stubBoardPort(board));
		const props = (tool.parameters as { properties?: Record<string, unknown> }).properties ?? {};
		expect(props).toHaveProperty("format");
		expect(tool.description).toContain('format:"text"|"json"');
		expect(tool.promptGuidelines?.join("\n")).toContain('format:"json"');

		const get = await callTool(tool, { action: "get", kind: "intent", format: "json" });
		expect(get.isError).toBe(false);
		const parsed = JSON.parse(get.text) as {
			assignmentId: string;
			revision: number;
			intents: Array<{ key: string; status: string; requires: string[] }>;
			facts?: unknown;
		};
		expect(parsed.assignmentId).toBe("a1");
		expect(parsed.revision).toBe(7);
		expect(parsed.facts).toBeUndefined();
		expect(parsed.intents).toHaveLength(2);
		expect(parsed.intents[0]).toMatchObject({ key: "i-open", status: "open", requires: [] });
		expect(parsed.intents[1]).toMatchObject({ key: "i-blocked", status: "blocked", requires: ["fact-1"] });

		const limited = await callTool(tool, { action: "get", kind: "intent", limit: 1, format: "json" });
		const limitedParsed = JSON.parse(limited.text) as { intents: Array<{ key: string }> };
		expect(limitedParsed.intents).toHaveLength(1);
		expect(limitedParsed.intents[0]?.key).toBe("i-open");

		const unchanged = await callTool(tool, {
			action: "get",
			kind: "intent",
			since_revision: 7,
			format: "json",
		});
		expect(JSON.parse(unchanged.text)).toEqual({ assignmentId: "a1", revision: 7, unchanged: true });

		const textFormat = await callTool(tool, { action: "get", kind: "intent", format: "text" });
		expect(textFormat.text).toContain("【私有小黑板】分工 a1 · rev 7");

		const all = await callTool(tool, { action: "get", format: "json" });
		const allParsed = JSON.parse(all.text) as {
			intents: unknown[];
			facts: unknown[];
			deadEnds: unknown[];
			hints: unknown[];
		};
		expect(allParsed.intents).toHaveLength(2);
		expect(allParsed.facts).toHaveLength(1);
		expect(allParsed.deadEnds).toHaveLength(1);
		expect(allParsed.hints).toHaveLength(1);

		const readOnly = createLocalBoardTool(stubBoardPort(board), { readOnly: true });
		const readOnlyProps = (readOnly.parameters as { properties?: Record<string, unknown> }).properties ?? {};
		expect(readOnlyProps).toHaveProperty("format");
		const readOnlyGet = await callTool(readOnly, { action: "get", kind: "intent", format: "json" });
		expect((JSON.parse(readOnlyGet.text) as { intents: unknown[] }).intents).toHaveLength(2);
		const readOnlyWrite = await callTool(readOnly, { action: "upsert", kind: "fact", key: "k", content: "v" });
		expect(readOnlyWrite.isError).toBe(true);
	});

	test("prompt batch-writeback examples validate against the real local_board schema", () => {
		vi.stubEnv("SENTINEL_SWARM_INTENT_PROMPT", "codemode");
		const tool = createLocalBoardTool(stubBoardPort(makeBoard()));
		const exampleCall: ToolCall = {
			type: "toolCall",
			id: "call-1",
			name: "local_board",
			arguments: {
				action: "upsert",
				items: [
					{ op: "conclude", key: "intent-fact", content: "confirmed finding" },
					{ op: "upsert", kind: "dead_end", key: "intent-dead", content: "ruled out" },
					{
						op: "upsert",
						kind: "intent",
						key: "intent-blocked",
						content: "waiting on auth",
						status: "blocked",
						requires: ["fact-a"],
					},
				],
			},
		};
		const validated = validateToolArguments(tool, exampleCall) as { action: string; items: unknown[] };
		expect(validated.action).toBe("upsert");
		expect(validated.items).toHaveLength(3);
		expect(() =>
			validateToolArguments(tool, {
				type: "toolCall",
				id: "call-2",
				name: "local_board",
				arguments: {
					action: "items",
					items: [{ op: "upsert", kind: "fact", key: "k", content: "v" }],
				},
			}),
		).toThrow(/Validation failed/);
		const prompt = swarmIntentExecutorPrompt();
		expect(prompt).toContain('action:"upsert", items:');
		expect(prompt).not.toContain('action:"items"');
		expect(tool.promptGuidelines?.join("\n")).toContain('action:"upsert" with items:[...]');
	});

	test("codemode timeout example parses and rejects values above the exact max", () => {
		vi.stubEnv("SENTINEL_SWARM_INTENT_PROMPT", "codemode");
		const prompt = swarmIntentExecutorPrompt();
		const exampleLine = '// @options: {"max_output_tokens": 20000, "timeout_ms": 1800000}';
		expect(prompt).toContain(exampleLine);
		expect(parseCodemodeSource(`${exampleLine}\nconst x = 1;`).options).toEqual({
			maxOutputTokens: 20000,
			timeoutMs: 1800000,
		});
		expect(parseCodemodeSource('// @options: {"timeout_ms": 2147483647}\nreturn 1;').options).toEqual({
			timeoutMs: 2147483647,
		});
		expect(() => parseCodemodeSource('// @options: {"timeout_ms": 2147483648}\nreturn 1;')).toThrow(/2147483647/);
		expect(parseCodemodeSource("return 1;").options).toEqual({});
	});

	test("assignment opt-in adds explore_intents guidance to local_board and nudges after multi-intent writes", async () => {
		vi.stubEnv("SENTINEL_SWARM_INTENT_PROMPT", "");
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH", "");
		expect(swarmIntentDispatchMode()).toBe("blocking");
		const twoOpenBoard = makeBoard({
			intents: [
				{ key: "i-open", content: "open one", createdAt: 1, updatedAt: 20, status: "open", requires: [] },
				{ key: "i-open2", content: "open two", createdAt: 1, updatedAt: 18, status: "open", requires: [] },
				{
					key: "i-blocked",
					content: "blocked intent",
					createdAt: 1,
					updatedAt: 15,
					status: "blocked",
					requires: ["fact-1"],
				},
			],
		});
		const tool = createLocalBoardTool(writeBoardPort(twoOpenBoard, { intentDispatchEnabled: true }));
		expect(tool.description).toContain("parallel_intents");
		expect(tool.promptGuidelines?.join("\n")).toContain("parallel_intents");

		const batch = await callTool(tool, {
			action: "upsert",
			items: [{ kind: "intent", key: "i-new", content: "probe" }],
		});
		expect(batch.isError).toBe(false);
		expect(batch.text).toContain("并发提示：当前有 2 条未阻塞 open intent");
		expect(batch.text).toContain("本分工已开启多意图并发");
		expect(batch.text).toContain("explore_intents");

		const single = await callTool(tool, { action: "upsert", kind: "fact", key: "f-new", content: "val" });
		expect(single.text).toContain("explore_intents");
		const conclude = await callTool(tool, { action: "conclude", key: "i-open", content: "done" });
		expect(conclude.text).toContain("explore_intents");

		const disabledAssignment = createLocalBoardTool(writeBoardPort(twoOpenBoard));
		const disabledBatch = await callTool(disabledAssignment, {
			action: "upsert",
			items: [{ kind: "intent", key: "i-new", content: "probe" }],
		});
		expect(disabledBatch.text).not.toContain("并发提示");
		expect(disabledBatch.text).not.toContain("explore_intents");

		const readOnly = createLocalBoardTool(writeBoardPort(twoOpenBoard, { intentDispatchEnabled: true }), {
			readOnly: true,
		});
		expect(readOnly.description).not.toContain("explore_intents");
		expect(readOnly.promptGuidelines).toBeUndefined();

		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH", "off");
		const offTool = createLocalBoardTool(writeBoardPort(twoOpenBoard, { intentDispatchEnabled: true }));
		expect(offTool.description).not.toContain("explore_intents");
		expect(offTool.promptGuidelines).toBeUndefined();
		const offBatch = await callTool(offTool, {
			action: "upsert",
			items: [{ kind: "intent", key: "i-new", content: "probe" }],
		});
		expect(offBatch.text).not.toContain("explore_intents");
	});
});

describe("intent result parsing and child task contract", () => {
	test("parses fenced JSON, FINAL_RESULT_JSON markers, and falls back to inconclusive", () => {
		expect(parseIntentChildResult('```json\n{"outcome":"fact","content":"confirmed"}\n```')).toMatchObject({
			outcome: "fact",
			content: "confirmed",
		});
		expect(parseIntentChildResult('FINAL_RESULT_JSON: {"outcome":"dead_end","content":"ruled out"}')).toMatchObject({
			outcome: "dead_end",
			content: "ruled out",
		});
		expect(
			parseIntentChildResult(
				'Example: {"outcome":"fact","content":"old"}\n```json\n{"outcome":"blocked","content":"need","requires":["a","a","b"]}\n```',
			),
		).toMatchObject({
			outcome: "blocked",
			requires: ["a", "b"],
		});
		const clipped = parseIntentChildResult(`{"outcome":"fact","content":"${"x".repeat(600)}"}`);
		expect(clipped.content.length).toBe(500);
		const requires = parseIntentChildResult(
			'{"outcome":"blocked","content":"x","requires":["a","","b","a","c","d","e","f","g","h","i"]}',
		);
		expect(requires.requires).toEqual(["a", "b", "c", "d", "e", "f", "g", "h"]);
		expect(parseIntentChildResult("no structured result here")).toMatchObject({
			outcome: "inconclusive",
			error: expect.stringContaining("missing final JSON"),
		});
		expect(parseIntentChildResult('{"outcome":"unknown","content":"x"}')).toMatchObject({
			outcome: "inconclusive",
			error: expect.stringContaining("invalid outcome"),
		});
		expect(parseIntentChildResult('{"outcome":"fact","content":"   "}')).toMatchObject({
			outcome: "inconclusive",
			error: expect.stringContaining("missing content"),
		});
		expect(parseIntentChildResult('{"outcome":"inconclusive","content":"partial"}')).toMatchObject({
			outcome: "inconclusive",
			content: "partial",
		});
	});

	test("child task carries assignment context, intent, board digest, read-only warning and JSON contract", () => {
		const task = buildIntentChildTask(
			{
				assignmentId: "a1",
				title: "拿 RCE",
				objective: "读取 flag",
				target: "http://192.168.31.6:18082/",
				scopeRules: "仅测试目标 Web",
				criteria: ["读取 D:/bachang_dev/RCE/devruntime/flag"],
				boardRevision: 5,
				boardDigest: "【私有小黑板 a1 · rev 5】",
				mirrorPath: "/work/.swarm/local-board.md",
			},
			intentItem("probe-rce", "测试 exec 接口", { status: "open" }),
		);
		expect(task).toContain("intent_key: probe-rce");
		expect(task).toContain("拿 RCE");
		expect(task).toContain("读取 flag");
		expect(task).toContain("http://192.168.31.6:18082/");
		expect(task).toContain("仅测试目标 Web");
		expect(task).toContain("读取 D:/bachang_dev/RCE/devruntime/flag");
		expect(task).toContain("测试 exec 接口");
		expect(task).toContain("【私有小黑板 a1 · rev 5】");
		expect(task).toContain("/work/.swarm/local-board.md");
		expect(task).toContain("只读权限");
		expect(task).toContain("FINAL_RESULT_JSON");
		expect(task).toContain("fact|dead_end|blocked|inconclusive");
		expect(task).toContain("500");
		expect(task).toContain("唯一");
		expect(task).toContain("intent_key");
	});

	test("runSubagentChild captures assistant text and recent tool output on abort", async () => {
		const dir = mkdtempSync(join(tmpdir(), "sentinel-subagent-partial-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const controller = new AbortController();
		const subscribers = new Set<(event: unknown) => void>();
		const fakeSession = {
			extensionRunner: { hasHandlers: () => false, emit: async () => {} },
			bindExtensions: async () => {},
			subscribe(handler: (event: unknown) => void) {
				subscribers.add(handler);
				return () => subscribers.delete(handler);
			},
			emit(event: unknown) {
				for (const handler of [...subscribers]) handler(event);
			},
			async prompt() {
				fakeSession.emit({
					type: "message_end",
					message: { role: "assistant", content: [{ type: "text", text: "earlier assistant note" }] },
				});
				fakeSession.emit({
					type: "tool_execution_end",
					toolName: "bash",
					toolCallId: "t1",
					isError: false,
					result: { content: [{ type: "text", text: "flag{SUBAGENT_PARTIAL}" }] },
				});
				controller.abort();
			},
			async abort() {},
			getSessionStats() {
				return { tokens: { input: 1, output: 2, total: 3 }, cost: 0 };
			},
			getLastAssistantText() {
				return "final truncated prose";
			},
			dispose() {},
		};
		vi.spyOn(sdk, "createAgentSession").mockResolvedValue({ session: fakeSession } as never);
		const permissions = defaultPermissions().main;
		const result = await subagentModule.runSubagentChild(
			{
				cwd: dir,
				agentDir: dir,
				getModel: () => ({}) as never,
				getModelRuntime: () => ({}) as never,
				createGatedBash: () => ({}) as never,
				createSessionContext: async () => ({ resourceLoader: {} as never, settingsManager: {} as never }),
				registry: {
					beginRun: () => ({ id: "child-1", push: () => {}, finish: () => {} }),
				} as never,
				createVulnTools: () => [],
				getParentSessionId: () => "parent-1",
				getProjectId: () => undefined,
				permissions,
			},
			{ task: "probe", maxTurns: 3, signal: controller.signal },
		);
		expect(result.status).toBe("aborted");
		expect(result.resultText).toBe("final truncated prose");
		expect(result.partialText).toContain("最后助手文本：earlier assistant note");
		expect(result.partialText).toContain("最近工具输出：");
		expect(result.partialText).toContain("[bash] flag{SUBAGENT_PARTIAL}");
		expect(result.log.length).toBeGreaterThan(0);
	});

	test("runSubagentChild enforces the hard timeout with steer warnings, grace and partial output salvage", async () => {
		vi.useFakeTimers();
		const dir = mkdtempSync(join(tmpdir(), "sentinel-subagent-timeout-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const subscribers = new Set<(event: unknown) => void>();
		let resolvePrompt: (() => void) | null = null;
		let abortCalls = 0;
		const promptCalls: Array<{ text: string; options: unknown }> = [];
		const fakeSession = {
			extensionRunner: { hasHandlers: () => false, emit: async () => {} },
			bindExtensions: async () => {},
			subscribe(handler: (event: unknown) => void) {
				subscribers.add(handler);
				return () => subscribers.delete(handler);
			},
			emit(event: unknown) {
				for (const handler of [...subscribers]) handler(event);
			},
			prompt(text: string, options?: unknown) {
				promptCalls.push({ text, options });
				if (promptCalls.length === 1) {
					return new Promise<void>((resolve) => {
						resolvePrompt = resolve;
					});
				}
				return Promise.resolve();
			},
			async abort() {
				abortCalls += 1;
				resolvePrompt?.();
			},
			getSessionStats() {
				return { tokens: { input: 1, output: 2, total: 3 }, cost: 0 };
			},
			getLastAssistantText() {
				return "still running prose";
			},
			dispose() {},
		};
		vi.spyOn(sdk, "createAgentSession").mockResolvedValue({ session: fakeSession } as never);
		const permissions = defaultPermissions().main;
		const pending = subagentModule.runSubagentChild(
			{
				cwd: dir,
				agentDir: dir,
				getModel: () => ({}) as never,
				getModelRuntime: () => ({}) as never,
				createGatedBash: () => ({}) as never,
				createSessionContext: async () => ({ resourceLoader: {} as never, settingsManager: {} as never }),
				registry: {
					beginRun: () => ({ id: "child-timeout", push: () => {}, finish: () => {} }),
				} as never,
				createVulnTools: () => [],
				getParentSessionId: () => "parent-1",
				getProjectId: () => undefined,
				permissions,
			},
			{ task: "slow probe", maxTurns: 20, timeoutMs: 1000, timeoutGraceMs: 200 },
		);
		await vi.advanceTimersByTimeAsync(0);
		expect(promptCalls).toHaveLength(1);
		expect(promptCalls[0]).toEqual({ text: "slow probe", options: undefined });
		fakeSession.emit({
			type: "message_end",
			message: { role: "assistant", content: [{ type: "text", text: "partial assistant note" }] },
		});
		fakeSession.emit({
			type: "tool_execution_end",
			toolName: "bash",
			toolCallId: "t1",
			isError: false,
			result: { content: [{ type: "text", text: "flag{TIMEOUT_SALVAGE}" }] },
		});

		await vi.advanceTimersByTimeAsync(800);
		expect(promptCalls).toHaveLength(2);
		expect(promptCalls[1]?.options).toEqual({ streamingBehavior: "steer" });
		expect(promptCalls[1]?.text).toContain("80%");
		expect(abortCalls).toBe(0);

		await vi.advanceTimersByTimeAsync(200);
		expect(promptCalls).toHaveLength(3);
		expect(promptCalls[2]?.options).toEqual({ streamingBehavior: "steer" });
		expect(promptCalls[2]?.text).toContain("宽限期");
		expect(abortCalls).toBe(0);

		await vi.advanceTimersByTimeAsync(200);
		const result = await pending;
		expect(abortCalls).toBe(1);
		expect(result.status).toBe("aborted");
		expect(result.failure).toBe("timeout");
		expect(result.timedOut).toBe(true);
		expect(result.partialText).toContain("最后助手文本：partial assistant note");
		expect(result.partialText).toContain("[bash] flag{TIMEOUT_SALVAGE}");
		expect(result.log.join("\n")).toContain("子代理超时");
	});

	test("runSubagentChild returns on the hard timeout even if the session prompt does not settle", async () => {
		vi.useFakeTimers();
		const dir = mkdtempSync(join(tmpdir(), "sentinel-subagent-timeout-hard-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		let abortCalls = 0;
		const fakeSession = {
			extensionRunner: { hasHandlers: () => false, emit: async () => {} },
			bindExtensions: async () => {},
			subscribe: () => () => {},
			prompt: () => new Promise<void>(() => {}),
			async abort() {
				abortCalls += 1;
			},
			getSessionStats() {
				return { tokens: { input: 1, output: 2, total: 3 }, cost: 0 };
			},
			getLastAssistantText() {
				return "stuck prose";
			},
			dispose() {},
		};
		vi.spyOn(sdk, "createAgentSession").mockResolvedValue({ session: fakeSession } as never);
		const pending = subagentModule.runSubagentChild(
			{
				cwd: dir,
				agentDir: dir,
				getModel: () => ({}) as never,
				getModelRuntime: () => ({}) as never,
				createGatedBash: () => ({}) as never,
				createSessionContext: async () => ({ resourceLoader: {} as never, settingsManager: {} as never }),
				registry: {
					beginRun: () => ({ id: "child-hard", push: () => {}, finish: () => {} }),
				} as never,
				createVulnTools: () => [],
				getParentSessionId: () => "parent-1",
				getProjectId: () => undefined,
				permissions: defaultPermissions().main,
			},
			{ task: "stuck probe", maxTurns: 20, timeoutMs: 1000, timeoutGraceMs: 0 },
		);
		await vi.advanceTimersByTimeAsync(1000);
		const result = await pending;
		expect(abortCalls).toBe(1);
		expect(result.status).toBe("aborted");
		expect(result.failure).toBe("timeout");
		expect(result.timedOut).toBe(true);
	});

	test("runSubagentChild clears timeout timers after normal completion", async () => {
		vi.useFakeTimers();
		const dir = mkdtempSync(join(tmpdir(), "sentinel-subagent-timeout-done-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		let abortCalls = 0;
		const promptCalls: Array<{ text: string; options: unknown }> = [];
		const fakeSession = {
			extensionRunner: { hasHandlers: () => false, emit: async () => {} },
			bindExtensions: async () => {},
			subscribe: () => () => {},
			prompt(text: string, options?: unknown) {
				promptCalls.push({ text, options });
				return Promise.resolve();
			},
			async abort() {
				abortCalls += 1;
			},
			getSessionStats() {
				return { tokens: { input: 1, output: 2, total: 3 }, cost: 0 };
			},
			getLastAssistantText() {
				return 'FINAL_RESULT_JSON: {"outcome":"fact","content":"done"}';
			},
			dispose() {},
		};
		vi.spyOn(sdk, "createAgentSession").mockResolvedValue({ session: fakeSession } as never);
		const result = await subagentModule.runSubagentChild(
			{
				cwd: dir,
				agentDir: dir,
				getModel: () => ({}) as never,
				getModelRuntime: () => ({}) as never,
				createGatedBash: () => ({}) as never,
				createSessionContext: async () => ({ resourceLoader: {} as never, settingsManager: {} as never }),
				registry: {
					beginRun: () => ({ id: "child-done", push: () => {}, finish: () => {} }),
				} as never,
				createVulnTools: () => [],
				getParentSessionId: () => "parent-1",
				getProjectId: () => undefined,
				permissions: defaultPermissions().main,
			},
			{ task: "fast probe", maxTurns: 20, timeoutMs: 1000, timeoutGraceMs: 200 },
		);
		expect(result.status).toBe("done");
		expect(result.timedOut).toBeUndefined();
		await vi.advanceTimersByTimeAsync(5000);
		expect(promptCalls).toHaveLength(1);
		expect(abortCalls).toBe(0);
	});
});

describe("explore_intents tool", () => {
	test("claims synchronously before the first await and caps child concurrency", async () => {
		const claimed = [
			intentItem("i1", "first intent"),
			intentItem("i2", "second intent"),
			intentItem("i3", "third intent"),
		];
		const events: string[] = [];
		const port = fakeDispatchPort({ claimed, onClaim: () => events.push("claim") });
		let active = 0;
		let peak = 0;
		const requests: IntentChildRunRequest[] = [];
		const runner: IntentChildRunner = async (request) => {
			events.push(`run:${request.intentKey}`);
			active += 1;
			peak = Math.max(peak, active);
			requests.push(request);
			await new Promise((resolve) => setTimeout(resolve, 10));
			active -= 1;
			if (request.intentKey === "i1") {
				return {
					runId: "r1",
					status: "done",
					turns: 2,
					resultText: '```json\n{"outcome":"fact","fact_key":"f-1","content":"confirmed"}\n```',
				};
			}
			if (request.intentKey === "i2") {
				return {
					runId: "r2",
					status: "done",
					turns: 3,
					resultText: 'FINAL_RESULT_JSON: {"outcome":"dead_end","content":"dead"}',
				};
			}
			return {
				runId: "r3",
				status: "done",
				turns: 1,
				resultText: '{"outcome":"blocked","content":"need auth","requires":["need-auth","need-auth"]}',
			};
		};
		const tool = createExploreIntentsTool({
			port,
			runChild: runner,
			defaultMaxParallel: 2,
			defaultMaxTurns: 9,
			defaultEarlyReturn: false,
		});
		// Model-supplied max_turns is ignored: children always use the engine budget.
		const pending = tool.execute("call", { max_turns: 7 } as never, undefined, undefined, {} as never);
		// Synchronous claim: the port was called before execute hit its first await.
		expect(port.claimCalls).toHaveLength(1);
		expect(events[0]).toBe("claim");
		const raw = await pending;
		const rawText = raw.content.map((item) => (item.type === "text" ? item.text : "")).join("");
		expect(rawText).toContain("- [intent:i1] outcome=fact fact_key=f-1 status=done turns=2 writeback=ok");
		expect(rawText).toContain("- [intent:i2] outcome=dead_end status=done turns=3 writeback=ok");
		expect(rawText).toContain("- [intent:i3] outcome=blocked status=done turns=1 writeback=ok");
		expect(peak).toBe(2);
		expect(requests).toHaveLength(3);
		for (const request of requests) {
			expect(request.maxTurns).toBe(9);
			expect(request.timeoutMs).toBe(300_000);
			expect(request.timeoutGraceMs).toBe(45_000);
			expect(request.signal).toBeInstanceOf(AbortSignal);
			expect(request.task).toContain(request.intentKey);
			expect(request.task).toContain("主任务");
			expect(request.task).toContain("拿 RCE");
			expect(request.task).toContain("只读权限");
			expect(request.task).toContain("硬时间上限约 300 秒");
		}
		expect(port.claimCalls[0]).toMatchObject({ maxCount: 2 });
		expect(port.writebackCalls).toHaveLength(1);
		expect(port.writebackCalls[0]?.items).toEqual([
			{ op: "conclude", key: "i1", factKey: "f-1", content: "confirmed", source: "auto" },
			{ op: "upsert", kind: "dead_end", key: "i2", content: "dead", source: "auto" },
			{
				op: "upsert",
				kind: "intent",
				key: "i3",
				content: "need auth",
				status: "blocked",
				requires: ["need-auth"],
				source: "auto",
			},
		]);
		expect(port.releaseCalls).toEqual([{ assignmentId: "a1", intentKeys: ["i1", "i2", "i3"] }]);
		const details = raw.details as {
			kind: string;
			assignmentId: string;
			results: Array<Record<string, unknown>>;
		};
		expect(details.kind).toBe("explore-intents");
		expect(details.assignmentId).toBe("a1");
		expect(details.results).toEqual([
			{
				intentKey: "i1",
				runId: "r1",
				status: "done",
				turns: 2,
				outcome: "fact",
				factKey: "f-1",
				error: null,
			},
			{
				intentKey: "i2",
				runId: "r2",
				status: "done",
				turns: 3,
				outcome: "dead_end",
				factKey: null,
				error: null,
			},
			{
				intentKey: "i3",
				runId: "r3",
				status: "done",
				turns: 1,
				outcome: "blocked",
				factKey: null,
				error: null,
			},
		]);
	});

	test("uses env-provided defaults when args are omitted", async () => {
		const port = fakeDispatchPort({ claimed: [intentItem("i1", "probe")] });
		const requests: IntentChildRunRequest[] = [];
		const tool = createExploreIntentsTool({
			port,
			defaultMaxParallel: 6,
			defaultMaxTurns: 33,
			runChild: async (request) => {
				requests.push(request);
				return {
					runId: "r1",
					status: "done",
					resultText: '{"outcome":"inconclusive","content":"waiting"}',
					turns: 1,
				};
			},
		});
		const result = await callTool(tool, {});
		expect(port.claimCalls[0]).toMatchObject({ maxCount: 6 });
		expect(requests[0]?.maxTurns).toBe(33);
		expect(port.writebackCalls).toHaveLength(0);
		expect(port.releaseCalls).toEqual([{ assignmentId: "a1", intentKeys: ["i1"] }]);
		expect(result.isError).toBe(false);
		expect(result.details).toMatchObject({
			kind: "explore-intents",
			results: [
				{
					intentKey: "i1",
					runId: "r1",
					status: "done",
					turns: 1,
					outcome: "inconclusive",
					factKey: null,
					error: null,
				},
			],
			skipped: [],
		});
	});

	test("keeps inconclusive/malformed/error/throwing children open with no writeback", async () => {
		const claimed = [
			intentItem("i-inconcl", "maybe"),
			intentItem("i-malformed", "bad json"),
			intentItem("i-error", "fails"),
			intentItem("i-throw", "throws"),
		];
		const port = fakeDispatchPort({ claimed });
		const runner: IntentChildRunner = async (request) => {
			if (request.intentKey === "i-inconcl") {
				return {
					runId: "r-inc",
					status: "done",
					turns: 2,
					resultText: '{"outcome":"inconclusive","content":"not enough evidence"}',
				};
			}
			if (request.intentKey === "i-malformed") {
				return { runId: "r-bad", status: "done", turns: 1, resultText: "prose only" };
			}
			if (request.intentKey === "i-error") {
				return { runId: "r-err", status: "error", resultText: "", turns: 4, failure: "boom" };
			}
			throw new Error("kaboom");
		};
		const tool = createExploreIntentsTool({ port, runChild: runner });
		const result = await callTool(tool, { intent_keys: ["i-inconcl", "i-malformed", "i-error", "i-throw"] });
		expect(port.writebackCalls).toHaveLength(0);
		expect(port.releaseCalls).toEqual([
			{
				assignmentId: "a1",
				intentKeys: ["i-inconcl", "i-malformed", "i-error", "i-throw"],
			},
		]);
		expect(result.isError).toBe(false);
		const results = (result.details.results ?? []) as Array<Record<string, unknown>>;
		expect(results).toEqual([
			{
				intentKey: "i-inconcl",
				runId: "r-inc",
				status: "done",
				turns: 2,
				outcome: "inconclusive",
				factKey: null,
				error: null,
			},
			{
				intentKey: "i-malformed",
				runId: "r-bad",
				status: "done",
				turns: 1,
				outcome: "inconclusive",
				factKey: null,
				error: "missing final JSON outcome block",
			},
			{
				intentKey: "i-error",
				runId: "r-err",
				status: "error",
				turns: 4,
				outcome: "inconclusive",
				factKey: null,
				error: "boom",
			},
			{
				intentKey: "i-throw",
				runId: null,
				status: "error",
				turns: 0,
				outcome: "inconclusive",
				factKey: null,
				error: "kaboom",
			},
		]);
	});

	test("salvages aborted/error child outputs as partial outcomes or local-board hints", async () => {
		const claimed = [
			intentItem("i-fact-partial", "probe exec"),
			intentItem("i-json-partial", "probe json in partial"),
			intentItem("i-hint-partial", "capture flag before abort"),
		];
		const port = fakeDispatchPort({ claimed });
		const longOutput = `${"noise ".repeat(120)}flag{RCE_OK_PARTIAL}`;
		const runner: IntentChildRunner = async (request) => {
			if (request.intentKey === "i-fact-partial") {
				return {
					runId: "r-f1",
					status: "aborted",
					turns: 40,
					resultText: 'FINAL_RESULT_JSON: {"outcome":"fact","fact_key":"rce-partial","content":"found via exec"}',
				};
			}
			if (request.intentKey === "i-json-partial") {
				return {
					runId: "r-f2",
					status: "error",
					turns: 12,
					failure: "provider_error",
					resultText: "truncated prose",
					partialText: 'FINAL_RESULT_JSON: {"outcome":"dead_end","content":"partial dead end"}',
				};
			}
			return {
				runId: "r-f3",
				status: "aborted",
				turns: 40,
				resultText: "Still probing endpoint...",
				partialText: `最近工具输出：\n${longOutput}`,
			};
		};
		const tool = createExploreIntentsTool({ port, runChild: runner, defaultMaxParallel: 3 });
		const result = await callTool(tool, {});
		expect(result.isError).toBe(false);
		expect(port.writebackCalls).toHaveLength(1);
		expect(port.writebackCalls[0]?.items).toEqual([
			{ op: "conclude", key: "i-fact-partial", factKey: "rce-partial", content: "found via exec", source: "auto" },
			{ op: "upsert", kind: "dead_end", key: "i-json-partial", content: "partial dead end", source: "auto" },
			{
				op: "upsert",
				kind: "hint",
				key: "partial-i-hint-partial",
				content: expect.stringContaining("flag{RCE_OK_PARTIAL}"),
				source: "auto",
			},
		]);
		const hintContent = port.writebackCalls[0]?.items[2]?.content ?? "";
		expect(hintContent).toContain("[子代理中止前部分输出]");
		expect(hintContent.length).toBeLessThanOrEqual(500);
		const results = (result.details.results ?? []) as Array<Record<string, unknown>>;
		expect(results[0]).toMatchObject({
			intentKey: "i-fact-partial",
			runId: "r-f1",
			status: "aborted",
			turns: 40,
			outcome: "fact",
			factKey: "rce-partial",
			partial: true,
		});
		expect(results[1]).toMatchObject({
			intentKey: "i-json-partial",
			runId: "r-f2",
			status: "error",
			turns: 12,
			outcome: "dead_end",
			factKey: null,
			error: "provider_error",
			partial: true,
		});
		expect(results[2]).toMatchObject({
			intentKey: "i-hint-partial",
			runId: "r-f3",
			status: "aborted",
			turns: 40,
			outcome: "inconclusive",
			factKey: null,
			partialOutput: expect.stringContaining("flag{RCE_OK_PARTIAL}"),
		});
		expect(results[2]).not.toHaveProperty("partial");
		expect(result.text).toContain(
			"- [intent:i-fact-partial] outcome=fact fact_key=rce-partial status=aborted turns=40 partial=1 writeback=ok error=child aborted",
		);
		expect(result.text).toContain(
			"- [intent:i-json-partial] outcome=dead_end status=error turns=12 partial=1 writeback=ok error=provider_error",
		);
		expect(result.text).toContain(
			"- [intent:i-hint-partial] outcome=error status=aborted turns=40 writeback=ok error=child aborted",
		);
		expect(result.text).toContain("  partial_output[partial-i-hint-partial]:");
		expect(result.text).toContain("flag{RCE_OK_PARTIAL}");
	});

	test("returns early after the first fact, gives siblings a grace window, then aborts and salvages them", async () => {
		const claimed = [intentItem("i1", "first"), intentItem("i2", "second"), intentItem("i3", "queued")];
		const port = fakeDispatchPort({ claimed });
		const started: string[] = [];
		const requests: IntentChildRunRequest[] = [];
		let i2Aborted = false;
		const runner: IntentChildRunner = async (request) => {
			started.push(request.intentKey);
			requests.push(request);
			if (request.intentKey === "i1") {
				return {
					runId: "r1",
					status: "done",
					turns: 2,
					resultText: '{"outcome":"fact","fact_key":"f-early","content":"flag captured"}',
				};
			}
			await new Promise<void>((resolve) => {
				if (request.signal?.aborted) {
					i2Aborted = true;
					resolve();
					return;
				}
				request.signal?.addEventListener(
					"abort",
					() => {
						i2Aborted = true;
						resolve();
					},
					{ once: true },
				);
			});
			return {
				runId: "r2",
				status: "aborted",
				resultText: "",
				turns: 5,
				failure: "aborted",
				partialText: "最近工具输出：\nflag{EARLY_SALVAGE}",
			};
		};
		const tool = createExploreIntentsTool({
			port,
			runChild: runner,
			defaultMaxParallel: 2,
			defaultMaxTurns: 9,
			defaultChildTimeoutMs: 5000,
			defaultChildGraceMs: 200,
			defaultEarlyReturn: true,
			defaultEarlyReturnGraceMs: 20,
		});
		const result = await callTool(tool, {});
		expect(started).toEqual(["i1", "i2"]);
		expect(i2Aborted).toBe(true);
		expect(requests).toHaveLength(2);
		for (const request of requests) {
			expect(request.signal).toBeInstanceOf(AbortSignal);
			expect(request.timeoutMs).toBe(5000);
			expect(request.timeoutGraceMs).toBe(200);
			expect(request.task).toContain("硬时间上限约 5 秒");
			expect(request.task).toContain("宽限期");
		}
		expect(result.isError).toBe(false);
		expect(result.details).toMatchObject({
			kind: "explore-intents",
			earlyReturn: true,
			earlyReturnIntentKey: "i1",
		});
		expect(result.text).toContain("提前返回：intent:i1 产出 fact");
		expect(result.text).toContain("硬超时≤5秒+宽限");
		const results = (result.details.results ?? []) as Array<Record<string, unknown>>;
		expect(results[0]).toMatchObject({
			intentKey: "i1",
			runId: "r1",
			status: "done",
			outcome: "fact",
			factKey: "f-early",
			error: null,
		});
		expect(results[1]).toMatchObject({
			intentKey: "i2",
			runId: "r2",
			status: "aborted",
			turns: 5,
			outcome: "inconclusive",
			error: "aborted",
			partialOutput: expect.stringContaining("flag{EARLY_SALVAGE}"),
		});
		expect(results[2]).toMatchObject({
			intentKey: "i3",
			runId: null,
			status: "aborted",
			turns: 0,
			outcome: "inconclusive",
			error: "early-return",
		});
		expect(port.writebackCalls).toHaveLength(1);
		expect(port.writebackCalls[0]?.items).toEqual([
			{ op: "conclude", key: "i1", factKey: "f-early", content: "flag captured", source: "auto" },
			{
				op: "upsert",
				kind: "hint",
				key: "partial-i2",
				content: expect.stringContaining("flag{EARLY_SALVAGE}"),
				source: "auto",
			},
		]);
		expect(port.releaseCalls).toEqual([{ assignmentId: "a1", intentKeys: ["i1", "i2", "i3"] }]);
	});

	test("surfaces child wall-clock timeout and salvages partial output as a hint", async () => {
		const port = fakeDispatchPort({ claimed: [intentItem("i-timeout", "slow probe")] });
		const tool = createExploreIntentsTool({
			port,
			defaultChildTimeoutMs: 1000,
			defaultChildGraceMs: 100,
			runChild: async () => ({
				runId: "r-t",
				status: "aborted",
				turns: 9,
				failure: "timeout",
				timedOut: true,
				resultText: "still probing",
				partialText: "最近工具输出：\nflag{TIMEOUT_SALVAGE}",
			}),
		});
		const result = await callTool(tool, {});
		const results = (result.details.results ?? []) as Array<Record<string, unknown>>;
		expect(results[0]).toMatchObject({
			intentKey: "i-timeout",
			runId: "r-t",
			status: "aborted",
			turns: 9,
			outcome: "inconclusive",
			error: "timeout",
			timedOut: true,
			partialOutput: expect.stringContaining("flag{TIMEOUT_SALVAGE}"),
		});
		expect(result.text).toContain("timedOut=1");
		expect(result.text).toContain("error=timeout");
		expect(port.writebackCalls).toHaveLength(1);
		expect(port.writebackCalls[0]?.items).toEqual([
			{
				op: "upsert",
				kind: "hint",
				key: "partial-i-timeout",
				content: expect.stringContaining("flag{TIMEOUT_SALVAGE}"),
				source: "auto",
			},
		]);
	});

	test("propagates parent abort to active children and does not start queued intents", async () => {
		const controller = new AbortController();
		const claimed = [intentItem("i1", "first"), intentItem("i2", "second"), intentItem("i3", "third")];
		const port = fakeDispatchPort({ claimed });
		const started: string[] = [];
		const signals: Array<AbortSignal | undefined> = [];
		const runner: IntentChildRunner = async (request) => {
			started.push(request.intentKey);
			signals.push(request.signal);
			return await new Promise<IntentChildRunResult>((resolve) => {
				if (request.signal?.aborted) {
					resolve({ status: "aborted", resultText: "", turns: 0, failure: "aborted" });
					return;
				}
				request.signal?.addEventListener(
					"abort",
					() => resolve({ status: "aborted", resultText: "", turns: 1, failure: "aborted" }),
					{ once: true },
				);
			});
		};
		const tool = createExploreIntentsTool({ port, runChild: runner });
		const pending = callTool(tool, { intent_keys: ["i1", "i2", "i3"], max_parallel: 1 }, controller.signal);
		await vi.waitFor(() => expect(started).toEqual(["i1"]));
		expect(signals[0]).toBeInstanceOf(AbortSignal);
		expect(signals[0]).not.toBe(controller.signal);
		expect(signals[0]?.aborted).toBe(false);
		controller.abort();
		const result = await pending;
		expect(started).toEqual(["i1"]);
		expect(signals[0]?.aborted).toBe(true);
		expect(port.writebackCalls).toHaveLength(0);
		expect(port.releaseCalls).toEqual([{ assignmentId: "a1", intentKeys: ["i1", "i2", "i3"] }]);
		const results = (result.details.results ?? []) as Array<Record<string, unknown>>;
		expect(results.map((entry) => entry.status)).toEqual(["aborted", "aborted", "aborted"]);
		expect(results.every((entry) => entry.outcome === "inconclusive")).toBe(true);
		expect(results.map((entry) => entry.error)).toEqual(["aborted", "aborted", "aborted"]);
	});

	test("isolates per-item writeback failures and reports whole-batch failures as errors", async () => {
		const claimed = [intentItem("i1", "one"), intentItem("i2", "two")];
		const partialPort = fakeDispatchPort({
			claimed,
			writeback: (input) => ({
				board: makeBoard({ revision: 4 }),
				results: input.items.map((item, index) =>
					index === 0
						? { index, ok: true, op: item.op ?? "upsert" }
						: { index, ok: false, op: item.op ?? "upsert", error: "intent vanished" },
				),
				evicted: [],
				applied: 1,
			}),
		});
		const runner: IntentChildRunner = async (request) => ({
			runId: `r-${request.intentKey}`,
			status: "done",
			turns: 1,
			resultText: `{"outcome":"fact","fact_key":"f-${request.intentKey}","content":"ok"}`,
		});
		const partialTool = createExploreIntentsTool({ port: partialPort, runChild: runner });
		const partial = await callTool(partialTool, {});
		expect(partial.isError).toBe(false);
		const partialResults = (partial.details.results ?? []) as Array<Record<string, unknown>>;
		expect(partialResults).toEqual([
			{
				intentKey: "i1",
				runId: "r-i1",
				status: "done",
				turns: 1,
				outcome: "fact",
				factKey: "f-i1",
				error: null,
			},
			{
				intentKey: "i2",
				runId: "r-i2",
				status: "done",
				turns: 1,
				outcome: "fact",
				factKey: null,
				error: "intent vanished",
			},
		]);

		const failingPort = fakeDispatchPort({ claimed, writeback: () => ({ error: "board unavailable" }) });
		const failingTool = createExploreIntentsTool({ port: failingPort, runChild: runner });
		const failed = await callTool(failingTool, {});
		expect(failed.isError).toBe(true);
		const failedResults = (failed.details.results ?? []) as Array<Record<string, unknown>>;
		expect(failedResults.map((entry) => entry.factKey)).toEqual([null, null]);
		expect(failedResults.map((entry) => entry.error)).toEqual(["board unavailable", "board unavailable"]);
		expect(failingPort.releaseCalls).toHaveLength(1);
	});

	test("reports skipped and empty claims without launching children or releasing", async () => {
		const port = fakeDispatchPort({
			claimed: [],
			skipped: [{ intentKey: "i-blocked", reason: "blocked" }],
		});
		let calls = 0;
		const tool = createExploreIntentsTool({
			port,
			runChild: async () => {
				calls += 1;
				return { status: "done", resultText: "", turns: 0 };
			},
		});
		const result = await callTool(tool, {});
		expect(result.isError).toBe(false);
		expect(calls).toBe(0);
		expect(result.text).toContain("没有可认领的意图");
		expect(result.text).toContain("- [intent:i-blocked] skipped=blocked");
		expect(result.details).toMatchObject({
			kind: "explore-intents",
			assignmentId: "a1",
			results: [],
			skipped: [{ intentKey: "i-blocked", reason: "blocked" }],
		});
		expect(port.releaseCalls).toHaveLength(0);
	});

	test("checks for a configured model before claiming when using the built-in runner", async () => {
		const port = fakeDispatchPort({ claimed: [intentItem("i1", "one")] });
		const tool = createExploreIntentsTool({
			port,
			subagentOptions: {
				cwd: "/tmp",
				agentDir: "/tmp",
				getModel: () => undefined,
				getModelRuntime: () => undefined,
				createGatedBash: () => {
					throw new Error("should not create bash");
				},
				createSessionContext: async () => {
					throw new Error("should not create session context");
				},
				registry: {} as never,
				createVulnTools: () => [],
				getParentSessionId: () => "s",
				getProjectId: () => undefined,
				permissions: defaultPermissions().main,
			},
		});
		const result = await callTool(tool, {});
		expect(result.isError).toBe(true);
		expect(result.details.error).toBe("no-model");
		expect(port.claimCalls).toHaveLength(0);
	});

	test("tool description and guidelines require assignment opt-in while directing next-call adoption", () => {
		const tool = createExploreIntentsTool({
			port: fakeDispatchPort(),
			runChild: async () => ({ status: "done", resultText: "", turns: 0 }),
		});
		expect(tool.description).toContain("Only usable when the coordinator enabled parallel_intents");
		expect(tool.description).toContain("immediately call explore_intents next");
		const guidelines = (tool.promptGuidelines ?? []).join("\n");
		expect(guidelines).toContain("Only call explore_intents when the coordinator enabled parallel_intents");
		expect(guidelines).toContain("batch-record every candidate as an open local_board intent");
		expect(guidelines).toContain("explicit intent_keys claim all listed keys");
	});
});

describe("explore_intents mounting", () => {
	test("mounts by default for executors with spawn permission and local-board ports, and env off disables it", async () => {
		vi.stubEnv("SENTINEL_SWARM_INTENT_PROMPT", "");
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH", "off");
		const { runtime, cwd } = setupRuntime();
		const created = vi.spyOn(sdk, "createAgentSession");
		const boardPort = stubBoardPort(makeBoard());
		const dispatchPort = fakeDispatchPort({ claimed: [] });

		const off = await runtime.acquireMemberSession(
			memberOptions(cwd, { memberId: "m-off", localBoardPort: boardPort, intentDispatchPort: dispatchPort }),
		);
		expect(off.session.getActiveToolNames()).not.toContain("explore_intents");
		expect(off.session.getActiveToolNames()).toContain("spawn_agent");
		expect(created.mock.calls.at(-1)?.[0]?.customTools?.map((tool) => tool.name) ?? []).not.toContain(
			"explore_intents",
		);
		off.release();

		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH", "");
		expect(swarmIntentDispatchMode()).toBe("blocking");
		const on = await runtime.acquireMemberSession(
			memberOptions(cwd, { memberId: "m-on", localBoardPort: boardPort, intentDispatchPort: dispatchPort }),
		);
		expect(on.session.getActiveToolNames()).toContain("explore_intents");
		expect(on.session.getActiveToolNames()).toContain("spawn_agent");
		const onTool = created.mock.calls.at(-1)?.[0]?.customTools?.find((tool) => tool.name === "explore_intents");
		expect(onTool).toBeDefined();
		const properties = (onTool?.parameters as { properties?: Record<string, unknown> }).properties;
		expect(properties).toEqual(
			expect.objectContaining({
				intent_keys: expect.anything(),
				assignment_id: expect.anything(),
				max_parallel: expect.anything(),
				include_blocked: expect.anything(),
			}),
		);
		expect(properties).not.toHaveProperty("max_turns");
		on.release();

		const missingBoard = await runtime.acquireMemberSession(
			memberOptions(cwd, { memberId: "m-no-board", intentDispatchPort: dispatchPort }),
		);
		expect(missingBoard.session.getActiveToolNames()).not.toContain("explore_intents");
		missingBoard.release();

		const missingDispatch = await runtime.acquireMemberSession(
			memberOptions(cwd, { memberId: "m-no-dispatch", localBoardPort: boardPort }),
		);
		expect(missingDispatch.session.getActiveToolNames()).not.toContain("explore_intents");
		missingDispatch.release();

		const verifier = await runtime.acquireMemberSession(
			memberOptions(cwd, {
				memberId: "m-verifier",
				memberRole: "verifier",
				localBoardPort: boardPort,
				intentDispatchPort: dispatchPort,
			}),
		);
		expect(verifier.session.getActiveToolNames()).not.toContain("explore_intents");
		verifier.release();

		const noSpawn = setupRuntime({ spawnAgent: false });
		const blocked = await noSpawn.runtime.acquireMemberSession(
			memberOptions(noSpawn.cwd, {
				memberId: "m-nospawn",
				localBoardPort: boardPort,
				intentDispatchPort: dispatchPort,
			}),
		);
		expect(blocked.session.getActiveToolNames()).not.toContain("explore_intents");
		expect(blocked.session.getActiveToolNames()).not.toContain("spawn_agent");
		blocked.release();
	});

	test("reads dispatch concurrency and max turns env at session build", async () => {
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH", "blocking");
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_CONCURRENCY", "3");
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_MAX_TURNS", "7");
		expect(swarmIntentDispatchConcurrency()).toBe(3);
		expect(swarmIntentDispatchMaxTurns()).toBe(7);
		const { runtime, cwd } = setupRuntime();
		const boardPort = stubBoardPort(makeBoard());
		const dispatchPort = fakeDispatchPort({ claimed: [] });
		const created = vi.spyOn(sdk, "createAgentSession");
		const handle = await runtime.acquireMemberSession(
			memberOptions(cwd, { memberId: "m-env", localBoardPort: boardPort, intentDispatchPort: dispatchPort }),
		);
		expect(handle.session.getActiveToolNames()).toContain("explore_intents");
		expect(created.mock.calls.at(-1)?.[0]?.customTools?.some((tool) => tool.name === "explore_intents")).toBe(true);
		handle.release();
		// Values are re-read at call time, not cached at module load.
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_CONCURRENCY", "8");
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_MAX_TURNS", "60");
		expect(swarmIntentDispatchConcurrency()).toBe(8);
		expect(swarmIntentDispatchMaxTurns()).toBe(60);
	});

	test("inherits subagentMaxTurns when MAX_TURNS env is unset and ignores model max_turns", async () => {
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH", "blocking");
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_MAX_TURNS", "");
		const observedMaxTurns: number[] = [];
		const runChild = vi.spyOn(subagentModule, "runSubagentChild").mockImplementation(async (_options, request) => {
			observedMaxTurns.push(request.maxTurns ?? -1);
			return {
				runId: "run-1",
				status: "done",
				resultText: '{"outcome":"inconclusive","content":"probe"}',
				turns: 1,
				log: [],
			};
		});
		const invoke = async (
			runtime: SentinelRuntime,
			cwd: string,
			memberId: string,
			extra: Record<string, unknown> = {},
		): Promise<void> => {
			const dispatchPort = fakeDispatchPort({ claimed: [intentItem("i1", "first")] });
			const created = vi.spyOn(sdk, "createAgentSession");
			const handle = await runtime.acquireMemberSession(
				memberOptions(cwd, {
					memberId,
					localBoardPort: stubBoardPort(makeBoard()),
					intentDispatchPort: dispatchPort,
				}),
			);
			const tool = created.mock.calls.at(-1)?.[0]?.customTools?.find((entry) => entry.name === "explore_intents");
			if (!tool) throw new Error("missing explore_intents tool");
			await tool.execute("call", extra, undefined, undefined, {} as never);
			handle.release();
		};

		const defaultRuntime = setupRuntime();
		await invoke(defaultRuntime.runtime, defaultRuntime.cwd, "m-default");
		expect(observedMaxTurns.at(-1)).toBe(40);

		const customRuntime = setupRuntime({ subagentMaxTurns: 27 });
		await invoke(customRuntime.runtime, customRuntime.cwd, "m-custom");
		expect(observedMaxTurns.at(-1)).toBe(27);

		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_MAX_TURNS", "13");
		await invoke(customRuntime.runtime, customRuntime.cwd, "m-env");
		expect(observedMaxTurns.at(-1)).toBe(13);

		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH_MAX_TURNS", "");
		await invoke(customRuntime.runtime, customRuntime.cwd, "m-param", { max_turns: 9 });
		expect(observedMaxTurns.at(-1)).toBe(27);
		expect(runChild).toHaveBeenCalled();
	});
});
