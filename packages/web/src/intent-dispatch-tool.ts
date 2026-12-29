/**
 * `explore_intents` dispatcher tool for Swarm executors.
 *
 * Claims open intents from the executor's private local board, runs one
 * isolated sub-agent per intent through a bounded parallel pool, parses each
 * child's final JSON result and writes the batch back atomically through the
 * existing local-board port. Enabled by default;
 * SENTINEL_SWARM_INTENT_DISPATCH=off disables it.
 */

import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	SWARM_INTENT_CHILD_GRACE_DEFAULT_MS,
	SWARM_INTENT_CHILD_TIMEOUT_DEFAULT_MS,
	SWARM_INTENT_EARLY_RETURN_GRACE_DEFAULT_MS,
	swarmIntentDispatchChildGraceMs,
	swarmIntentDispatchChildTimeoutMs,
	swarmIntentDispatchEarlyReturn,
	swarmIntentDispatchEarlyReturnGraceMs,
} from "./intent-concurrency.ts";
import { DEFAULT_SUBAGENT_MAX_TURNS } from "./permissions.ts";
import type { SentinelSwarmLocalBoard, SentinelSwarmLocalBoardItem } from "./protocol.ts";
import { runSubagentChild, type SubagentChildRunResult, type SubagentToolOptions } from "./subagent.ts";
import {
	LOCAL_BOARD_LIMITS,
	LOCAL_BOARD_MAX_INTENT_REQUIRES,
	LOCAL_BOARD_MAX_ITEM_CHARS,
	LOCAL_BOARD_MAX_KEY_CHARS,
	type LocalBoardBatchInputItem,
	type LocalBoardBatchItemResult,
	type LocalBoardEvictedItem,
	normalizeLocalBoardKey,
} from "./swarm-local-board.ts";

export type IntentOutcomeKind = "fact" | "dead_end" | "blocked" | "inconclusive";

export interface IntentDispatchAssignmentContext {
	assignmentId: string;
	title: string;
	objective: string;
	target: string | null;
	scopeRules: string;
	criteria: string[];
	boardRevision: number;
	boardDigest: string;
	mirrorPath: string | null;
}

export type IntentDispatchSkipped = {
	intentKey: string;
	reason: string;
};

export interface IntentDispatchClaimInput {
	assignmentId?: string | null;
	/** Explicit keys to claim; omitted/empty means claim open intents on the active board. */
	intentKeys?: string[];
	maxCount: number;
	includeBlocked?: boolean;
}

export interface IntentDispatchClaimResult {
	error?: string;
	assignmentId?: string;
	context?: IntentDispatchAssignmentContext;
	claimed?: SentinelSwarmLocalBoardItem[];
	skipped?: IntentDispatchSkipped[];
}

export interface IntentDispatchWritebackInput {
	assignmentId: string;
	items: LocalBoardBatchInputItem[];
}

export interface IntentDispatchWritebackResult {
	error?: string;
	board?: SentinelSwarmLocalBoard;
	results?: LocalBoardBatchItemResult[];
	evicted?: LocalBoardEvictedItem[];
	applied?: number;
	mirrorPath?: string | null;
}

/**
 * Engine-backed port for one executor member. Claims are in-memory and made
 * synchronously so concurrent tool calls never claim the same intent; writes
 * delegate to the member's local-board port (ownership checks, mirror dirty).
 */
export interface SwarmIntentDispatchPort {
	claimLocalBoardIntents(
		input: IntentDispatchClaimInput,
	): IntentDispatchClaimResult | Promise<IntentDispatchClaimResult>;
	releaseLocalBoardIntentClaims(input: { assignmentId: string; intentKeys: string[] }): void | Promise<void>;
	writebackLocalBoardIntents(
		input: IntentDispatchWritebackInput,
	): IntentDispatchWritebackResult | Promise<IntentDispatchWritebackResult>;
}

export interface IntentChildRunRequest {
	intentKey: string;
	task: string;
	maxTurns: number;
	signal?: AbortSignal;
	/** Per-child wall-clock budget in ms (0/undefined disables). */
	timeoutMs?: number;
	/** Extra grace after timeoutMs before aborting. */
	timeoutGraceMs?: number;
}

export interface IntentChildRunResult {
	runId?: string;
	status: SubagentChildRunResult["status"];
	resultText: string;
	turns: number;
	failure?: string;
	/** True when the wall-clock timeout aborted the child. */
	timedOut?: boolean;
	/** Best-effort assistant text and recent tool output captured before an abort/error. */
	partialText?: string;
}

export type IntentChildRunner = (request: IntentChildRunRequest) => Promise<IntentChildRunResult>;

export interface ExploreIntentsToolOptions {
	port: SwarmIntentDispatchPort;
	/** Shared child options used by the built-in runner (same as spawn_agent). */
	subagentOptions?: SubagentToolOptions;
	/** Test seam: replaces the child runner without creating real sessions. */
	runChild?: IntentChildRunner;
	defaultMaxParallel?: number;
	defaultMaxTurns?: number;
	/** Per-child wall-clock budget in ms; 0 disables. Defaults to env / 5 min. */
	defaultChildTimeoutMs?: number;
	/** Extra grace after the budget before aborting. Defaults to env / 45s. */
	defaultChildGraceMs?: number;
	/** Return early after the first fact and cancel trailing children. Defaults on. */
	defaultEarlyReturn?: boolean;
	/** Grace for siblings after the first fact before aborting. Defaults to env / 30s. */
	defaultEarlyReturnGraceMs?: number;
}

const exploreIntentsSchema = Type.Object({
	intent_keys: Type.Optional(
		Type.Array(Type.String({ maxLength: 64 }), {
			maxItems: 40,
			description:
				"Optional explicit intent keys to explore; explicit keys are all claimed (the worker pool still caps concurrent children at max_parallel). Omitted/empty claims open unblocked intents on the active assignment board up to max_parallel (most recent first).",
		}),
	),
	assignment_id: Type.Optional(
		Type.String({
			maxLength: 200,
			description: "Owned assignment id; omitted uses your current active assignment.",
		}),
	),
	max_parallel: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: 8,
			description: "Maximum concurrent child sub-agents (default 4, clamped 1..8).",
		}),
	),
	include_blocked: Type.Optional(
		Type.Boolean({
			description: "Also claim intents whose status is blocked (default false).",
		}),
	),
});

interface ParsedIntentResult {
	outcome: IntentOutcomeKind;
	factKey: string | null;
	content: string;
	requires: string[];
	error?: string;
}

interface IntentRunState {
	intent: SentinelSwarmLocalBoardItem;
	run: IntentChildRunResult | null;
	parsed: ParsedIntentResult;
	error: string | null;
	writebackError: string | null;
	writebackOk: boolean;
	factKey: string | null;
	batchIndex: number | null;
	/** True when an aborted/error child still produced a parseable concrete outcome. */
	partialOutcome: boolean;
	/** Condensed salvage text for an aborted/error child without a parseable outcome. */
	partialOutput: string | null;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function clampInt(raw: number | undefined, fallback: number, min: number, max: number): number {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
	return Math.min(max, Math.max(min, Math.floor(raw)));
}

function isThenable<T>(value: T | Promise<T>): value is Promise<T> {
	return (
		(typeof value === "object" || typeof value === "function") &&
		value !== null &&
		typeof (value as { then?: unknown }).then === "function"
	);
}

function balancedObjectAt(text: string, start: number): string | null {
	if (text[start] !== "{") return null;
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let index = start; index < text.length; index += 1) {
		const ch = text[index];
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') {
			inString = true;
			continue;
		}
		if (ch === "{") depth += 1;
		else if (ch === "}") {
			depth -= 1;
			if (depth === 0) return text.slice(start, index + 1);
			if (depth < 0) return null;
		}
	}
	return null;
}

function scanBalancedObjects(text: string, baseIndex: number): Array<{ index: number; raw: string }> {
	const objects: Array<{ index: number; raw: string }> = [];
	for (let index = 0; index < text.length; index += 1) {
		if (text[index] !== "{") continue;
		const raw = balancedObjectAt(text, index);
		if (!raw) continue;
		objects.push({ index: baseIndex + index, raw });
		index += raw.length - 1;
	}
	return objects;
}

function collectJsonCandidates(text: string): Array<{ index: number; raw: string }> {
	const candidates: Array<{ index: number; raw: string }> = [];
	const fencePattern = /```(?:json|jsonc)?\s*([\s\S]*?)```/gi;
	for (const match of text.matchAll(fencePattern)) {
		const content = match[1] ?? "";
		const matchIndex = match.index ?? 0;
		const contentIndex = match[0].indexOf(content, 3);
		const baseIndex = matchIndex + (contentIndex >= 0 ? contentIndex : 3);
		const trimmed = content.trim();
		if (trimmed) candidates.push({ index: baseIndex, raw: trimmed });
		for (const object of scanBalancedObjects(content, baseIndex)) {
			candidates.push(object);
		}
	}
	const markerPattern = /FINAL_RESULT_JSON\s*[:：]?\s*/gi;
	for (const match of text.matchAll(markerPattern)) {
		const start = (match.index ?? 0) + match[0].length;
		const braceIndex = text.indexOf("{", start);
		if (braceIndex < 0) continue;
		const raw = balancedObjectAt(text, braceIndex);
		if (raw) candidates.push({ index: braceIndex, raw });
	}
	for (const object of scanBalancedObjects(text, 0)) {
		candidates.push(object);
	}
	return candidates.sort((a, b) => b.index - a.index);
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
		return parsed as Record<string, unknown>;
	} catch {
		return null;
	}
}

function normalizeOutcome(raw: unknown): IntentOutcomeKind | null {
	if (typeof raw !== "string") return null;
	const value = raw.trim().toLowerCase().replace(/-/g, "_");
	if (value === "fact" || value === "dead_end" || value === "blocked" || value === "inconclusive") return value;
	if (value === "deadend") return "dead_end";
	return null;
}

function clipIntentContent(raw: string): string {
	const normalized = raw.trim().replace(/\r\n?/g, "\n");
	if (normalized.length <= LOCAL_BOARD_MAX_ITEM_CHARS) return normalized;
	return `${normalized.slice(0, LOCAL_BOARD_MAX_ITEM_CHARS - 1)}…`;
}

const PARTIAL_HINT_PREFIX = "[子代理中止前部分输出] ";

/** Deterministic hint key for salvaged partial child output, capped to the local-board key limit. */
function partialHintKey(intentKey: string): string {
	const raw = `partial-${intentKey}`;
	if (raw.length <= LOCAL_BOARD_MAX_KEY_CHARS) return normalizeLocalBoardKey(raw);
	let hash = 2166136261;
	for (let index = 0; index < intentKey.length; index += 1) {
		hash ^= intentKey.charCodeAt(index);
		hash = Math.imul(hash, 16777619);
	}
	const suffix = `-${(hash >>> 0).toString(36)}`;
	return normalizeLocalBoardKey(`${raw.slice(0, LOCAL_BOARD_MAX_KEY_CHARS - suffix.length)}${suffix}`);
}

/** Collapse partial child text into one bounded line, keeping head context and the tail evidence. */
function condensePartialOutput(
	raw: string,
	maxChars = LOCAL_BOARD_MAX_ITEM_CHARS - PARTIAL_HINT_PREFIX.length,
): string {
	const singleLine = raw.trim().replace(/\s+/g, " ");
	if (singleLine.length <= maxChars) return singleLine;
	const headChars = Math.min(160, Math.floor(maxChars / 3));
	const tailChars = Math.max(1, maxChars - headChars - 3);
	return `${singleLine.slice(0, headChars)} … ${singleLine.slice(-tailChars)}`;
}

function normalizeOptionalFactKey(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (!trimmed) return null;
	try {
		return normalizeLocalBoardKey(trimmed);
	} catch {
		return null;
	}
}

function normalizeIntentRequires(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	const keys: string[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		if (typeof entry !== "string") continue;
		let key: string;
		try {
			key = normalizeLocalBoardKey(entry);
		} catch {
			continue;
		}
		const lower = key.toLowerCase();
		if (seen.has(lower)) continue;
		if (keys.length >= LOCAL_BOARD_MAX_INTENT_REQUIRES) break;
		seen.add(lower);
		keys.push(key);
	}
	return keys;
}

/** Parse the last outcome-bearing JSON object from a child's final text; malformed output falls back to inconclusive. */
export function parseIntentChildResult(rawText: string): ParsedIntentResult {
	const text = rawText ?? "";
	const candidates = collectJsonCandidates(text);
	let chosen: Record<string, unknown> | null = null;
	for (const candidate of candidates) {
		const object = parseJsonObject(candidate.raw);
		if (!object) continue;
		if (!("outcome" in object)) continue;
		chosen = object;
		break;
	}
	if (!chosen) {
		return {
			outcome: "inconclusive",
			factKey: null,
			content: "",
			requires: [],
			error: text.trim() ? "missing final JSON outcome block" : "empty child result",
		};
	}
	const outcome = normalizeOutcome(chosen.outcome);
	const content = typeof chosen.content === "string" ? clipIntentContent(chosen.content) : "";
	const requires = normalizeIntentRequires(chosen.requires);
	if (!outcome) {
		return {
			outcome: "inconclusive",
			factKey: null,
			content,
			requires,
			error: `invalid outcome: ${String(chosen.outcome)}`,
		};
	}
	if (outcome !== "inconclusive" && !content) {
		return {
			outcome: "inconclusive",
			factKey: null,
			content: "",
			requires,
			error: `outcome "${outcome}" missing content`,
		};
	}
	return {
		outcome,
		factKey: normalizeOptionalFactKey(chosen.fact_key ?? chosen.factKey),
		content,
		requires,
	};
}

export function buildIntentChildTask(
	context: IntentDispatchAssignmentContext,
	intent: SentinelSwarmLocalBoardItem,
	options: { timeoutMs?: number; graceMs?: number } = {},
): string {
	const criteria =
		context.criteria.length > 0
			? context.criteria.map((item, index) => `${index + 1}. ${item}`).join("\n")
			: "（无）";
	const requiresSuffix =
		intent.requires && intent.requires.length > 0 ? `（等待事实：${intent.requires.join(", ")}）` : "";
	const mirrorLine = context.mirrorPath
		? `完整只读镜像：${context.mirrorPath}`
		: "完整只读镜像：暂无（以 local_board action=get 为准）";
	const timeoutMs =
		typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
			? Math.floor(options.timeoutMs)
			: 0;
	const graceMs =
		typeof options.graceMs === "number" && Number.isFinite(options.graceMs) && options.graceMs > 0
			? Math.floor(options.graceMs)
			: 0;
	const timeLimitLine =
		timeoutMs > 0
			? `4. 时间限制：单个子代理硬时间上限约 ${Math.max(1, Math.round(timeoutMs / 1000))} 秒（到 80% 会收到收尾提醒${graceMs > 0 ? `，到点后约 ${Math.max(1, Math.round(graceMs / 1000))} 秒宽限期后中止` : "，到点即中止"}）；中止前已有的助手文本、最近工具输出与工作区证据文件会保留。一旦拿到关键证据或结论，立刻把要点写入带 intent_key 前缀的唯一证据文件（如 <intent_key>-evidence.txt），不要等到最后；接近上限时立即停止探索并输出最终 JSON。`
			: "4. 一旦拿到关键证据或结论，立刻把要点写入带 intent_key 前缀的唯一证据文件（如 <intent_key>-evidence.txt），不要等到最后；接近轮次上限时优先立即输出最终 JSON 保留已发现结果，避免被中止丢失。";
	return [
		"【意图并发探索任务】",
		`intent_key: ${intent.key}`,
		"",
		"分工上下文：",
		`- 分工 id：${context.assignmentId}`,
		`- 标题：${context.title}`,
		`- 目标：${context.objective}`,
		`- 目标对象：${context.target?.trim() || "（未指定，严格遵循分工目标与范围）"}`,
		`- 范围与禁止事项：${context.scopeRules.trim() || "（无额外约束）"}`,
		"- 验收标准：",
		criteria,
		"",
		"当前私有小黑板摘要（只读）：",
		context.boardDigest || "（空）",
		mirrorLine,
		"",
		`你的探索意图 [intent:${intent.key}]（status=${intent.status === "blocked" ? "blocked" : "open"}${requiresSuffix}）：`,
		intent.content,
		"",
		"执行要求：",
		"1. 仅围绕本意图在分工范围与授权内工作；多条子代理可能并发共享同一工作目录，请使用带 intent_key 前缀的唯一临时文件名/目录，避免争用同一账号、端口、会话或目标状态。",
		"2. 你对 local_board 只有只读权限，也没有 swarm_* 工具，不能再派生子代理；不要声称已写入小黑板，不要重复摘要中已排除的 dead_end。",
		"3. 结束时必须在最终回复末尾给出如下 JSON（JSON 代码块或 FINAL_RESULT_JSON: 前缀）；父执行者会据此自动写回小黑板：",
		'{"outcome":"fact|dead_end|blocked|inconclusive","fact_key":"可选<=64字符，默认使用 intent_key","content":"<=500字符结论与关键证据","requires":["若 blocked，列出需要的 fact key，最多 8 个"],"evidence":["可选：文件/命令/URL 等具体证据引用"]}',
		"- fact：确证新事实（自动 conclude 并写入事实）；dead_end：方向证伪或无路（自动写入同名 dead_end 并关闭本意图）；blocked：缺少前置条件/授权（自动标记 blocked 并记录 requires）；inconclusive：未完成/证据不足（意图保持 open）。",
		"- content 必须 <=500 字符；长日志写入唯一命名的工作区文件并在 content/evidence 中引用路径。",
		timeLimitLine,
	].join("\n");
}

function formatSkippedLines(skipped: readonly IntentDispatchSkipped[]): string[] {
	return skipped.map((item) => `- [intent:${item.intentKey}] skipped=${item.reason}`);
}

export function createExploreIntentsTool(
	options: ExploreIntentsToolOptions,
): ToolDefinition<typeof exploreIntentsSchema> {
	const defaultMaxParallel = clampInt(options.defaultMaxParallel, 4, 1, 8);
	const defaultMaxTurns = clampInt(options.defaultMaxTurns, DEFAULT_SUBAGENT_MAX_TURNS, 1, 60);
	const defaultChildTimeoutMs = clampInt(
		options.defaultChildTimeoutMs ?? swarmIntentDispatchChildTimeoutMs(),
		SWARM_INTENT_CHILD_TIMEOUT_DEFAULT_MS,
		0,
		3_600_000,
	);
	const defaultChildGraceMs = clampInt(
		options.defaultChildGraceMs ?? swarmIntentDispatchChildGraceMs(),
		SWARM_INTENT_CHILD_GRACE_DEFAULT_MS,
		0,
		300_000,
	);
	const earlyReturnEnabled = options.defaultEarlyReturn ?? swarmIntentDispatchEarlyReturn();
	const earlyReturnGraceMs = clampInt(
		options.defaultEarlyReturnGraceMs ?? swarmIntentDispatchEarlyReturnGraceMs(),
		SWARM_INTENT_EARLY_RETURN_GRACE_DEFAULT_MS,
		0,
		120_000,
	);
	const builtInRunner: IntentChildRunner | undefined = options.subagentOptions
		? async (request) => {
				const subagentOptions = options.subagentOptions;
				if (!subagentOptions) {
					return { status: "error", resultText: "", turns: 0, failure: "no-subagent-options" };
				}
				const result = await runSubagentChild(subagentOptions, {
					task: request.task,
					maxTurns: request.maxTurns,
					...(request.signal ? { signal: request.signal } : {}),
					...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
					...(request.timeoutGraceMs !== undefined ? { timeoutGraceMs: request.timeoutGraceMs } : {}),
				});
				return {
					...(result.runId ? { runId: result.runId } : {}),
					status: result.status,
					resultText: result.resultText,
					turns: result.turns,
					...(result.failure !== undefined ? { failure: result.failure } : {}),
					...(result.timedOut ? { timedOut: true } : {}),
					...(result.partialText ? { partialText: result.partialText } : {}),
				};
			}
		: undefined;

	return defineTool({
		name: "explore_intents",
		label: "Explore intents in parallel",
		description:
			"Parallel exploration for a single assignment. Only usable when the coordinator enabled parallel_intents for the target assignment; otherwise claims are rejected and you should continue sequentially. When enabled and you have 2+ open candidate directions (or one long-running independent direction): record all candidate directions as open intents on your private local board first (one batched local_board upsert), then immediately call explore_intents next. It claims up to max_parallel most-recent open unblocked intents when intent_keys is omitted (explicit intent_keys are all claimed; the worker pool caps concurrent children at max_parallel), runs one isolated sub-agent per intent in parallel, and writes the batch back in one atomic operation (fact -> conclude, dead_end -> dead_end with the same key closing the intent, blocked -> blocked intent with requires, inconclusive/error -> keep open). Children receive the assignment context, intent, board digest and final JSON contract; they get read-only local_board, no swarm_* tools and cannot delegate further. The child turn cap is fixed to your session's subagent turn budget (default 40) and cannot be lowered by tool arguments. Child runs also have a wall-clock timeout (default ~5 min: a wrap-up reminder is steered at 80%, then abort after a short grace; partial output and workspace evidence are salvaged). When early return is enabled, the batch returns as soon as one child produces a decisive fact after a short sibling grace, leaving unstarted intents open.",
		promptSnippet:
			"Claim open local-board intents and explore them in parallel with automatic writeback (only when parallel_intents is enabled on the assignment)",
		promptGuidelines: [
			"Only call explore_intents when the coordinator enabled parallel_intents on the target assignment; when enabled and 2+ candidate directions exist (or one long independent direction), batch-record every candidate as an open local_board intent first, then call explore_intents next in the same turn",
			"Omit intent_keys to auto-claim up to max_parallel most-recent open unblocked intents; explicit intent_keys claim all listed keys while max_parallel still bounds concurrent children. Do not manually spawn_agent the same intents",
			"Each child must finish with a JSON block containing outcome (fact|dead_end|blocked|inconclusive), fact_key?, content <=500 chars, requires? and evidence?; the tool writes the batch back automatically",
			"Children have a fixed wall-clock timeout and the tool returns early on the first fact; unfinished intents stay open for a focused follow-up call",
			"Keep unique filenames and accounts across parallel children, and avoid re-exploring dead ends already on the local board",
		],
		parameters: exploreIntentsSchema,
		executionMode: "parallel",
		async execute(_toolCallId, params, signal): Promise<AgentToolResult> {
			const maxParallel = clampInt(params.max_parallel, defaultMaxParallel, 1, 8);
			const maxTurns = defaultMaxTurns;
			const childTimeoutMs = defaultChildTimeoutMs;
			const runner = options.runChild ?? builtInRunner;
			if (!runner) {
				return {
					content: [{ type: "text", text: "explore_intents 未配置子代理运行器" }],
					details: { kind: "explore-intents", error: "no-runner", results: [], skipped: [] },
					isError: true,
				};
			}
			// Check model availability before claiming so a misconfigured endpoint
			// does not occupy intents that no child can run.
			if (!options.runChild && options.subagentOptions) {
				const model = options.subagentOptions.getModel();
				const modelRuntime = options.subagentOptions.getModelRuntime();
				if (!model || !modelRuntime) {
					return {
						content: [
							{ type: "text", text: "No model configured for sub-agents. Configure the endpoint first." },
						],
						details: { kind: "explore-intents", error: "no-model", results: [], skipped: [] },
						isError: true,
					};
				}
			}
			const explicitKeys = params.intent_keys && params.intent_keys.length > 0 ? params.intent_keys : undefined;
			const claimInput: IntentDispatchClaimInput = {
				...(params.assignment_id?.trim() ? { assignmentId: params.assignment_id.trim() } : {}),
				...(explicitKeys ? { intentKeys: explicitKeys } : {}),
				maxCount: maxParallel,
				...(params.include_blocked !== undefined ? { includeBlocked: params.include_blocked } : {}),
			};
			// Claim synchronously before the first await so concurrent tool calls
			// in the same assistant message cannot claim the same intents.
			let claim: IntentDispatchClaimResult;
			try {
				const raw = options.port.claimLocalBoardIntents(claimInput);
				claim = isThenable(raw) ? await raw : raw;
			} catch (error) {
				return {
					content: [{ type: "text", text: `认领私有小黑板意图失败：${errorMessage(error)}` }],
					details: { kind: "explore-intents", error: errorMessage(error), results: [], skipped: [] },
					isError: true,
				};
			}
			if (claim.error || !claim.context) {
				const failure = claim.error ?? "未知错误";
				return {
					content: [{ type: "text", text: `认领私有小黑板意图失败：${failure}` }],
					details: {
						kind: "explore-intents",
						assignmentId: claim.assignmentId ?? null,
						boardRevision: claim.context?.boardRevision ?? null,
						results: [],
						skipped: claim.skipped ?? [],
						error: failure,
					},
					isError: true,
				};
			}
			const context = claim.context;
			const claimed = claim.claimed ?? [];
			const skipped = claim.skipped ?? [];
			if (claimed.length === 0) {
				const skipLines = formatSkippedLines(skipped);
				const header = `没有可认领的意图（分工 ${context.assignmentId}，rev ${context.boardRevision}）。`;
				return {
					content: [
						{
							type: "text",
							text: [
								header,
								...(skipLines.length > 0 ? [`跳过 ${skipped.length} 条：`, ...skipLines] : []),
							].join("\n"),
						},
					],
					details: {
						kind: "explore-intents",
						assignmentId: context.assignmentId,
						boardRevision: context.boardRevision,
						results: [],
						skipped,
					},
				};
			}

			const states: IntentRunState[] = claimed.map((intent) => ({
				intent,
				run: null,
				parsed: { outcome: "inconclusive", factKey: null, content: "", requires: [] },
				error: null,
				writebackError: null,
				writebackOk: false,
				factKey: null,
				batchIndex: null,
				partialOutcome: false,
				partialOutput: null,
			}));
			const childAbort = new AbortController();
			const onParentAbort = (): void => {
				childAbort.abort();
			};
			if (signal?.aborted) childAbort.abort();
			else signal?.addEventListener("abort", onParentAbort, { once: true });

			let earlyReturnTriggered = false;
			let earlyReturnKey: string | null = null;
			let earlyReturnTimer: ReturnType<typeof setTimeout> | null = null;
			const triggerEarlyReturn = (intentKey: string): void => {
				if (!earlyReturnEnabled || earlyReturnTriggered || childAbort.signal.aborted) return;
				earlyReturnTriggered = true;
				earlyReturnKey = intentKey;
				if (earlyReturnGraceMs <= 0) {
					childAbort.abort();
					return;
				}
				earlyReturnTimer = setTimeout(() => {
					earlyReturnTimer = null;
					if (!childAbort.signal.aborted) childAbort.abort();
				}, earlyReturnGraceMs);
			};
			let nextIndex = 0;
			const runOne = async (state: IntentRunState): Promise<void> => {
				if (childAbort.signal.aborted) {
					const failure = earlyReturnTriggered ? "early-return" : "aborted";
					state.run = { status: "aborted", resultText: "", turns: 0, failure };
					state.error = failure;
					return;
				}
				try {
					const run = await runner({
						intentKey: state.intent.key,
						task: buildIntentChildTask(context, state.intent, {
							timeoutMs: childTimeoutMs,
							graceMs: defaultChildGraceMs,
						}),
						maxTurns,
						signal: childAbort.signal,
						...(childTimeoutMs > 0 ? { timeoutMs: childTimeoutMs, timeoutGraceMs: defaultChildGraceMs } : {}),
					});
					state.run = run;
					if (run.status !== "done") {
						state.error =
							run.failure ??
							(run.timedOut ? "timeout" : run.status === "aborted" ? "child aborted" : "child error");
						let parsed = parseIntentChildResult(run.resultText);
						if (parsed.outcome === "inconclusive" && run.partialText) {
							const fallback = parseIntentChildResult(run.partialText);
							if (fallback.outcome !== "inconclusive") parsed = fallback;
						}
						state.parsed = parsed;
						if (parsed.outcome !== "inconclusive") {
							state.partialOutcome = true;
						} else {
							const primaryText = parsed.content || run.resultText;
							const rawPartial = [primaryText, run.partialText]
								.filter((part): part is string => typeof part === "string" && part.trim().length > 0)
								.join("\n");
							const condensed = condensePartialOutput(rawPartial);
							if (condensed) state.partialOutput = condensed;
						}
						if (parsed.outcome === "fact") triggerEarlyReturn(state.intent.key);
						return;
					}
					const parsed = parseIntentChildResult(run.resultText);
					state.parsed = parsed;
					if (parsed.error) state.error = parsed.error;
					if (parsed.outcome === "fact") triggerEarlyReturn(state.intent.key);
				} catch (error) {
					const failure = errorMessage(error);
					state.run = { status: "error", resultText: "", turns: 0, failure };
					state.error = failure;
					state.parsed = { outcome: "inconclusive", factKey: null, content: "", requires: [] };
				}
			};
			const worker = async (): Promise<void> => {
				while (true) {
					if (earlyReturnTriggered || childAbort.signal.aborted) return;
					const index = nextIndex;
					nextIndex += 1;
					const state = states[index];
					if (!state) return;
					await runOne(state);
				}
			};
			let writebackBoard: SentinelSwarmLocalBoard | undefined;
			let writebackMirrorPath: string | null | undefined;
			let wholeWritebackFailure: string | null = null;
			let wroteBatch = false;
			try {
				const workerCount = Math.min(maxParallel, states.length);
				await Promise.all(Array.from({ length: workerCount }, () => worker()));
				if (earlyReturnTimer) {
					clearTimeout(earlyReturnTimer);
					earlyReturnTimer = null;
				}
				for (const state of states) {
					if (state.run) continue;
					const failure = earlyReturnTriggered
						? "early-return"
						: childAbort.signal.aborted
							? "aborted"
							: "not-started";
					state.run = { status: "aborted", resultText: "", turns: 0, failure };
					state.error = failure;
				}

				const batchMappings: Array<{ stateIndex: number; item: LocalBoardBatchInputItem }> = [];
				for (const [stateIndex, state] of states.entries()) {
					if (!state.run) continue;
					const outcome = state.parsed.outcome;
					const intentKey = state.intent.key;
					if (outcome === "inconclusive") {
						if (state.run.status === "done" || !state.partialOutput) continue;
						state.batchIndex = batchMappings.length;
						batchMappings.push({
							stateIndex,
							item: {
								op: "upsert",
								kind: "hint",
								key: partialHintKey(intentKey),
								content: clipIntentContent(`${PARTIAL_HINT_PREFIX}${state.partialOutput}`),
								source: "auto",
							},
						});
						continue;
					}
					if (state.run.status !== "done" && !state.partialOutcome) continue;
					let item: LocalBoardBatchInputItem;
					if (outcome === "fact") {
						item = {
							op: "conclude",
							key: intentKey,
							...(state.parsed.factKey ? { factKey: state.parsed.factKey } : {}),
							content: state.parsed.content,
							source: "auto",
						};
					} else if (outcome === "dead_end") {
						item = {
							op: "upsert",
							kind: "dead_end",
							key: intentKey,
							content: state.parsed.content,
							source: "auto",
						};
					} else {
						item = {
							op: "upsert",
							kind: "intent",
							key: intentKey,
							content: state.parsed.content,
							status: "blocked",
							requires: state.parsed.requires,
							source: "auto",
						};
					}
					state.batchIndex = batchMappings.length;
					batchMappings.push({ stateIndex, item });
				}

				if (batchMappings.length > 0) {
					wroteBatch = true;
					try {
						const result = await options.port.writebackLocalBoardIntents({
							assignmentId: context.assignmentId,
							items: batchMappings.map((entry) => entry.item),
						});
						writebackBoard = result.board;
						writebackMirrorPath = result.mirrorPath;
						if (result.error || !result.board) {
							wholeWritebackFailure = result.error ?? "writeback failed";
						} else {
							const itemResults = result.results ?? [];
							for (const mapping of batchMappings) {
								const state = states[mapping.stateIndex];
								if (!state) continue;
								const itemResult = itemResults.find((entry) => entry.index === state.batchIndex);
								if (itemResult?.ok) {
									state.writebackOk = true;
									if (state.parsed.outcome === "fact") {
										state.factKey = state.parsed.factKey ?? state.intent.key;
									}
								} else {
									state.writebackError = itemResult?.error ?? "writeback result missing";
								}
							}
						}
					} catch (error) {
						wholeWritebackFailure = errorMessage(error);
					}
					if (wholeWritebackFailure) {
						for (const mapping of batchMappings) {
							const state = states[mapping.stateIndex];
							if (state && !state.writebackOk) state.writebackError = wholeWritebackFailure;
						}
					}
				}
			} finally {
				if (earlyReturnTimer) {
					clearTimeout(earlyReturnTimer);
					earlyReturnTimer = null;
				}
				signal?.removeEventListener("abort", onParentAbort);
				const claimedKeys = claimed.map((item) => item.key);
				if (claimedKeys.length > 0) {
					try {
						await options.port.releaseLocalBoardIntentClaims({
							assignmentId: context.assignmentId,
							intentKeys: claimedKeys,
						});
					} catch {
						// Best-effort release; the claim set is dropped when the session is rebuilt.
					}
				}
			}

			const results = states.map((state) => {
				const run = state.run;
				const combinedError = [state.error, state.writebackError]
					.filter((entry): entry is string => Boolean(entry))
					.join("; ");
				return {
					intentKey: state.intent.key,
					runId: run?.runId ?? null,
					status: run?.status ?? "aborted",
					turns: run?.turns ?? 0,
					outcome: state.parsed.outcome,
					factKey: state.factKey,
					error: combinedError || null,
					...(run?.timedOut ? { timedOut: true } : {}),
					...(state.partialOutcome ? { partial: true } : {}),
					...(state.partialOutput ? { partialOutput: state.partialOutput } : {}),
				};
			});
			const counts: Record<IntentOutcomeKind, number> = {
				fact: 0,
				dead_end: 0,
				blocked: 0,
				inconclusive: 0,
			};
			let writebackFailed = 0;
			for (const state of states) {
				counts[state.parsed.outcome] += 1;
				if (state.writebackError) writebackFailed += 1;
			}
			const finalRevision = writebackBoard?.revision ?? context.boardRevision;
			const timeoutLabel =
				childTimeoutMs > 0
					? `，硬超时≤${Math.max(1, Math.round(childTimeoutMs / 1000))}秒${defaultChildGraceMs > 0 ? `+宽限${Math.max(1, Math.round(defaultChildGraceMs / 1000))}秒` : ""}`
					: "";
			const lines = [
				`并行探索完成：认领 ${claimed.length} 条意图（并发≤${maxParallel}，每子代理≤${maxTurns} 轮${timeoutLabel}），rev ${finalRevision}。`,
				`结果：fact=${counts.fact}，dead_end=${counts.dead_end}，blocked=${counts.blocked}，inconclusive=${counts.inconclusive}${writebackFailed > 0 ? `，写回失败=${writebackFailed}` : ""}。`,
				...(earlyReturnTriggered
					? [`提前返回：intent:${earlyReturnKey ?? "unknown"} 产出 fact，已取消其余拖尾；未完成意图保持 open。`]
					: []),
			];
			for (const [index, result] of results.entries()) {
				const state = states[index];
				const outcome =
					result.status !== "done"
						? result.outcome !== "inconclusive"
							? result.outcome
							: "error"
						: result.outcome;
				const parts = [`- [intent:${result.intentKey}] outcome=${outcome}`];
				if (result.factKey) parts.push(`fact_key=${result.factKey}`);
				parts.push(`status=${result.status}`, `turns=${result.turns}`);
				if (state?.run?.timedOut) parts.push("timedOut=1");
				if (state?.partialOutcome) parts.push("partial=1");
				if (state?.writebackOk) parts.push("writeback=ok");
				else if (state?.writebackError) parts.push("writeback=failed");
				else parts.push("writeback=skipped");
				if (result.error) parts.push(`error=${result.error.replace(/\s+/g, " ")}`);
				lines.push(parts.join(" "));
				if (state?.partialOutput) {
					lines.push(`  partial_output[${partialHintKey(result.intentKey)}]: ${state.partialOutput}`);
				}
			}
			if (skipped.length > 0) {
				lines.push(`跳过 ${skipped.length} 条：`, ...formatSkippedLines(skipped));
			}
			if (writebackBoard) {
				lines.push(
					`写回后：facts=${writebackBoard.facts.length}/${LOCAL_BOARD_LIMITS.fact}，intents=${writebackBoard.intents.length}/${LOCAL_BOARD_LIMITS.intent}，dead_ends=${writebackBoard.deadEnds.length}/${LOCAL_BOARD_LIMITS.dead_end}，hints=${writebackBoard.hints.length}/${LOCAL_BOARD_LIMITS.hint}${writebackMirrorPath ? `；镜像：${writebackMirrorPath}` : ""}`,
				);
			}
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: {
					kind: "explore-intents",
					assignmentId: context.assignmentId,
					boardRevision: finalRevision,
					results,
					skipped,
					...(earlyReturnTriggered ? { earlyReturn: true, earlyReturnIntentKey: earlyReturnKey } : {}),
				},
				...(wroteBatch && wholeWritebackFailure ? { isError: true } : {}),
			};
		},
	});
}
