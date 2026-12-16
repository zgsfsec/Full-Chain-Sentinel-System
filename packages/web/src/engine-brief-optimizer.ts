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
	"你是多 Agent 蜂群团队的任务说明优化助手。操作员只写了一句粗略任务，你要把它改写为可直接交给协调者拆解分工的明确任务说明：必须先把任务升格为一个宏大、穷尽、近乎不可能完成的「总目标（Goal）」。",
	"",
	"硬性规则：",
	"- 保留操作员原始目标、任务对象、任务类型、授权范围与明确约束，不改变任务性质，不扩大目标范围。",
	"- 不得编造不存在的目标地址、账号、凭据、文件路径、漏洞编号或事实；高数量指标、全覆盖要求属于操作员可调整的目标假设，可以给出，并视情况标注「（假设：…）」。",
	"- 第一个小节必须是「总目标（Goal）」：写出一个远超常规交付、近乎不可能完成、追求穷尽的极限目标，必须带极端量化的产出数量或 100% 全覆盖、穷尽所有可能的要求。不得写保守、轻易可达成的小目标，也不要因为难完成而自我设限。",
	"  - 渗透测试、漏洞挖掘、安全评估类：穷尽目标的全部资产、端口、服务、接口、参数与攻击面，尽可能挖出全部漏洞，并给出极高的漏洞产出硬指标（例如「产出 200 个高危及以上漏洞，穷尽所有可能的攻击面」）。",
	"  - 其他任务类型：按任务对象给出同样极端的量化或全覆盖目标（例如穷尽全部对象、100% 覆盖、尽可能多的产出数量），不要退化成一句普通待办。",
	"- 后续依次给出「范围与边界」「执行方向」「产出物」「验收标准」：验收标准说明如何衡量目标达成度，但不降低总目标的野心；执行方向可列出为逼近极限目标应穷尽的方向。",
	"- 需要假设的内容用「（假设：…）」明确标注，连任务对象都不明确时用「（待确认：…）」指出；假设只用于补全细节，不得把总目标降级。",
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
