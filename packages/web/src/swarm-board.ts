/**
 * Pure blackboard helpers: mention parsing, handle normalization, prompt formatting,
 * and restart-recovery detection for unconfirmed external write tool calls.
 *
 * Mentions (`@name`, `@group`, `@all`) decide notification recipients. In a classic
 * run every member can read every post; in a multi-hive run each member only reads
 * and is notified inside its own hive (plus the coordinator), so mentions never
 * cross a hive boundary.
 */

import type {
	SentinelEngineEvent,
	SentinelSwarmArtifact,
	SentinelSwarmArtifactKind,
	SentinelSwarmAssignment,
	SentinelSwarmAuthorRole,
	SentinelSwarmEvidenceRef,
	SentinelSwarmHive,
	SentinelSwarmMember,
	SentinelSwarmMention,
	SentinelSwarmObject,
	SentinelSwarmPost,
	SentinelSwarmReview,
} from "./protocol.ts";
import { normalizeTeamGoalRoundLimit, teamGoalPauseLabel, teamGoalStatusLabel } from "./swarm-goal.ts";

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

const OBJECT_KIND_LABELS: Record<string, string> = {
	general: "未分类",
	host: "主机",
	service: "服务",
	repository: "代码仓库",
	document: "文档",
	account: "账号",
	cloud: "云资源",
	process: "流程",
	dataset: "数据集",
};

const ASSIGNMENT_KIND_LABELS: Record<string, string> = {
	general: "未分类",
	test: "测试",
	audit: "审计",
	check: "核查",
	incident: "事件",
	remediate: "修复",
	model: "建模",
};

const ARTIFACT_KIND_LABELS: Record<SentinelSwarmArtifactKind, string> = {
	general: "未分类",
	finding: "发现",
	profile: "画像",
	record: "记录",
};

export function objectKindLabel(kind: string): string {
	return OBJECT_KIND_LABELS[kind] ?? kind;
}

export function assignmentKindLabel(kind: string): string {
	return ASSIGNMENT_KIND_LABELS[kind] ?? kind;
}

export function artifactKindLabel(kind: SentinelSwarmArtifactKind): string {
	return ARTIFACT_KIND_LABELS[kind] ?? kind;
}

/** Open-vocabulary kind: lowercased, trimmed, whitespace collapsed; empty becomes the fallback. */
export function normalizeSwarmKind(raw: unknown, fallback = "general"): string {
	if (typeof raw !== "string") return fallback;
	const kind = raw
		.trim()
		.toLowerCase()
		.replace(/\s+/g, "-")
		.replace(/[\u0000-\u001f\u007f]/g, "")
		.slice(0, 40);
	return kind || fallback;
}

export function normalizeSwarmArtifactKind(raw: unknown): SentinelSwarmArtifactKind {
	return raw === "finding" || raw === "profile" || raw === "record" || raw === "general" ? raw : "general";
}

/** Dedupe key for objects: normalized ref, falling back to normalized label. */
export function normalizeSwarmObjectKey(label: string, ref?: string | null): string {
	return (ref?.trim() || label.trim()).replace(/\s+/g, " ").toLowerCase().replace(/\/+$/, "").trim();
}

export function formatPostLine(post: SentinelSwarmPost, options: { hiveName?: string | null } = {}): string {
	const mentions = post.mentions.length > 0 ? ` → ${post.mentions.map((item) => item.raw).join(" ")}` : "";
	const hive = options.hiveName ? ` [蜂巢：${options.hiveName}]` : "";
	const refs =
		post.evidenceRefs.length > 0
			? `\n  证据引用：${post.evidenceRefs.map((ref) => `[${ref.kind}] ${ref.label ? `${ref.label}: ` : ""}${ref.ref}`).join("；")}`
			: "";
	return `#${post.seq}${hive} [${AUTHOR_ROLE_LABELS[post.authorRole]} @${post.authorName}${mentions}] (${post.kind})\n${post.body}${refs}`;
}

export function formatSwarmRoster(members: readonly SentinelSwarmMember[]): string {
	if (members.length === 0) return "（尚无成员）";
	return members
		.map((member) => {
			const group = member.groupName ? `，分组：@${member.groupName}` : "";
			const preset = member.presetName ? `，预设：${member.presetName}` : "";
			const reason =
				member.stateReason !== "idle" && member.stateReason !== "working"
					? `（${member.stateReason}${member.stateDetail ? `：${member.stateDetail}` : ""}）`
					: "";
			const statusLabel = member.status === "working" ? "工作中" : member.status === "waiting" ? "等待" : "已移除";
			return `- @${member.name} [${AUTHOR_ROLE_LABELS[member.role]}] ${statusLabel}${reason}${group}${preset}，漏洞：${member.vulns}`;
		})
		.join("\n");
}

export function formatSwarmObjects(objects: readonly SentinelSwarmObject[], limit = 40): string {
	if (objects.length === 0) return "（尚无对象）";
	const lines = objects.slice(0, limit).map((object) => {
		const kind = object.kind !== "general" ? `[${objectKindLabel(object.kind)}] ` : "";
		const ref = object.ref && object.ref !== object.label ? `（${object.ref}）` : "";
		const note = object.note ? ` — ${object.note}` : "";
		return `- ${object.id} ${kind}${object.label}${ref}${note}`;
	});
	if (objects.length > limit) lines.push(`- 另有 ${objects.length - limit} 个对象未列出。`);
	return lines.join("\n");
}

export interface FormatSwarmAssignmentsOptions {
	/** When false (default when open items exceed threshold or compact view is requested), settled assignments are folded into a summary count. */
	includeSettled?: boolean;
	/** Max assignments listed in full before folding the rest; defaults to 40 when includeSettled is false, unlimited when true. */
	limit?: number;
}

function isSettledForBoard(assignment: SentinelSwarmAssignment): boolean {
	return (
		assignment.status === "approved" ||
		assignment.status === "cancelled" ||
		(assignment.status === "submitted" && !assignment.requiresReview)
	);
}

export function formatSwarmAssignments(
	assignments: readonly SentinelSwarmAssignment[],
	artifacts: readonly SentinelSwarmArtifact[],
	reviews: readonly SentinelSwarmReview[],
	objects: readonly SentinelSwarmObject[] = [],
	options: FormatSwarmAssignmentsOptions = {},
): string {
	if (assignments.length === 0) return "（尚无分工）";
	const artifactById = new Map(artifacts.map((artifact) => [artifact.id, artifact]));
	const reviewById = new Map(reviews.map((review) => [review.id, review]));
	const objectById = new Map(objects.map((object) => [object.id, object]));
	// Fold settled assignments automatically once the board grows past 12 assignments,
	// unless the caller explicitly asked for includeSettled: true.
	const foldSettled =
		options.includeSettled === false || (options.includeSettled === undefined && assignments.length > 12);
	const visible = foldSettled ? assignments.filter((item) => !isSettledForBoard(item)) : assignments;
	const foldedApproved = foldSettled
		? assignments.filter(
				(item) => item.status === "approved" || (item.status === "submitted" && !item.requiresReview),
			).length
		: 0;
	const foldedCancelled = foldSettled ? assignments.filter((item) => item.status === "cancelled").length : 0;
	const cap = options.limit ?? (options.includeSettled === true ? visible.length : 40);
	const sliced = visible.slice(0, cap);

	const lines = sliced.map((assignment) => {
		const artifact = assignment.latestArtifactId ? artifactById.get(assignment.latestArtifactId) : undefined;
		const review = assignment.latestReviewId ? reviewById.get(assignment.latestReviewId) : undefined;
		const object = assignment.objectId ? objectById.get(assignment.objectId) : undefined;
		const verifier = assignment.verifierName ? `，验证者：@${assignment.verifierName}` : "";
		const objectNote = object ? `，对象：${object.label}` : "";
		const kindNote = assignment.kind !== "general" ? `，事项类型：${assignmentKindLabel(assignment.kind)}` : "";
		const sourceNote = assignment.sourceArtifactId
			? `，派生自成果：${assignment.sourceArtifactId}`
			: assignment.sourceReviewId
				? `，派生自复核：${assignment.sourceReviewId}`
				: "";
		const artifactNote = artifact
			? `，最新成果：${artifact.id} v${artifact.version}（${artifactKindLabel(artifact.kind)}，${artifact.status}）`
			: "";
		const reviewNote = review ? `，最新复核：${VERDICT_LABELS[review.verdict]}（@${review.verifierName}）` : "";
		return `- [${ASSIGNMENT_STATUS_LABELS[assignment.status]}] ${assignment.id}「${assignment.title}」负责人：@${assignment.ownerName}${verifier}，目标：${assignment.target ?? "全局"}${objectNote}${kindNote}${sourceNote}${assignment.requiresReview ? "，需独立复核" : "，免复核"}${assignment.parallelIntents ? "，多意图并发" : ""}${artifactNote}${reviewNote}`;
	});
	if (visible.length === 0 && foldSettled) {
		lines.push("（当前无未结案分工）");
	}
	if (visible.length > sliced.length) {
		lines.push(
			`- 另有 ${visible.length - sliced.length} 项分工未展开（传 include_settled=true 或 assignment_id 查看详情）。`,
		);
	}
	if (foldedApproved > 0 || foldedCancelled > 0) {
		const parts: string[] = [];
		if (foldedApproved > 0) parts.push(`已结案 ${foldedApproved} 项`);
		if (foldedCancelled > 0) parts.push(`已取消 ${foldedCancelled} 项`);
		lines.push(
			`（已折叠${parts.join("、")}，摘要见上方【结论摘要】；如需展开全部历史分工请传 include_settled=true）`,
		);
	}
	return lines.join("\n");
}

const CONCLUSION_DIGEST_ITEM_CHARS = 300;
const CONCLUSION_DIGEST_TOTAL_CHARS = 2000;
const CONCLUSION_DIGEST_MAX_ITEMS = 24;

function compactDigestText(raw: string): string {
	const text = raw.trim().replace(/\s+/g, " ");
	return text.length > CONCLUSION_DIGEST_ITEM_CHARS ? `${text.slice(0, CONCLUSION_DIGEST_ITEM_CHARS)}…` : text;
}

/**
 * Deterministic summary of the latest artifact conclusions grouped by assignment
 * status. It only reads existing records, so every member and the coordinator see
 * the same state without another model call; negative conclusions and rework
 * issues stay visible instead of disappearing into the linear post feed.
 */
export function formatSwarmConclusionDigest(
	assignments: readonly SentinelSwarmAssignment[],
	artifacts: readonly SentinelSwarmArtifact[],
	reviews: readonly SentinelSwarmReview[],
): string {
	const artifactById = new Map(artifacts.map((item) => [item.id, item]));
	const reviewById = new Map(reviews.map((item) => [item.id, item]));
	const approved: string[] = [];
	const pending: string[] = [];
	const active: string[] = [];
	let cancelled = 0;
	for (const assignment of assignments) {
		if (assignment.status === "cancelled") {
			cancelled += 1;
			continue;
		}
		const artifact = assignment.latestArtifactId ? artifactById.get(assignment.latestArtifactId) : undefined;
		const review = assignment.latestReviewId ? reviewById.get(assignment.latestReviewId) : undefined;
		const artifactNote = artifact ? `v${artifact.version}` : "缺失";
		if (assignment.status === "approved") {
			const conclusion = artifact ? compactDigestText(artifact.conclusion) : "（无成果记录）";
			approved.push(`- ${assignment.id}「${assignment.title}」（成果 ${artifactNote}）：${conclusion}`);
		} else if (
			assignment.status === "submitted" ||
			assignment.status === "in_review" ||
			assignment.status === "rework_required" ||
			assignment.status === "insufficient_evidence"
		) {
			const conclusion = artifact ? compactDigestText(artifact.conclusion) : "（无成果记录）";
			const issues = review && review.issues.length > 0 ? `：${compactDigestText(review.issues.join("；"))}` : "";
			const reviewNote = review
				? `；复核 ${VERDICT_LABELS[review.verdict]}（@${review.verifierName}）${issues}`
				: "";
			pending.push(
				`- ${assignment.id}「${assignment.title}」[${ASSIGNMENT_STATUS_LABELS[assignment.status]}]（成果 ${artifactNote}）：${conclusion}${reviewNote}`,
			);
		} else {
			active.push(
				`- ${assignment.id}「${assignment.title}」@${assignment.ownerName}（${ASSIGNMENT_STATUS_LABELS[assignment.status]}）`,
			);
		}
	}

	const lines: string[] = ["【结论摘要】（自动汇总自成果与复核，供参考）"];
	let budget = CONCLUSION_DIGEST_TOTAL_CHARS;
	let listed = 0;
	let omitted = 0;
	for (const section of [
		{ title: "已确认", items: approved },
		{ title: "待复核/需补充", items: pending },
		{ title: "进行中", items: active },
	]) {
		if (section.items.length === 0) continue;
		lines.push(`${section.title}（${section.items.length} 项）：`);
		for (const item of section.items) {
			if (listed >= CONCLUSION_DIGEST_MAX_ITEMS || budget <= 0) {
				omitted += 1;
				continue;
			}
			const clipped = item.length <= budget ? item : `${item.slice(0, Math.max(0, budget - 1))}…`;
			lines.push(clipped);
			budget = Math.max(0, budget - clipped.length - 1);
			listed += 1;
		}
	}
	if (listed === 0) lines.push("（暂无已提交成果）");
	if (omitted > 0) lines.push(`（另有 ${omitted} 项因摘要长度上限未列出）`);
	if (cancelled > 0) lines.push(`（已取消分工 ${cancelled} 项，未列入摘要）`);
	return lines.join("\n");
}

/** Per-hive counts used by the coordinator's hive overview (overview never leaks other hives to a member). */
export interface SwarmHiveSummary {
	hive: SentinelSwarmHive;
	memberCount: number;
	openAssignmentCount: number;
	settledAssignmentCount: number;
	artifactCount: number;
	reviewCount: number;
	postCount: number;
}

/** Build per-hive summaries from the engine's full records. */
export function buildSwarmHiveSummaries(input: {
	hives: readonly SentinelSwarmHive[];
	members: readonly SentinelSwarmMember[];
	assignments: readonly SentinelSwarmAssignment[];
	artifacts: readonly SentinelSwarmArtifact[];
	reviews: readonly SentinelSwarmReview[];
	posts: readonly SentinelSwarmPost[];
	/** Optional per-hive post counts when callers do not load every post. */
	postCounts?: ReadonlyMap<string, number>;
}): SwarmHiveSummary[] {
	return input.hives.map((hive) => {
		const members = input.members.filter((member) => member.hiveId === hive.id && member.status !== "removed");
		const assignments = input.assignments.filter((assignment) => (assignment.hiveId ?? null) === hive.id);
		const settled = assignments.filter((assignment) => isSettledForBoard(assignment)).length;
		return {
			hive,
			memberCount: members.length,
			openAssignmentCount: assignments.length - settled,
			settledAssignmentCount: settled,
			artifactCount: input.artifacts.filter((artifact) => (artifact.hiveId ?? null) === hive.id).length,
			reviewCount: input.reviews.filter((review) => (review.hiveId ?? null) === hive.id).length,
			postCount:
				input.postCounts?.get(hive.id) ?? input.posts.filter((post) => (post.hiveId ?? null) === hive.id).length,
		};
	});
}

/** Coordinator-facing overview of every hive: status, Goal, counts and close notes. */
export function formatSwarmHiveOverview(summaries: readonly SwarmHiveSummary[], roundLimit: number): string {
	if (summaries.length === 0) {
		return "（尚无蜂巢；多蜂巢模式下请先调用 swarm_hive_create 创建蜂巢）";
	}
	const limit = normalizeTeamGoalRoundLimit(roundLimit);
	return summaries
		.map((summary) => {
			const hive = summary.hive;
			const statusLabel = hive.status === "closed" ? "已结案" : "进行中";
			const lines = [
				`- [${statusLabel}] ${hive.id} 蜂巢 #${hive.seq}「${hive.name}」(handle: ${hive.handle}) — 成员 ${summary.memberCount}，未结案分工 ${summary.openAssignmentCount}（已结案 ${summary.settledAssignmentCount}），成果 ${summary.artifactCount}，复核 ${summary.reviewCount}，消息 ${summary.postCount}`,
			];
			if (hive.description) lines.push(`  说明：${compactDigestText(hive.description)}`);
			if (hive.goal) {
				const pause = hive.goal.pauseReason ? `，上次暂停：${teamGoalPauseLabel(hive.goal.pauseReason)}` : "";
				lines.push(
					`  Goal：${teamGoalStatusLabel(hive.goal.status)} · ${hive.goal.roundsUsed}/${limit} 轮${pause} · 目标：${compactDigestText(hive.goal.objective)}`,
				);
				if (hive.goal.progress.done.length > 0) {
					lines.push(`  已完成：${hive.goal.progress.done.map(compactDigestText).join("；")}`);
				}
				if (hive.goal.progress.todo.length > 0) {
					lines.push(`  待办：${hive.goal.progress.todo.map(compactDigestText).join("；")}`);
				}
				if (hive.goal.progress.blockers.length > 0) {
					lines.push(`  阻塞：${hive.goal.progress.blockers.map(compactDigestText).join("；")}`);
				}
				if (hive.goal.completion) lines.push(`  完成结论：${compactDigestText(hive.goal.completion.summary)}`);
				if (hive.goal.blocked) lines.push(`  阻塞原因：${compactDigestText(hive.goal.blocked.reason)}`);
			} else {
				lines.push("  Goal：未设置");
			}
			if (hive.closeNote) lines.push(`  结案说明：${compactDigestText(hive.closeNote)}`);
			return lines.join("\n");
		})
		.join("\n");
}

/** Build the wake message handed to a member when pending board notifications arrive. */
export function buildWakePrompt(input: {
	member: SentinelSwarmMember;
	hiveName?: string | null;
	/** Per-hive names for a reader that sees posts from several hives (the coordinator). */
	hiveNames?: ReadonlyMap<string, string>;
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
	if (input.hiveName) {
		lines.push(
			`你所在蜂巢：「${input.hiveName}」。本巢的黑板消息、成员、对象、分工与成果只在本巢内可见，不会与其他蜂巢互通。`,
			"",
		);
	}
	lines.push(`黑板上有 ${input.posts.length} 条发给你的新通知（按工程内序号排序）：`, "");
	for (const post of input.posts) {
		const hiveName = input.hiveName ?? (post.hiveId ? (input.hiveNames?.get(post.hiveId) ?? null) : null);
		lines.push(formatPostLine(post, { hiveName }), "");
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
