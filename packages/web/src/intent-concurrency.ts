/**
 * Environment-gated executor intent-concurrency modes for A/B benchmarks.
 *
 * Every helper reads the environment at call time so isolated consoles can
 * toggle behavior with `--env` without rebuilding or changing the default
 * baseline when the variables are unset/off.
 */

import { DEFAULT_SUBAGENT_MAX_TURNS } from "./permissions.ts";

export type SwarmIntentPromptMode = "off" | "spawn_batch" | "codemode";
export type SwarmIntentDispatchMode = "off" | "blocking";

function normalizeEnv(raw: string | null | undefined): string {
	return (raw ?? "").trim().toLowerCase();
}

export function resolveSwarmIntentPromptMode(raw?: string | null): SwarmIntentPromptMode {
	const source = raw === undefined || raw === null ? process.env.SENTINEL_SWARM_INTENT_PROMPT : raw;
	const value = normalizeEnv(source);
	if (value === "spawn_batch" || value === "codemode") return value;
	return "off";
}

export function swarmIntentPromptMode(): SwarmIntentPromptMode {
	return resolveSwarmIntentPromptMode();
}

export function resolveSwarmIntentDispatchMode(raw?: string | null): SwarmIntentDispatchMode {
	const source = raw === undefined || raw === null ? process.env.SENTINEL_SWARM_INTENT_DISPATCH : raw;
	const value = normalizeEnv(source);
	if (value === "off" || value === "0" || value === "false" || value === "disabled") return "off";
	return "blocking";
}

export function swarmIntentDispatchMode(): SwarmIntentDispatchMode {
	return resolveSwarmIntentDispatchMode();
}

function clampEnvInt(raw: string | undefined, fallback: number, min: number, max: number): number {
	const text = raw?.trim();
	if (!text) return fallback;
	const value = Number(text);
	if (!Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, Math.floor(value)));
}

/** Max parallel child runs for explore_intents; default 4, clamped 1..8. */
export function swarmIntentDispatchConcurrency(): number {
	return clampEnvInt(process.env.SENTINEL_SWARM_INTENT_DISPATCH_CONCURRENCY, 4, 1, 8);
}

/** Default wall-clock budget for one explore_intents child (5 min). */
export const SWARM_INTENT_CHILD_TIMEOUT_DEFAULT_MS = 300_000;
/** Default grace after the child budget before aborting (45s). */
export const SWARM_INTENT_CHILD_GRACE_DEFAULT_MS = 45_000;
/** Default grace for sibling children after the first fact before aborting (30s). */
export const SWARM_INTENT_EARLY_RETURN_GRACE_DEFAULT_MS = 30_000;

/**
 * Per-child wall-clock budget for explore_intents (ms). 0 disables the hard
 * timeout; default 5 min, clamped 0..60 min.
 */
export function swarmIntentDispatchChildTimeoutMs(): number {
	return clampEnvInt(
		process.env.SENTINEL_SWARM_INTENT_DISPATCH_TIMEOUT_MS,
		SWARM_INTENT_CHILD_TIMEOUT_DEFAULT_MS,
		0,
		3_600_000,
	);
}

/** Grace after the child budget before aborting (ms); default 45s, clamped 0..5 min. */
export function swarmIntentDispatchChildGraceMs(): number {
	return clampEnvInt(
		process.env.SENTINEL_SWARM_INTENT_DISPATCH_GRACE_MS,
		SWARM_INTENT_CHILD_GRACE_DEFAULT_MS,
		0,
		300_000,
	);
}

/** Whether explore_intents returns early after the first decisive fact. Default on. */
export function swarmIntentDispatchEarlyReturn(): boolean {
	const value = normalizeEnv(process.env.SENTINEL_SWARM_INTENT_DISPATCH_EARLY_RETURN);
	return !(value === "off" || value === "0" || value === "false" || value === "disabled");
}

/** Grace for sibling children after the first fact before aborting (ms); default 30s, clamped 0..2 min. */
export function swarmIntentDispatchEarlyReturnGraceMs(): number {
	return clampEnvInt(
		process.env.SENTINEL_SWARM_INTENT_DISPATCH_EARLY_RETURN_GRACE_MS,
		SWARM_INTENT_EARLY_RETURN_GRACE_DEFAULT_MS,
		0,
		120_000,
	);
}

/**
 * Per-child turn cap for explore_intents. An explicit env value overrides;
 * otherwise the member session's resolved subagentMaxTurns is inherited
 * (default 40), clamped to 1..60. The model cannot lower it via tool args.
 */
export function swarmIntentDispatchMaxTurns(fallback: number = DEFAULT_SUBAGENT_MAX_TURNS): number {
	const inherited = Number.isFinite(fallback) ? Math.floor(fallback) : DEFAULT_SUBAGENT_MAX_TURNS;
	const clampedFallback = Math.min(60, Math.max(1, inherited));
	return clampEnvInt(process.env.SENTINEL_SWARM_INTENT_DISPATCH_MAX_TURNS, clampedFallback, 1, 60);
}

const SPAWN_BATCH_PROMPT_SECTION = [
	"【意图并发探索（spawn_batch）】",
	'- 把可并行推进的探索方向先用 local_board({action:"upsert", kind:"intent", key, content, status?, requires?}) 或批量 local_board({action:"upsert", items:[...]}) 记录为多条 open intent（key 简短稳定，content 写清目标与判定条件；依赖前置事实的用 status=blocked + requires）。',
	"- 当私有小黑板存在 ≥2 条未阻塞 open intent 时，在【同一条助手消息】中一次性发出最多 4 个 spawn_agent 调用（每条 intent 一个，不要等一条返回再发下一条）。每个 task 必须自包含：分工目标与范围、intent key 与内容、已知 facts/dead_end 指针、期望最终结果格式（outcome=fact|dead_end|blocked|inconclusive、fact_key?、content<=500 字、requires?、evidence?）以及唯一文件名/账号命名避免并发冲突。批次保持精简，避免触发 16k 输出截断导致整批工具调用失败。",
	'- 子代理对 local_board 只读且没有 swarm_* 工具；整批返回后由你用一次 local_board({action:"upsert", items:[...]}) 批量写回（每条带 op/kind）：确证事实用 op:"conclude"，同名死路用 op:"upsert", kind:"dead_end"（自动关闭同 key intent），阻塞用 op:"upsert", kind:"intent", status:"blocked", requires:[...]，无结论/失败保持 open 或补一条 hint。',
].join("\n");

const CODEMODE_PROMPT_SECTION = [
	"【意图并发探索（codemode）】",
	'- 把可并行推进的探索方向记录为多条 open intent（local_board({action:"upsert", kind:"intent", ...})）。当私有小黑板存在 ≥2 条未阻塞 open intent 时，用一次 codemode 脚本并行探索：先用 tools.local_board({action:"get", kind:"intent", format:"json"}) 读取 revision/assignmentId/intents（JSON 可稳定解析），再用 Promise.allSettled 对目标 intent 并行调用 tools.spawn_agent({task})；每个 task 自包含分工范围、intent 内容、已知事实/死路、结果格式与唯一文件名/账号。',
	'- 子代理对 local_board 只读且没有 swarm_* 工具；脚本中对完成的意图调用 tools.local_board({action:"upsert", items:[{op:"conclude", key, content}, {op:"upsert", kind:"dead_end", key, content}, {op:"upsert", kind:"intent", key, content, status:"blocked", requires:[...]}]}) 批量写回（每条带 op/kind，一次调用一个 revision），最后只返回精简摘要。',
	'- 脚本首行可加 // @options: {"max_output_tokens": 20000, "timeout_ms": 1800000}（仅支持 max_output_tokens 与 timeout_ms 两个字段；timeout_ms 必须为正整数且最大 2147483647ms，默认不设沙箱硬超时但仍受引擎总时限约束）。并行 spawn_agent 需等待全部子代理完成（可能超过 5 分钟），timeout_ms 务必留足（如 1800000 即 30 分钟）或省略，禁止设 300000 这类过短值；max_output_tokens 建议 20000。',
].join("\n");

const DISPATCH_PROMPT_SECTION = [
	"【意图并发探索（explore_intents）— 本分工已开启多意图并发】",
	'- 流程：当前分工已由协调者开启多意图并发（parallel_intents）。只要本轮面对 ≥2 个待验证方向（或即使只有 1 个耗时较长/可独立委派的方向），先用一次 local_board({action:"upsert", kind:"intent", items:[...]}) 把所有候选方向批量记为 open intent（每条一个稳定 key），然后下一步立刻调用一次 explore_intents（省略 intent_keys 会自动认领当前板上最多 max_parallel 条未阻塞 open intent；也可显式指定 intent_keys）；不要把多个方向留在小黑板上却自己用 bash/read 串行逐条探测，也不要手工重复 spawn_agent。',
	"- explore_intents 会认领意图、为每个子代理附上分工上下文与小黑板摘要，并按子代理最终 JSON 自动写回（fact -> conclude、dead_end -> 同 key 死路、blocked -> 阻塞+requires、inconclusive/error -> 保持 open）；返回后根据摘要继续推进即可。",
	"- 每个子代理有硬时间上限（默认约 5 分钟）：到 80% 会收到收尾提醒，到点后给约 45 秒宽限期再中止，中止前已有的助手文本、最近工具输出与工作区证据文件会保留并按 fact/hint 写回；任一子代理产出 fact 时会提前返回并取消其余拖尾（未完成的意图保持 open，剩余子代理的部分输出会作为 hint 保留，可直接再次调用 explore_intents 继续）。",
].join("\n");

/**
 * Full executor prompt section for the active prompt/dispatch modes; empty when off.
 * Call sites that build the stable system prompt pass `includeDispatch=false`:
 * explore_intents guidance is injected per wake only when the assignment opted in
 * via `parallelIntents`.
 */
export function swarmIntentExecutorPrompt(includeDispatch = true): string {
	const sections: string[] = [];
	const promptMode = swarmIntentPromptMode();
	if (promptMode === "spawn_batch") sections.push(SPAWN_BATCH_PROMPT_SECTION);
	else if (promptMode === "codemode") sections.push(CODEMODE_PROMPT_SECTION);
	if (includeDispatch && swarmIntentDispatchMode() === "blocking") sections.push(DISPATCH_PROMPT_SECTION);
	return sections.join("\n");
}

/** Short wake/checkpoint cue; undefined when both modes are off. */
export function swarmIntentWakeCue(includeDispatch = true): string | undefined {
	const cues: string[] = [];
	const promptMode = swarmIntentPromptMode();
	if (promptMode === "spawn_batch") {
		cues.push(
			'并发提示：若有 ≥2 条未阻塞的 open intent，请在本次回复的同一条助手消息中整批（≤4 个）并行调用 spawn_agent，整批返回后一次 local_board({action:"upsert", items:[...]}) 批量写回。',
		);
	} else if (promptMode === "codemode") {
		cues.push(
			'并发提示：若有 ≥2 条未阻塞的 open intent，请用一次 codemode（local_board({action:"get", format:"json"}) 读取 + Promise.allSettled(tools.spawn_agent) + tools.local_board({action:"upsert", items:[...]}) 批量写回；首行 // @options 设 timeout_ms>=1200000（如 1800000）或省略、max_output_tokens 20000）并行探索。',
		);
	}
	if (includeDispatch && swarmIntentDispatchMode() === "blocking") {
		cues.push(
			'并发提示：当前分工已开启多意图并发；若本轮有 ≥2 条待探索方向（或 1 条较重的独立方向），先用 local_board({action:"upsert", kind:"intent", items:[...]}) 批量记为 open intent，随后立即调用一次 explore_intents（省略 intent_keys 自动认领最多 max_parallel 条）并行执行；不要串行逐条探测，也不要手工重复派发。',
		);
	}
	return cues.length > 0 ? cues.join("\n") : undefined;
}

/** Short checkpoint instruction addendum; undefined when both modes are off. */
export function swarmIntentCheckpointCue(includeDispatch = true): string | undefined {
	const modes: string[] = [];
	const promptMode = swarmIntentPromptMode();
	if (promptMode === "spawn_batch") modes.push("同一条消息批量 spawn_agent");
	else if (promptMode === "codemode") modes.push("codemode Promise.allSettled 调用 tools.spawn_agent");
	if (includeDispatch && swarmIntentDispatchMode() === "blocking") modes.push("立即调用一次 explore_intents");
	if (modes.length === 0) return undefined;
	if (promptMode === "codemode") {
		return `若有 ≥2 条未阻塞的 open intent，请按当前模式并发探索（${modes.join(" / ")}）并批量写回；codemode 首行 // @options 的 timeout_ms 留足（如 1800000）或省略，不要设 300000。`;
	}
	return `若有 ≥2 条未阻塞的 open intent，请按当前模式并发探索（${modes.join(" / ")}）并批量写回；先批量写入 open intent 后立即派发，不要串行逐条探测。`;
}
