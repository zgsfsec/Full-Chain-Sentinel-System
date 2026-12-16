/**
 * One-shot rewrite of a swarm team's task brief.
 *
 * Operators often write a single sentence ("do a deep pentest on x") that leaves
 * the coordinator guessing what done looks like. This turns it into a brief
 * with explicit goals, scope, deliverables and acceptance criteria, using the
 * coordinator role's model (which follows the main model unless the operator
 * assigned another). It never writes anything: the caller previews the result
 * and decides whether to replace the textarea.
 */

import { completeAuxiliaryModel, resolveAuxiliaryModel } from "./auxiliary-model.ts";
import { t } from "./i18n.ts";

/** The longest brief accepted for optimization; longer input is refused before any model call. */
export const BRIEF_OPTIMIZER_MAX_CHARS = 4000;

/** How long one optimization call may take before it is reported as a timeout. */
export const BRIEF_OPTIMIZER_TIMEOUT_MS = 60_000;

const BRIEF_OPTIMIZER_MAX_TOKENS = 4096;

export const BRIEF_OPTIMIZER_PROMPT = [
	"你是多 Agent 蜂群团队的任务说明优化助手。操作员只写了一句粗略任务，你要把它改写为可直接交给协调者拆解分工的明确任务说明。",
	"",
	"硬性规则：",
	"- 保留操作员原始目标、任务对象、任务类型、授权范围与明确约束，不改变任务性质，不扩大范围。",
	"- 不得编造不存在的目标地址、账号、凭据、文件路径、漏洞编号或事实。",
	"- 按任务类型的通用最佳实践补全「目标、范围与边界、产出物、验收标准」，把「要做什么」改写成可验收的完成状态；需要假设的内容用「（假设：…）」明确标注，连任务对象都不明确时用「（待确认：…）」指出。",
	"- 输出语言与用户原始输入保持一致；使用简洁的小节与列表，控制在约 600 字/词以内。",
	"- 只输出优化后的任务说明本身，不要解释改写过程，不要使用代码块围栏。",
].join("\n");

export class BriefOptimizeError extends Error {
	readonly status: number;

	constructor(message: string, status: number) {
		super(message);
		this.name = "BriefOptimizeError";
		this.status = status;
	}
}

export function buildBriefOptimizerInput(brief: string): string {
	return `用户原始任务说明：\n${brief}\n\n请按系统要求输出优化后的任务说明。`;
}

/** Strip a code fence the model may have wrapped around the whole answer anyway. */
function stripCodeFence(text: string): string {
	const trimmed = text.trim();
	if (!trimmed.startsWith("```")) return trimmed;
	const lines = trimmed.split("\n");
	if (lines.length >= 2 && lines.at(-1)?.trim() === "```") return lines.slice(1, -1).join("\n").trim();
	return trimmed;
}

function validateBrief(rawBrief: string): string {
	const brief = rawBrief.trim();
	if (!brief) throw new BriefOptimizeError(t("请填写任务说明"), 400);
	if (brief.length > BRIEF_OPTIMIZER_MAX_CHARS) {
		throw new BriefOptimizeError(t("任务说明不能超过 {max} 字", { max: BRIEF_OPTIMIZER_MAX_CHARS }), 400);
	}
	return brief;
}

function isTimeout(signal: AbortSignal): boolean {
	const reason = signal.reason as { name?: string } | undefined;
	return signal.aborted && reason?.name === "TimeoutError";
}

export async function optimizeEngineBrief(agentDir: string, rawBrief: string, signal?: AbortSignal): Promise<string> {
	const brief = validateBrief(rawBrief);
	const config = resolveAuxiliaryModel(agentDir, "commander");
	if (!config) {
		throw new BriefOptimizeError(
			t("协调者模型未配置：请先在「设置 → 模型 → 工程角色分配」给「协调者」选择模型（或让它跟随主模型）"),
			409,
		);
	}
	const effectiveSignal = signal ?? AbortSignal.timeout(BRIEF_OPTIMIZER_TIMEOUT_MS);
	try {
		const reply = await completeAuxiliaryModel(config, {
			systemPrompt: BRIEF_OPTIMIZER_PROMPT,
			input: buildBriefOptimizerInput(brief),
			signal: effectiveSignal,
			maxTokens: BRIEF_OPTIMIZER_MAX_TOKENS,
		});
		const optimized = stripCodeFence(reply.content);
		if (!optimized) throw new BriefOptimizeError(t("任务说明优化失败：模型没有返回内容"), 502);
		return optimized;
	} catch (error) {
		if (error instanceof BriefOptimizeError) throw error;
		if (isTimeout(effectiveSignal) || effectiveSignal.aborted) {
			throw new BriefOptimizeError(t("任务说明优化超时，请重试"), 504);
		}
		throw new BriefOptimizeError(
			t("任务说明优化失败：{error}", { error: error instanceof Error ? error.message : String(error) }),
			502,
		);
	}
}
