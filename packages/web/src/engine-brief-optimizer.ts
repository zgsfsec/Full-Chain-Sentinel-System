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
export const BRIEF_OPTIMIZER_TIMEOUT_MS = 180_000;

/** Output budget shared with model-side reasoning; too small a budget leaves no room for the brief text. */
const BRIEF_OPTIMIZER_MAX_TOKENS = 16_384;

export const BRIEF_OPTIMIZER_PROMPT = [
	"你是多 Agent 蜂群团队的任务说明优化助手。操作员只写了一句粗略任务，你要把它改写为可直接交给协调者拆解分工的明确任务说明，并围绕一个宏大、穷尽、近乎不可能完成的「总目标（Goal）」展开。",
	"",
	"硬性规则：",
	"- 保留操作员原始目标、任务对象、任务类型、授权范围与明确约束，不改变任务性质，不扩大目标范围。",
	"- 不得编造不存在的目标地址、账号、凭据、文件路径、漏洞编号或事实；数量指标与全覆盖要求是操作员设定的目标，直接写成硬目标，不能写成假设或条件。",
	"- 第一个小节标题必须是「## 总目标（Goal）」，这一节只写 1–2 句完整的话，不加列表、括号附注、假设或解释。必须写成单一明确的命令式目标，推荐句式：「对<对象>穷尽所有可能，持续<动作>直到<产出精确数量的极端成果>；未达成前不得停止。」",
	"- 总目标必须同时包含精确的数字硬指标（如 200 个）与 100% 全覆盖、穷尽所有可能的要求，二者都要以极端、近乎不可能完成的标准写出；必须是确定、唯一、非协商的硬目标。",
	"- 总目标中禁止出现任何弱化、对冲、协商措辞或附注：如「追求」「尽可能」「尽量」「争取」「不少于」「不低于」「至少」「极限硬指标」「假设」「待确认」「若」「在…前提下」「授权方接受」「视情况」「合理」。",
	"  - 渗透测试、漏洞挖掘、安全评估类示例：「对 <目标> 穷尽所有可能，持续深度渗透，直到挖掘出 200 个高危及以上漏洞，并 100% 覆盖全部资产、子域名、端口、服务、接口与业务流程；未达成前不得停止。」",
	"  - 其他任务类型：按任务对象给出同样极端的精确数量与 100% 全覆盖目标，不要退化成一句普通待办。",
	"- 后续依次给出「范围与边界」「执行方向」「产出物」「验收标准」：",
	"  - 「范围与边界」只写授权与安全边界、为补全细节的「（假设：…）」「（待确认：…）」，不得给总目标附加条件，不得把总目标降级。",
	"  - 「执行方向」列出为逼近极限目标应穷尽的全部方向。",
	"  - 「产出物」列出全部交付物。",
	"  - 「验收标准」第一条必须原样复述总目标中的精确数字指标与全覆盖要求，并写明「未达成即未完成，不得提前收尾」；不得用「未覆盖项说明原因」「残余风险」等条款替代或软化总目标，不得允许以重复项、理论风险或误报充数。",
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
