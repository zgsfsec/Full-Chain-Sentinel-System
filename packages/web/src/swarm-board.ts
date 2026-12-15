/**
 * Pure blackboard helpers: mention parsing, handle normalization, prompt formatting,
 * and restart-recovery detection for unconfirmed external write tool calls.
 *
 * Mentions (`@name`, `@group`, `@all`) decide notification recipients, never visibility:
 * every member in the swarm can read every post on the shared blackboard.
 */

import type {
	SentinelEngineEvent,
	SentinelSwarmArtifact,
	SentinelSwarmAssignment,
	SentinelSwarmAuthorRole,
	SentinelSwarmEvidenceRef,
	SentinelSwarmMember,
	SentinelSwarmMention,
	SentinelSwarmPost,
	SentinelSwarmReview,
} from "./protocol.ts";

/** Tools whose unclosed execution across a process restart must be verified before retrying. */
const EXTERNAL_WRITE_TOOLS = new Set([
	"bash",
	"write",
	"edit",
	"vuln_submit",
	"vuln_update",
	"vuln_delete",
	"asset_report",
	"asset_note",
	"api_model_submit",
	"source_model_submit",
	"api_model_done",
	"droid_shell",
	"ios_shell",
]);

/** Normalize a member or group handle for case-insensitive @mention matching. */
export function normalizeSwarmHandle(raw: string): string {
	const cleaned = raw
		.trim()
		.replace(/^@+/, "")
		.toLowerCase()
		.replace(/\s+/g, "-")
		.replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "");
	return cleaned.slice(0, 48);
}

/** Validate a proposed member name and derive its mention handle. */
export function parseSwarmMemberName(raw: string): { name: string; handle: string } | { error: string } {
	const name = raw.trim().replace(/^@+/, "");
	if (!name) return { error: "成员名称不能为空" };
	if (name.length > 48) return { error: "成员名称不能超过 48 个字符" };
	const handle = normalizeSwarmHandle(name);
	if (!handle) return { error: "成员名称必须包含字母、数字或中文字符" };
	if (handle === "all" || handle === "everyone" || handle === "operator" || handle === "system") {
		return { error: `成员名称「${name}」为保留标识，请换一个名称` };
	}
	return { name, handle };
}

/** Extract unique @tokens from free-form markdown text, ignoring emails and code spans. */
export function extractMentionTokens(body: string): string[] {
	// Strip fenced code blocks and inline code so examples/emails in code do not trigger mentions.
	const stripped = body.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]+`/g, " ");
	const found: string[] = [];
	const seen = new Set<string>();
	const pattern = /(^|[^a-zA-Z0-9._-])@([a-zA-Z0-9\u4e00-\u9fa5][a-zA-Z0-9\u4e00-\u9fa5_-]{0,47})/gu;
	for (const match of stripped.matchAll(pattern)) {
		const token = match[2];
		if (!token) continue;
		const key = token.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		found.push(token);
	}
	return found;
}

/**
 * Resolve mentions against active (non-removed) members at send time.
 * Explicit `explicitMentions` merge with inline `@tokens` found in `body`.
 * The author is never notified of their own post.
 */
export function resolveSwarmMentions(input: {
	body: string;
	explicitMentions?: readonly string[];
	members: readonly SentinelSwarmMember[];
	authorMemberId: string | null;
}): { mentions: SentinelSwarmMention[]; recipientMemberIds: string[] } {
	const activeMembers = input.members.filter((member) => member.status !== "removed");
	const byHandle = new Map<string, SentinelSwarmMember>();
	const byGroup = new Map<string, SentinelSwarmMember[]>();
	for (const member of activeMembers) {
		byHandle.set(member.handle, member);
		if (member.groupName) {
			const groupHandle = normalizeSwarmHandle(member.groupName);
			if (groupHandle) {
				const list = byGroup.get(groupHandle) ?? [];
				list.push(member);
				byGroup.set(groupHandle, list);
			}
		}
	}

	const rawTokens: string[] = [];
	const seenNormalized = new Set<string>();
	const pushToken = (raw: string): void => {
		const normalized = normalizeSwarmHandle(raw);
		if (!normalized || seenNormalized.has(normalized)) return;
		seenNormalized.add(normalized);
		rawTokens.push(raw.trim().replace(/^@+/, ""));
	};
	for (const token of input.explicitMentions ?? []) pushToken(token);
	for (const token of extractMentionTokens(input.body)) pushToken(token);

	const mentions: SentinelSwarmMention[] = [];
	const recipients = new Set<string>();

	for (const token of rawTokens) {
		const target = normalizeSwarmHandle(token);
		if (!target) continue;
		if (target === "all") {
			const ids = activeMembers.filter((member) => member.id !== input.authorMemberId).map((member) => member.id);
			mentions.push({ raw: "@all", kind: "all", target: "all", memberIds: ids });
			for (const id of ids) recipients.add(id);
			continue;
		}
		const direct = byHandle.get(target);
		if (direct) {
			const ids = direct.id === input.authorMemberId ? [] : [direct.id];
			mentions.push({ raw: `@${direct.name}`, kind: "member", target: direct.handle, memberIds: ids });
			for (const id of ids) recipients.add(id);
			continue;
		}
		const group = byGroup.get(target);
		if (group && group.length > 0) {
			const ids = group.filter((member) => member.id !== input.authorMemberId).map((member) => member.id);
			mentions.push({ raw: `@${token}`, kind: "group", target, memberIds: ids });
			for (const id of ids) recipients.add(id);
		}
	}

	return { mentions, recipientMemberIds: [...recipients] };
}

/** Validate and clean structured evidence references submitted by a model. */
export function normalizeEvidenceRefs(
	raw: readonly SentinelSwarmEvidenceRef[] | undefined,
): SentinelSwarmEvidenceRef[] {
	if (!Array.isArray(raw)) return [];
	const validKinds = new Set(["file", "vuln", "asset", "command", "url", "session", "other"]);
	const cleaned: SentinelSwarmEvidenceRef[] = [];
	for (const item of raw.slice(0, 30)) {
		if (!item || typeof item !== "object") continue;
		const ref = typeof item.ref === "string" ? item.ref.trim().slice(0, 1000) : "";
		if (!ref) continue;
		const kind = validKinds.has(item.kind) ? item.kind : "other";
		const label = typeof item.label === "string" && item.label.trim() ? item.label.trim().slice(0, 160) : undefined;
		cleaned.push(label ? { kind, ref, label } : { kind, ref });
	}
	return cleaned;
}

/**
 * Find write-like tool calls that started before a crash/restart without a matching
 * `tool_end` event. The recovery prompt marks them as unverified rather than blindly
 * retrying them.
 */
export function findUnconfirmedWriteTools(
	events: readonly SentinelEngineEvent[],
): Array<{ toolCallId: string; toolName: string; at: number }> {
	const open = new Map<string, { toolCallId: string; toolName: string; at: number }>();
	for (const event of events) {
		if (event.kind === "tool_start" && event.toolCallId && event.toolName) {
			if (EXTERNAL_WRITE_TOOLS.has(event.toolName) || event.toolName.startsWith("mcp__")) {
				open.set(event.toolCallId, { toolCallId: event.toolCallId, toolName: event.toolName, at: event.at });
			}
		} else if (event.kind === "tool_end" && event.toolCallId) {
			open.delete(event.toolCallId);
		}
	}
	return [...open.values()];
}

const AUTHOR_ROLE_LABELS: Record<SentinelSwarmAuthorRole, string> = {
	coordinator: "协调者",
	executor: "执行者",
	verifier: "验证者",
	operator: "操作员",
	system: "系统",
};

const ASSIGNMENT_STATUS_LABELS: Record<SentinelSwarmAssignment["status"], string> = {
	assigned: "已分工",
	in_progress: "执行中",
	submitted: "已提交待复核",
	in_review: "复核中",
	approved: "复核通过",
	rework_required: "需返工",
	insufficient_evidence: "证据不足",
	cancelled: "已取消",
};

const VERDICT_LABELS: Record<SentinelSwarmReview["verdict"], string> = {
	approved: "通过",
	rework_required: "需返工",
	insufficient_evidence: "证据不足",
};

export function formatPostLine(post: SentinelSwarmPost): string {
	const mentions = post.mentions.length > 0 ? ` → ${post.mentions.map((item) => item.raw).join(" ")}` : "";
	const refs =
		post.evidenceRefs.length > 0
			? `\n  证据引用：${post.evidenceRefs.map((ref) => `[${ref.kind}] ${ref.label ? `${ref.label}: ` : ""}${ref.ref}`).join("；")}`
			: "";
	return `#${post.seq} [${AUTHOR_ROLE_LABELS[post.authorRole]} @${post.authorName}${mentions}] (${post.kind})\n${post.body}${refs}`;
}

export function formatSwarmRoster(members: readonly SentinelSwarmMember[]): string {
	if (members.length === 0) return "（尚无成员）";
	return members
		.map((member) => {
			const group = member.groupName ? `，分组：@${member.groupName}` : "";
			const preset = member.presetName ? `，预设：${member.presetName}` : "";
			const model = member.modelLabel ? `，模型：${member.modelLabel}` : "";
			const reason =
				member.stateReason !== "idle" && member.stateReason !== "working"
					? `（${member.stateReason}${member.stateDetail ? `：${member.stateDetail}` : ""}）`
					: "";
			const statusLabel = member.status === "working" ? "工作中" : member.status === "waiting" ? "等待" : "已移除";
			return `- @${member.name} [${AUTHOR_ROLE_LABELS[member.role]}] ${statusLabel}${reason}${group}${preset}${model}，漏洞：${member.vulns}`;
		})
		.join("\n");
}

export function formatSwarmAssignments(
	assignments: readonly SentinelSwarmAssignment[],
	artifacts: readonly SentinelSwarmArtifact[],
	reviews: readonly SentinelSwarmReview[],
): string {
	if (assignments.length === 0) return "（尚无分工）";
	const artifactById = new Map(artifacts.map((artifact) => [artifact.id, artifact]));
	const reviewById = new Map(reviews.map((review) => [review.id, review]));
	return assignments
		.map((assignment) => {
			const artifact = assignment.latestArtifactId ? artifactById.get(assignment.latestArtifactId) : undefined;
			const review = assignment.latestReviewId ? reviewById.get(assignment.latestReviewId) : undefined;
			const verifier = assignment.verifierName ? `，验证者：@${assignment.verifierName}` : "";
			const artifactNote = artifact ? `，最新成果：${artifact.id} v${artifact.version}（${artifact.status}）` : "";
			const reviewNote = review ? `，最新复核：${VERDICT_LABELS[review.verdict]}（@${review.verifierName}）` : "";
			return `- [${ASSIGNMENT_STATUS_LABELS[assignment.status]}] ${assignment.id}「${assignment.title}」负责人：@${assignment.ownerName}${verifier}，目标：${assignment.target ?? "全局"}${assignment.requiresReview ? "，需独立复核" : "，免复核"}${artifactNote}${reviewNote}`;
		})
		.join("\n");
}

/** Build the wake message handed to a member when pending board notifications arrive. */
export function buildWakePrompt(input: {
	member: SentinelSwarmMember;
	posts: readonly SentinelSwarmPost[];
	assignments: readonly SentinelSwarmAssignment[];
	unconfirmedWrites?: ReadonlyArray<{ toolCallId: string; toolName: string; at: number }>;
}): string {
	const lines: string[] = [];
	if (input.unconfirmedWrites && input.unconfirmedWrites.length > 0) {
		lines.push(
			"【重启恢复提醒 — 待核实外部写操作】服务上次重启前，以下工具调用已开始但未确认是否完成：",
			...input.unconfirmedWrites.map((item) => `- ${item.toolName} (${item.toolCallId})`),
			"请先检查文件、漏洞/资产记录或目标状态等实际证据，再决定是否重试，禁止盲目重复写入。",
			"",
		);
	}
	lines.push(`黑板上有 ${input.posts.length} 条发给你的新通知（按工程内序号排序）：`, "");
	for (const post of input.posts) {
		lines.push(formatPostLine(post), "");
	}
	const mine = input.assignments.filter(
		(item) =>
			(item.ownerMemberId === input.member.id || item.verifierMemberId === input.member.id) &&
			item.status !== "cancelled",
	);
	if (mine.length > 0) {
		lines.push("与你相关的当前分工：");
		for (const item of mine) {
			lines.push(
				`- [${ASSIGNMENT_STATUS_LABELS[item.status]}] ${item.id}「${item.title}」（目标：${item.target ?? "全局"}）`,
			);
		}
		lines.push("");
	}
	lines.push(
		"处理规则：",
		"- 如需查看更早的黑板消息、成果或复核详情，调用 swarm_read_board。",
		"- 仅在有实质行动、关键发现、成果提交或明确答复时调用 swarm_post 发言；对纯广播/知会消息无需回复「收到」，直接结束本轮进入等待状态即可（等待不消耗 token）。",
	);
	return lines.join("\n");
}
