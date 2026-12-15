/**
 * Labels for the protocol's own status values. The board, the member table and
 * the artifact drawer show these words instead of identifiers such as
 * `rework_required`.
 */

import { t } from "./i18n.ts";
import type {
	SentinelSwarmArtifact,
	SentinelSwarmArtifactKind,
	SentinelSwarmArtifactStatus,
	SentinelSwarmAssignment,
	SentinelSwarmAssignmentStatus,
	SentinelSwarmAuthorRole,
	SentinelSwarmMember,
	SentinelSwarmMemberStateReason,
	SentinelSwarmPost,
	SentinelSwarmPostKind,
	SentinelSwarmReview,
	SentinelSwarmReviewVerdict,
} from "./types.ts";

const ASSIGNMENT_STATUS: Record<SentinelSwarmAssignmentStatus, string> = {
	assigned: "已分配",
	in_progress: "进行中",
	submitted: "已提交",
	in_review: "复核中",
	approved: "已通过",
	rework_required: "需返工",
	insufficient_evidence: "证据不足",
	cancelled: "已取消",
};

const ARTIFACT_STATUS: Record<SentinelSwarmArtifactStatus, string> = {
	submitted: "已提交",
	approved: "已通过",
	rework_required: "需返工",
	insufficient_evidence: "证据不足",
	superseded: "已被新版本取代",
};

const VERDICT: Record<SentinelSwarmReviewVerdict, string> = {
	approved: "复核通过",
	rework_required: "需返工",
	insufficient_evidence: "证据不足",
};

/** Colour families of the antd tag presets, so a status reads the same everywhere it is shown. */
export type LabelTone = "success" | "warning" | "error" | "processing" | "default";

export function assignmentTone(status: SentinelSwarmAssignmentStatus): LabelTone {
	switch (status) {
		case "approved":
			return "success";
		case "rework_required":
		case "insufficient_evidence":
			return "error";
		case "in_progress":
		case "in_review":
			return "processing";
		case "submitted":
			return "warning";
		case "assigned":
		case "cancelled":
			return "default";
	}
}

export function artifactTone(status: SentinelSwarmArtifactStatus): LabelTone {
	switch (status) {
		case "approved":
			return "success";
		case "submitted":
			return "warning";
		case "rework_required":
		case "insufficient_evidence":
			return "error";
		case "superseded":
			return "default";
	}
}

export function verdictTone(verdict: SentinelSwarmReviewVerdict): "success" | "error" | "warning" {
	switch (verdict) {
		case "approved":
			return "success";
		case "rework_required":
			return "error";
		case "insufficient_evidence":
			return "warning";
	}
}

export const assignmentStatusLabel = (status: SentinelSwarmAssignmentStatus): string => t(ASSIGNMENT_STATUS[status]);
export const artifactStatusLabel = (status: SentinelSwarmArtifactStatus): string => t(ARTIFACT_STATUS[status]);
export const reviewVerdictLabel = (verdict: SentinelSwarmReviewVerdict): string => t(VERDICT[verdict]);

export const ARTIFACT_KIND_META: Record<SentinelSwarmArtifactKind, LabelMeta> = {
	general: { label: "未分类", color: "default" },
	finding: { label: "发现", color: "orange" },
	profile: { label: "画像", color: "purple" },
	record: { label: "记录", color: "blue" },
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

export const assignmentKindLabel = (kind: string): string => t(ASSIGNMENT_KIND_LABELS[kind] ?? kind);
export const objectKindLabel = (kind: string): string => t(OBJECT_KIND_LABELS[kind] ?? kind);
export const artifactKindMeta = (kind: SentinelSwarmArtifactKind): LabelMeta =>
	ARTIFACT_KIND_META[kind] ?? ARTIFACT_KIND_META.general;

export interface LabelMeta {
	label: string;
	/** An antd tag preset colour. */
	color: string;
}

export const ROLE_META: Record<SentinelSwarmAuthorRole, LabelMeta> = {
	coordinator: { label: "协调者", color: "purple" },
	executor: { label: "执行者", color: "blue" },
	verifier: { label: "验证者", color: "cyan" },
	operator: { label: "操作员", color: "gold" },
	system: { label: "系统", color: "default" },
};

export const KIND_META: Record<SentinelSwarmPostKind, LabelMeta> = {
	brief: { label: "成员说明", color: "geekblue" },
	assignment: { label: "公开分工", color: "blue" },
	artifact: { label: "候选成果", color: "orange" },
	review: { label: "独立复核", color: "green" },
	steering: { label: "操作员要求", color: "gold" },
	message: { label: "协作消息", color: "default" },
	system: { label: "系统通知", color: "default" },
};

const REASON_META: Partial<Record<SentinelSwarmMemberStateReason, LabelMeta>> = {
	queued_slot: { label: "等待并发槽位", color: "processing" },
	paused: { label: "已暂停", color: "warning" },
	model_error: { label: "模型错误", color: "error" },
	quota_error: { label: "额度/限流", color: "error" },
	budget_exhausted: { label: "预算上限", color: "warning" },
	stopped: { label: "已终止", color: "default" },
};

/** The two tags that say how a member is: working, waiting or removed, and why it waits. */
export function memberStateMeta(member: SentinelSwarmMember): { status: LabelMeta; reason: LabelMeta | undefined } {
	const status: LabelMeta =
		member.status === "working"
			? { label: t("工作中"), color: "processing" }
			: member.status === "waiting"
				? { label: t("等待"), color: "default" }
				: { label: t("已移除"), color: "default" };
	const reason = REASON_META[member.stateReason];
	return {
		status,
		reason: reason && member.status === "waiting" ? { label: t(reason.label), color: reason.color } : undefined,
	};
}

/** The clock time of a board post, without the date: a board is read within one sitting. */
export function postClock(createdAt: number): string {
	return new Date(createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** Who wrote a post: a member's handle, or the role when no member did (the operator's request, a system notice). */
export function postAuthor(post: Pick<SentinelSwarmPost, "authorMemberId" | "authorName" | "authorRole">): string {
	return post.authorMemberId ? `@${post.authorName}` : t(ROLE_META[post.authorRole].label);
}

/** `【候选成果 v1】分工 assign-1 (@audit) 请复核` → `分工 assign-1 (@audit) 请复核`: the bracket title is the kind, shown as a tag already. */
const BRACKET_TITLE = /^【[^】]*】\s*/;
const ENTITY_ID = /\b(?:assign|art|rev|post|m|member|session)-[A-Za-z0-9_-]{3,}\b/g;

/**
 * One line that says what a post is, for the places that list posts (a member's
 * last post): its own words where it has any, else what it did. Identifiers are
 * left out; the full text is one click away.
 */
export function postHeadline(
	post: SentinelSwarmPost,
	entities: { assignments: readonly SentinelSwarmAssignment[]; artifacts: readonly SentinelSwarmArtifact[]; reviews: readonly SentinelSwarmReview[] },
): string {
	const assignment = entities.assignments.find((item) => item.id === post.assignmentId);
	switch (post.kind) {
		case "brief":
			return t("成员入队：{name}", { name: post.mentions[0]?.raw ?? post.body.replace(BRACKET_TITLE, "") });
		case "assignment": {
			if (assignment) return `${t("发布分工")}「${assignment.title}」`;
			const changed = /调整|取消|更新/.test(post.body);
			return changed ? t("调整分工") : t("发布分工");
		}
		case "artifact": {
			const artifact = entities.artifacts.find((item) => item.id === post.artifactId);
			return artifact
				? t("提交成果 v{version}：「{title}」", { version: artifact.version, title: assignment?.title ?? t("分工") })
				: t("提交成果");
		}
		case "review": {
			const review = entities.reviews.find((item) => item.id === post.reviewId);
			return review
				? t("复核 {verdict}：「{title}」", {
						verdict: reviewVerdictLabel(review.verdict),
						title: assignment?.title ?? t("分工"),
					})
				: t("提交复核");
		}
		default:
			return post
				.body.replace(BRACKET_TITLE, "")
				.replace(ENTITY_ID, "…")
				.replace(/\s+/g, " ")
				.trim()
				.slice(0, 60);
	}
}
