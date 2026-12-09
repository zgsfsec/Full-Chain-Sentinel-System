/**
 * One task's recorded work links, rendered for the commander.
 *
 * The commander already receives a task's own conclusion when the task ends.
 * What it cannot see is the path that conclusion came from: which sub-goals
 * were tried, what was abandoned, and what a spawned sub-agent actually did.
 * This module turns the analyzed graph into that summary, and says plainly when
 * the graph is only partly analyzed instead of presenting it as complete.
 */

import type { WorkProcesses, WorkWaitReason, WorkWaitResult } from "./work-process.ts";
import type { WorkNode, WorkNodeStatus, WorkProcessRef } from "./work-process-types.ts";

export interface WorkLinkTaskDigest {
	/** Ready-to-deliver text; empty when there is nothing to say. */
	text: string;
	/** False when the wait stopped before every record of this task was analyzed. */
	complete: boolean;
	/** Records of this task's lanes that were never analyzed. */
	pending: number;
	reason: WorkWaitReason;
	error: string | null;
	waitedMs: number;
}

const STATUS: Record<WorkNodeStatus, string> = {
	unknown: "未知",
	running: "进行中",
	done: "完成",
	failed: "失败",
	blocked: "阻塞",
	abandoned: "已放弃",
};

const BASIS: Record<WorkNode["intentBasis"], string> = {
	explicit: "明确表达",
	inferred: "模型推断",
	unknown: "无法判断",
};

const REASON: Record<WorkWaitReason, string> = {
	settled: "已全部反推",
	timeout: "等待超时",
	error: "分析出错且不再重试",
	disabled: "工作链路记录已关闭",
	unavailable: "工作链路服务不可用",
};

/** Per node: the analyzer appends across revisions, so the tail is the current state. */
const MAX_ITEMS = 3;
const MAX_ITEM_CHARS = 160;
/** Per owner: a long task must not bury the commander in steps. */
const MAX_STEPS_PER_OWNER = 6;
/** Whole digest: it is context for a decision, not an archive. */
const MAX_DIGEST_CHARS = 6000;

function clip(value: string, limit = MAX_ITEM_CHARS): string {
	const text = value.replace(/\s+/g, " ").trim();
	return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function items(values: string[]): string {
	return values
		.slice(-MAX_ITEMS)
		.map((value) => clip(value))
		.filter(Boolean)
		.join("；");
}

/**
 * The lanes that belong to one task: the task's own lane, plus the lane of
 * every sub-agent spawned inside it. Empty means the task has no recorded
 * links at all, which is not the same as "nothing happened".
 */
export function taskWorkLinkOwnerIds(nodes: WorkNode[], taskId: string): string[] {
	const taskNodeId = `task:${taskId}`;
	if (!nodes.some((node) => node.id === taskNodeId)) return [];
	const owners = new Set<string>([taskId]);
	for (const node of nodes) {
		if (node.kind === "agent" && node.parentId === taskNodeId && node.ownerId.startsWith("subagent:")) {
			owners.add(node.ownerId);
		}
	}
	return [...owners];
}

function stepsOf(nodes: WorkNode[], ownerId: string): WorkNode[] {
	return nodes
		.filter((node) => node.ownerId === ownerId && (node.kind === "step" || node.kind === "goal"))
		.sort((left, right) => left.startedAt - right.startedAt || left.id.localeCompare(right.id));
}

function renderSteps(nodes: WorkNode[], indent: string): string[] {
	const shown = nodes.slice(-MAX_STEPS_PER_OWNER);
	const lines: string[] = [];
	if (nodes.length > shown.length) lines.push(`${indent}…（较早的 ${nodes.length - shown.length} 个步骤已省略）`);
	for (const node of shown) {
		lines.push(`${indent}- 「${clip(node.title, 80)}」（${STATUS[node.status]}）`);
		if (node.intent.trim()) lines.push(`${indent}  意图：${clip(node.intent)}（${BASIS[node.intentBasis]}）`);
		if (node.actions.length) lines.push(`${indent}  动作：${items(node.actions)}`);
		if (node.outcomes.length) lines.push(`${indent}  结果：${items(node.outcomes)}`);
	}
	return lines;
}

export function renderTaskWorkLinkDigest(input: {
	taskId: string;
	nodes: WorkNode[];
	/** Present when the wait stopped before every record was analyzed. */
	incomplete?: { pending: number; reason: WorkWaitReason; waitedMs: number; error?: string | null } | null;
	limit?: number;
}): string {
	const taskNodeId = `task:${input.taskId}`;
	const task = input.nodes.find((node) => node.id === taskNodeId);
	if (!task) return "";
	const lines: string[] = [
		`【工作链路·反推参考】任务 ${input.taskId}「${clip(task.title, 80)}」`,
		// Said on every hand-over, finished or not: a reconstruction from records
		// is not the run itself, and the commander must not treat it as evidence.
		"- 说明：以下内容由会话与工具记录反推得到，不是任务真实执行过程的原样记录；不管任务有没有完成，它对编排只起参考作用，不能当作结论或证据。",
		`- 状态：${STATUS[task.status]}`,
	];
	if (task.intent.trim()) lines.push(`- 意图：${clip(task.intent, 400)}`);
	const own = stepsOf(input.nodes, input.taskId);
	lines.push(`- 步骤（${own.length}）：`);
	lines.push(...(own.length ? renderSteps(own, "  ") : ["  （暂无已分析的步骤）"]));
	const subagents = input.nodes.filter(
		(node) => node.kind === "agent" && node.parentId === taskNodeId && node.ownerId.startsWith("subagent:"),
	);
	if (subagents.length) {
		lines.push(`- 子 Agent（${subagents.length}）：`);
		for (const subagent of subagents) {
			lines.push(`  - 「${clip(subagent.title, 80)}」（${STATUS[subagent.status]}）`);
			if (subagent.intent.trim()) lines.push(`    意图：${clip(subagent.intent, 400)}`);
			if (subagent.outcomes.length) lines.push(`    结果：${items(subagent.outcomes)}`);
			lines.push(...renderSteps(stepsOf(input.nodes, subagent.ownerId), "    "));
		}
	}
	if (input.incomplete) {
		const { pending, reason, waitedMs, error } = input.incomplete;
		// Why it stopped matters as much as how much is missing: "等待超时" means
		// more analysis is coming, while a failure means the commander is looking
		// at everything this link will produce on its own.
		const failure = error?.trim() ? `，最近一次失败：${clip(error, 200)}` : "";
		lines.push(
			`- 未完成：还有 ${pending} 条记录没有反推（已等待 ${Math.round(waitedMs / 1000)} 秒，原因：${REASON[reason]}${failure}），以上只是已反推的部分。`,
		);
	}
	const limit = input.limit ?? MAX_DIGEST_CHARS;
	const text = lines.join("\n");
	return text.length > limit ? `${text.slice(0, limit)}\n…（摘要过长已截断）` : text;
}

/**
 * Wait for one task's lanes to be analyzed, then render them. Returns null when
 * the task has no recorded links — the caller must not invent a summary then.
 */
export async function taskWorkLinkDigest(
	processes: Pick<WorkProcesses, "detail" | "waitForLanes">,
	ref: WorkProcessRef,
	taskId: string,
	options: { deadlineAt: number; intervalMs?: number },
): Promise<WorkLinkTaskDigest | null> {
	let nodes: WorkNode[];
	try {
		nodes = (await processes.detail(ref)).nodes;
	} catch {
		return null;
	}
	const ownerIds = taskWorkLinkOwnerIds(nodes, taskId);
	if (ownerIds.length === 0) return null;
	let wait: WorkWaitResult;
	try {
		wait = await processes.waitForLanes(ref, ownerIds, options);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { text: "", complete: false, pending: 0, reason: "unavailable", error: message, waitedMs: 0 };
	}
	// The graph moved while waiting: render what it looks like now, not before.
	try {
		nodes = (await processes.detail(ref)).nodes;
	} catch {
		// Keep the nodes read before the wait; they are older, not wrong.
	}
	const pending = wait.pending.reduce((total, lane) => total + lane.pending, 0);
	const text = renderTaskWorkLinkDigest({
		taskId,
		nodes,
		incomplete: wait.complete ? null : { pending, reason: wait.reason, waitedMs: wait.waitedMs, error: wait.error },
	});
	if (!text) return null;
	return {
		text,
		complete: wait.complete,
		pending,
		reason: wait.reason,
		error: wait.error,
		waitedMs: wait.waitedMs,
	};
}
