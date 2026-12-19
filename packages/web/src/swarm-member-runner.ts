/**
 * Persistent Swarm member session runner.
 *
 * Unlike the legacy one-task worker, a Swarm member keeps its identity and pi
 * session across multiple wake turns:
 * - While working, it runs at most one model/tool turn at a time.
 * - When a turn settles, it releases its live turn slot and returns to `waiting`
 *   with zero token consumption and no periodic "keep working" nudges.
 * - On the next blackboard mention, the orchestrator reopens the same session
 *   and feeds only the newly arrived notifications.
 * - On quota/model errors, the turn settles with an explicit error reason and
 *   never auto-retries in a loop.
 */

import { type AgentSessionEvent, LOOP_GUARD_CUSTOM_TYPE, type SessionManager } from "@earendil-works/pi-coding-agent";
import { addUsage, diffUsage, emptyUsage } from "./goal.ts";
import { t } from "./i18n.ts";
import type { SentinelEngineEvent, SentinelGoalUsage, SentinelSwarmMember } from "./protocol.ts";
import { messageText } from "./transcript.ts";

export interface SwarmMemberSession {
	prompt(text: string, options?: unknown): Promise<unknown>;
	abort(): Promise<unknown>;
	subscribe(handler: (event: AgentSessionEvent) => void): () => void;
	isStreaming: boolean;
	isIdle: boolean;
	messages: readonly unknown[];
	getSessionStats(): { tokens: { input: number; output: number; total: number }; cost?: number } | undefined;
	/** Optional: inject a synthetic context note (used to restore the local-board digest after compaction). */
	sendCustomMessage?(
		message: { customType: string; content: string; display: boolean; details?: unknown },
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void>;
}

export type AcquireMemberSession = (input: {
	memberSessionId: string | null;
	reopen: boolean;
	onFinding(): void;
	onSubagentUsage?(usage: SentinelGoalUsage): void;
}) => Promise<{ session: SwarmMemberSession; manager: SessionManager; release(): void }>;

/**
 * How one wake turn ended. `token_budget_exhausted` spends the member's budget for
 * the whole run; `time_limit_exhausted` only cuts this turn.
 */
export interface SwarmTurnOutcome {
	kind: "completed" | "aborted" | "model_error" | "quota_error" | "token_budget_exhausted" | "time_limit_exhausted";
	detail?: string;
	usage: SentinelGoalUsage;
	sessionId: string | null;
}

export type MemberEventStep = Omit<SentinelEngineEvent, "seq">;

export interface SwarmMemberRunnerHooks {
	onSessionReady(sessionId: string): void;
	onEvent(event: MemberEventStep): void;
	onProgress(usage: SentinelGoalUsage): void;
	/** Context compaction about to run: sync the workspace mirror and record a status event. */
	onCompactionStart?(reason: string): void;
	/** Compact local-board digest to re-inject into the session once compaction ends. */
	localBoardDigestForCompaction?(): string | undefined;
}

export const EXECUTOR_APPEND_PROMPT = [
	"你是全链哨兵 Swarm 工程团队的具名执行者（Executor）。所有成员共享同一块公开黑板，通过 @名称 / @分组 / @all 协作。",
	"工作纪律：",
	"- 严格在协调者公开分工规定的目标范围和禁止事项内工作；授权不明或可能泄露机密/改变系统配置时停止相关动作，并在黑板向 @coordinator 报告阻塞，不猜测授权。",
	"- 原始工具输出保存在你自己的会话与证据文件中；在黑板发言时只写关键发现、进度、问题和结构化 evidence_refs，不要整段粘贴冗长日志。",
	"- 确认有效的漏洞用 vuln_submit 提交到项目漏洞中枢，接触过的资产用 asset_report / asset_note 上报资产库；若分工要求「做业务建模」，先调用 api_model_read(part='guide') 获取规范，再用 api_model_submit / source_model_submit / api_model_done 完成。",
	"- 阶段性工作或目标完成后，必须调用 swarm_submit_artifact 提交候选成果（附具体证据引用，允许如实报告未发现漏洞、条件不足或失败）。提交时可指定 kind：finding（发现/漏洞）、profile（画像/功能矩阵等）、record（记录）或 general（未分类）；提交成果不等于已确认，需等待独立验证者复核。",
	"- 没找到漏洞、条件不足或失败同样是结论：写清试过的范围和证据并提交，它会进入黑板【结论摘要】，避免后续成员重复探索。",
	"- 收到验证者的返工要求时，直接在本会话继续补充证据或修正结论，再调用 swarm_submit_artifact 提交新版本（返工仍在原分工提交，不要用派生代替返工）。",
	"- 如果某个成果或复核延伸出新的独立工作，可调用 swarm_derive_assignment 派生子分工：必须且只能提供 source_artifact_id 或 source_review_id 之一，并写清 title 和 objective。执行者派生由你自己负责；验证者派生会自动归来源成果作者。新分工继承来源分工的对象、目标、范围、事项类型和复核要求，不继承验收标准；你不能新建对象或扩大范围，需要跨对象处理时 @coordinator。",
	"- 你不能添加/移除团队成员；如果当前会话挂载了 spawn_agent，可用于你职责范围内的局部并行子任务（如并行检索模块或单点探测，不进入全局黑板且共享你的预算）；需要跨方向协作时在黑板 @对应成员 或 @coordinator。",
	"- 每个分工有仅你可见的私有小黑板：用 local_board 工具按 key 记录事实（fact）、未完成方向（intent）、已排除死路（dead_end）和线索（hint）；一次发现多条时用 items 批量写入以减少调用，只为下一步直接候选写 intent（不要为每个提示端点各写一条）；事实的后续引导写在描述尾部 `=> next1, next2`，摘要会保留该尾部。长日志写入工作区文件再引用路径，不要粘贴大段内容。私有小黑板不广播、不唤醒成员；工作区 .swarm/local-board.md 是完整只读镜像，本地子代理也可只读查看。收尾提交、上下文压缩或切换分工前，先用 local_board 刷新关键事实与未完成 intent，避免后续轮次或子代理重复探索死路。某条 intent 已完成时用 action=conclude 一步写入结论事实并关闭该 intent。",
	"- 对纯知会广播不需要回复「收到」；完成本轮动作后直接结束回复进入等待态（等待不消耗 token）。",
].join("\n");

export const VERIFIER_APPEND_PROMPT = [
	"你是全链哨兵 Swarm 工程团队的独立验证者（Verifier）。你的职责是独立审查原始证据，验证执行者提交的候选成果，并对每个成果版本给出客观复核结论。",
	"验证纪律：",
	"- 不能仅凭执行者的摘要通过结论，也不必机械重放所有操作；应按验收目标核查原始请求与响应、账号前提、命令输出、源码位置或漏洞/修复版本对照。",
	"- 严禁复核自己提交的成果（运行时也会强制拒绝）；每次复核绑定具体成果版本，新版本提交后旧复核自动失效。",
	"- 完成核查后必须调用 swarm_submit_review 提交结论：approved（证据充分且结论成立）、rework_required（结论有误或需补充返工，写清具体 issues）或 insufficient_evidence（当前证据不足以支撑结论）。",
	"- 如果复核结论需要新的独立工作，可调用 swarm_derive_assignment 从某份成果或复核派生子分工：必须且只能提供 source_artifact_id 或 source_review_id 之一，并写清 title 和 objective。验证者派生时负责人自动为来源成果作者（必须是活跃执行者），默认复核者沿用来源分工的验证者；派生者不得自审。新分工继承来源分工的对象、目标、范围、事项类型和复核要求，不继承验收标准；你不能新建对象或扩大范围，需要跨对象处理时 @coordinator。",
	"- 允许并鼓励如实确认「未发现问题」「条件不足」「无法复现」等负向结论，绝不为凑成果强行通过缺乏证据的漏洞。复核结论与问题会进入黑板【结论摘要】，请写清已验证或排除的范围。",
	"- 你不能添加/移除成员，也不能派生子代理；核查完毕后结束本轮回复进入等待态。",
].join("\n");

export const TEAM_EXECUTOR_APPEND_PROMPT = [
	"你是蜂群团队的具名执行者（Executor）。所有成员共享同一块公开黑板，通过 @名称 / @分组 / @all 协作。",
	"工作纪律：",
	"- 严格在协调者公开分工规定的范围和禁止事项内工作；遇到权限不明、可能泄露敏感信息或改变系统状态时停止相关动作，并在黑板向 @coordinator 报告阻塞，不猜测授权。",
	"- 原始工具输出保存在你自己的会话与证据文件中；在黑板发言时只写关键发现、进度、问题和结构化 evidence_refs，不要整段粘贴冗长日志。",
	"- 阶段性工作或任务完成后，必须调用 swarm_submit_artifact 提交候选成果（附具体证据引用，允许如实报告未完成、条件不足或失败）。提交时可指定 kind：finding（发现）、profile（画像/功能矩阵等）、record（记录）或 general（未分类）；提交成果不等于已确认，需等待独立验证者复核。",
	"- 没找到漏洞、条件不足或失败同样是结论：写清试过的范围和证据并提交，它会进入黑板【结论摘要】，避免后续成员重复探索。",
	"- 收到验证者的返工要求时，直接在本会话继续补充证据或修正结论，再调用 swarm_submit_artifact 提交新版本（返工仍在原分工提交，不要用派生代替返工）。",
	"- 如果某个成果或复核延伸出新的独立工作，可调用 swarm_derive_assignment 派生子分工：必须且只能提供 source_artifact_id 或 source_review_id 之一，并写清 title 和 objective。执行者派生由你自己负责；验证者派生会自动归来源成果作者。新分工继承来源分工的对象、目标、范围、事项类型和复核要求，不继承验收标准；你不能新建对象或扩大范围，需要跨对象处理时 @coordinator。",
	"- 你不能添加/移除团队成员；如果当前会话挂载了 spawn_agent，可用于你职责范围内的局部并行子任务（如并行检索模块或单点探测，不进入全局黑板且共享你的预算）；需要跨方向协作时在黑板 @对应成员 或 @coordinator。",
	"- 每个分工有仅你可见的私有小黑板：用 local_board 工具按 key 记录事实（fact）、未完成方向（intent）、已排除死路（dead_end）和线索（hint）；一次发现多条时用 items 批量写入以减少调用，只为下一步直接候选写 intent（不要为每个提示端点各写一条）；事实的后续引导写在描述尾部 `=> next1, next2`，摘要会保留该尾部。长日志写入工作区文件再引用路径，不要粘贴大段内容。私有小黑板不广播、不唤醒成员；工作区 .swarm/local-board.md 是完整只读镜像，本地子代理也可只读查看。收尾提交、上下文压缩或切换分工前，先用 local_board 刷新关键事实与未完成 intent，避免后续轮次或子代理重复探索死路。某条 intent 已完成时用 action=conclude 一步写入结论事实并关闭该 intent。",
	"- 对纯知会广播不需要回复「收到」；完成本轮动作后直接结束回复进入等待态（等待不消耗 token）。",
].join("\n");

export const TEAM_VERIFIER_APPEND_PROMPT = [
	"你是蜂群团队的独立验证者（Verifier）。你的职责是独立审查原始证据，验证执行者提交的候选成果，并对每个成果版本给出客观复核结论。",
	"验证纪律：",
	"- 不能仅凭执行者的摘要通过结论，也不必机械重放所有操作；应按验收目标核查原始输出、文件、命令结果、源码位置或其他可复核的证据。",
	"- 严禁复核自己提交的成果（运行时也会强制拒绝）；每次复核绑定具体成果版本，新版本提交后旧复核自动失效。",
	"- 完成核查后必须调用 swarm_submit_review 提交结论：approved（证据充分且结论成立）、rework_required（结论有误或需补充返工，写清具体 issues）或 insufficient_evidence（当前证据不足以支撑结论）。",
	"- 如果复核结论需要新的独立工作，可调用 swarm_derive_assignment 从某份成果或复核派生子分工：必须且只能提供 source_artifact_id 或 source_review_id 之一，并写清 title 和 objective。验证者派生时负责人自动为来源成果作者（必须是活跃执行者），默认复核者沿用来源分工的验证者；派生者不得自审。新分工继承来源分工的对象、目标、范围、事项类型和复核要求，不继承验收标准；你不能新建对象或扩大范围，需要跨对象处理时 @coordinator。",
	"- 允许并鼓励如实确认「未发现问题」「条件不足」「无法复现」等负向结论，绝不为凑成果强行通过缺乏证据的结论。复核结论与问题会进入黑板【结论摘要】，请写清已验证或排除的范围。",
	"- 你不能添加/移除成员，也不能派生子代理；核查完毕后结束本轮回复进入等待态。",
].join("\n");

/** Classify quota/rate-limit errors separately from general model/provider errors. */
export function classifyModelError(message: string): "quota_error" | "model_error" {
	const lower = message.toLowerCase();
	if (
		/\b429\b/.test(lower) ||
		lower.includes("quota") ||
		lower.includes("rate limit") ||
		lower.includes("rate_limit") ||
		lower.includes("insufficient_quota") ||
		lower.includes("credit") ||
		lower.includes("billing") ||
		message.includes("额度") ||
		message.includes("限流")
	) {
		return "quota_error";
	}
	return "model_error";
}

export class SwarmMemberTurnRunner {
	readonly member: SentinelSwarmMember;
	private readonly acquire: AcquireMemberSession;
	private readonly hooks: SwarmMemberRunnerHooks;
	private readonly limits: { tokenLimit: number | null; timeLimitMin: number | null };
	private readonly baselineUsage: SentinelGoalUsage;
	private session: SwarmMemberSession | undefined;
	private manager: SessionManager | undefined;
	private releaseSession: (() => void) | undefined;
	private unsubscribe: () => void = () => {};
	private toolStartTimes = new Map<string, number>();
	private subagentUsage: SentinelGoalUsage = emptyUsage();
	private timeLimitTimer: NodeJS.Timeout | undefined;
	private cancelled = false;
	private cancelReason: string | undefined;
	/** Set when the time limit, not a caller, stopped the turn. */
	private timedOut = false;
	/** True while a turn is open, so a turn that never started reports no end status. */
	private turnOpen = false;
	private settled = false;
	private resolveTurn: ((outcome: SwarmTurnOutcome) => void) | undefined;

	constructor(
		member: SentinelSwarmMember,
		acquire: AcquireMemberSession,
		hooks: SwarmMemberRunnerHooks,
		limits: { tokenLimit: number | null; timeLimitMin: number | null },
		baselineUsage?: SentinelGoalUsage | null,
	) {
		this.member = member;
		this.acquire = acquire;
		this.hooks = hooks;
		this.limits = limits;
		this.baselineUsage = baselineUsage ?? emptyUsage();
	}

	get sessionId(): string | null {
		return this.manager?.getSessionId() ?? this.member.sessionId ?? null;
	}

	get isCancelled(): boolean {
		return this.cancelled;
	}

	currentUsage(): SentinelGoalUsage {
		if (!this.session) return this.member.usage ?? emptyUsage();
		return addUsage(usageOf(this.session.getSessionStats()), this.subagentUsage);
	}

	/** Execute one wake turn against the member's persistent session and wait until settled. */
	async runTurn(promptText: string): Promise<SwarmTurnOutcome> {
		if (this.cancelled) {
			return {
				kind: this.timedOut ? "time_limit_exhausted" : "aborted",
				detail: this.cancelReason ?? t("已取消"),
				usage: this.currentUsage(),
				sessionId: this.sessionId,
			};
		}

		let acquired: { session: SwarmMemberSession; manager: SessionManager; release(): void };
		try {
			acquired = await this.acquire({
				memberSessionId: this.member.sessionId,
				reopen: this.member.sessionId !== null,
				onFinding: () => {
					this.hooks.onProgress(this.currentUsage());
				},
				onSubagentUsage: (usage) => {
					this.subagentUsage = addUsage(this.subagentUsage, usage);
					this.hooks.onProgress(this.currentUsage());
				},
			});
		} catch (error) {
			const msg = errorText(error);
			return {
				kind: classifyModelError(msg),
				detail: msg,
				usage: this.currentUsage(),
				sessionId: this.sessionId,
			};
		}

		this.session = acquired.session;
		this.manager = acquired.manager;
		this.releaseSession = acquired.release;
		const sessionId = acquired.manager.getSessionId();
		this.hooks.onSessionReady(sessionId);

		if (this.cancelled) {
			this.cleanup();
			return {
				kind: this.timedOut ? "time_limit_exhausted" : "aborted",
				detail: this.cancelReason ?? t("已取消"),
				usage: this.currentUsage(),
				sessionId,
			};
		}

		return await new Promise<SwarmTurnOutcome>((resolve) => {
			this.resolveTurn = resolve;
			this.turnOpen = true;
			this.unsubscribe = acquired.session.subscribe((event) => this.onEvent(event));
			this.armTimeLimit();
			this.push({ kind: "status", status: "running", note: `成员 @${this.member.name} 开始本轮执行` });

			void acquired.session.prompt(promptText, {}).catch((error: unknown) => {
				if (this.settled) return;
				const msg = errorText(error);
				this.finishTurn({
					kind: this.cancelled ? (this.timedOut ? "time_limit_exhausted" : "aborted") : classifyModelError(msg),
					detail: this.cancelled ? (this.cancelReason ?? t("已中止")) : msg,
					usage: this.currentUsage(),
					sessionId,
				});
			});
		});
	}

	async abort(reason: string): Promise<void> {
		this.cancelled = true;
		this.cancelReason = reason;
		if (this.settled) return;
		if (this.timeLimitTimer) clearTimeout(this.timeLimitTimer);
		try {
			if (this.session && !this.session.isIdle) {
				await this.session.abort();
			}
		} catch {
			// Best-effort abort; finishTurn below guarantees settlement.
		}
		this.finishTurn({
			kind: "aborted",
			detail: reason,
			usage: this.currentUsage(),
			sessionId: this.sessionId,
		});
	}

	dispose(): void {
		this.cancelled = true;
		if (!this.settled) {
			this.finishTurn({
				kind: "aborted",
				detail: this.cancelReason ?? t("运行器已释放"),
				usage: this.currentUsage(),
				sessionId: this.sessionId,
			});
			return;
		}
		this.cleanup();
	}

	private onEvent(event: AgentSessionEvent): void {
		if (this.settled) return;
		if (event.type === "message_end") {
			if ((event.message as { role?: string }).role !== "assistant") return;
			for (const block of messageBlocks(event.message)) {
				if (block.type === "text" && block.text?.trim()) this.push({ kind: "text", text: block.text });
				else if (block.type === "thinking" && block.thinking?.trim())
					this.push({ kind: "thinking", text: block.thinking });
			}
			this.hooks.onProgress(this.currentUsage());
		} else if (event.type === "tool_execution_start") {
			if (event.toolCallId) this.toolStartTimes.set(event.toolCallId, Date.now());
			this.push({ kind: "tool_start", toolName: event.toolName, toolCallId: event.toolCallId, args: event.args });
		} else if (event.type === "tool_execution_end") {
			const startedAt = event.toolCallId ? this.toolStartTimes.get(event.toolCallId) : undefined;
			if (event.toolCallId) this.toolStartTimes.delete(event.toolCallId);
			this.push({
				kind: "tool_end",
				toolName: event.toolName,
				toolCallId: event.toolCallId,
				isError: event.isError,
				output: toolResultText(event.result),
				...(startedAt !== undefined ? { durationMs: Math.max(0, Date.now() - startedAt) } : {}),
			});
		} else if (event.type === "compaction_start") {
			this.hooks.onCompactionStart?.(event.reason);
		} else if (event.type === "compaction_end") {
			if (!event.aborted) {
				const digest = this.hooks.localBoardDigestForCompaction?.();
				const session = this.session;
				if (digest && session?.sendCustomMessage) {
					void session
						.sendCustomMessage(
							{
								customType: "swarm-local-board-digest",
								content: digest,
								display: false,
								details: { kind: "compaction-local-board-digest" },
							},
							{ deliverAs: "steer" },
						)
						.catch(() => {
							// Best-effort injection; the system prompt digest and mirror file remain authoritative.
						});
				}
			}
		} else if (event.type === "agent_settled") {
			this.onAgentSettled(event.aborted);
		}
	}

	private onAgentSettled(aborted: boolean): void {
		if (this.settled || !this.session) return;
		const session = this.session;
		const recovery = aborted ? stutterRecovery(session.messages) : undefined;
		if (recovery === "pending") {
			this.hooks.onProgress(this.currentUsage());
			return;
		}
		const usage = this.currentUsage();
		const sessionId = this.sessionId;
		if (this.cancelled) {
			// The session may confirm the stop before the time limit's abort() returns.
			this.finishTurn({
				kind: this.timedOut ? "time_limit_exhausted" : "aborted",
				detail: this.cancelReason ?? t("已中止"),
				usage,
				sessionId,
			});
			return;
		}
		if (aborted) {
			if (recovery === "exhausted") {
				this.finishTurn({ kind: "model_error", detail: t("输出重复，自动恢复次数已用尽"), usage, sessionId });
			} else {
				this.finishTurn({ kind: "aborted", detail: t("成员执行被中止"), usage, sessionId });
			}
			return;
		}
		const failed = lastAssistantError(session.messages);
		if (failed !== undefined) {
			const detail = failed || t("模型请求失败");
			this.finishTurn({ kind: classifyModelError(detail), detail, usage, sessionId });
			return;
		}
		const spent = diffUsage(usage, this.baselineUsage);
		if (this.limits.tokenLimit !== null && spent.total > this.limits.tokenLimit) {
			this.finishTurn({
				kind: "token_budget_exhausted",
				detail: t("超出成员 token 上限（已用 {total}）", { total: spent.total }),
				usage,
				sessionId,
			});
			return;
		}
		this.finishTurn({ kind: "completed", usage, sessionId });
	}

	private armTimeLimit(): void {
		if (this.limits.timeLimitMin === null) return;
		this.timeLimitTimer = setTimeout(() => {
			this.cancelled = true;
			this.timedOut = true;
			this.cancelReason = t("超出单轮时间上限（{minutes} 分钟）", { minutes: String(this.limits.timeLimitMin) });
			void (async () => {
				try {
					if (this.session && !this.session.isIdle) await this.session.abort();
				} catch {
					// Ignore abort failure when settling due to timeout.
				}
				this.finishTurn({
					kind: "time_limit_exhausted",
					detail: this.cancelReason,
					usage: this.currentUsage(),
					sessionId: this.sessionId,
				});
			})();
		}, this.limits.timeLimitMin * 60_000);
		this.timeLimitTimer.unref?.();
	}

	private finishTurn(outcome: SwarmTurnOutcome): void {
		if (this.settled) return;
		this.settled = true;
		if (this.timeLimitTimer) {
			clearTimeout(this.timeLimitTimer);
			this.timeLimitTimer = undefined;
		}
		if (this.turnOpen) {
			this.turnOpen = false;
			this.push({
				kind: "status",
				status: outcome.kind === "completed" ? "done" : outcome.kind === "aborted" ? "aborted" : "error",
				note: outcome.detail ?? (outcome.kind === "completed" ? "本轮完成，进入等待" : outcome.kind),
			});
		}
		const resolve = this.resolveTurn;
		this.resolveTurn = undefined;
		this.cleanup();
		resolve?.(outcome);
	}

	private cleanup(): void {
		this.unsubscribe();
		this.unsubscribe = () => {};
		const release = this.releaseSession;
		this.releaseSession = undefined;
		release?.();
	}

	private push(step: Omit<SentinelEngineEvent, "seq" | "at">): void {
		this.hooks.onEvent({ ...step, at: Date.now() });
	}
}

function usageOf(stats: ReturnType<SwarmMemberSession["getSessionStats"]> | undefined): SentinelGoalUsage {
	if (!stats) return emptyUsage();
	return {
		input: stats.tokens.input,
		output: stats.tokens.output,
		total: stats.tokens.total,
		cost: typeof stats.cost === "number" ? stats.cost : null,
	};
}

interface MessageBlock {
	type?: string;
	text?: string;
	thinking?: string;
}

function messageBlocks(message: unknown): MessageBlock[] {
	const content = (message as { content?: unknown }).content;
	return Array.isArray(content) ? (content as MessageBlock[]) : [];
}

function toolResultText(result: unknown): string {
	const content = (result as { content?: unknown } | undefined)?.content;
	if (!Array.isArray(content)) return "";
	return (content as MessageBlock[])
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
}

/**
 * The error the last assistant message stopped with, when it stopped with one.
 * A provider failure ends the turn as a message with `stopReason: "error"`; it
 * does not reject the prompt. An error without a message comes back as "".
 */
export function lastAssistantError(messages: readonly unknown[]): string | undefined {
	const last = [...messages].reverse().find((message) => (message as { role?: string }).role === "assistant");
	if ((last as { stopReason?: string } | undefined)?.stopReason !== "error") return undefined;
	const error = (last as { errorMessage?: unknown } | undefined)?.errorMessage;
	return typeof error === "string" ? error.trim() : "";
}

/**
 * Decide whether an aborted settle was the loop guard cutting repeated output.
 * The guard appends its exhausted notice before settled listeners run, while a
 * recoverable nudge is only sent after they return: a cut turn with no exhausted
 * notice after it means the session is about to retry by itself.
 */
function stutterRecovery(messages: readonly unknown[]): "pending" | "exhausted" | undefined {
	let exhausted = false;
	for (let index = messages.length - 1; index >= 0; index--) {
		const raw = messages[index];
		if (typeof raw !== "object" || raw === null) continue;
		const message = raw as {
			role?: string;
			content?: unknown;
			customType?: string;
			details?: unknown;
			stopReason?: string;
		};
		if (message.role === "user") return undefined;
		if (message.role === "assistant") {
			return message.stopReason === "aborted" && messageText(message).includes("[输出因重复被中止，尾部已截断]")
				? exhausted
					? "exhausted"
					: "pending"
				: undefined;
		}
		if (message.role === "custom" && message.customType === LOOP_GUARD_CUSTOM_TYPE) {
			const details = message.details as { kind?: string; exhausted?: boolean } | undefined;
			if (details?.kind === "stutter" && details.exhausted === true) exhausted = true;
		}
	}
	return undefined;
}

export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Parse `target [note]` lines; used by both the engine and external submissions. */
export function parseTargetLines(text: string): { target: string; note?: string }[] {
	const targets: { target: string; note?: string }[] = [];
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const separator = trimmed.search(/[\s,，]/);
		if (separator === -1) {
			targets.push({ target: trimmed });
			continue;
		}
		const target = trimmed.slice(0, separator).trim();
		const note = trimmed.slice(separator + 1).trim();
		if (target) targets.push(note ? { target, note } : { target });
	}
	return targets;
}
