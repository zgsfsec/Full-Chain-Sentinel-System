/**
 * The protocol's status values reach the screen as words. A missing English
 * entry would fall back to the Chinese source, so the English assertions double
 * as a check that the translation table covers every status.
 */

import { afterEach, expect, test } from "vitest";
import { storeLanguage } from "./i18n.ts";
import { ARTIFACT_V1, ARTIFACT_V2, ASSIGNMENT, BOARD, post, RECON, REVIEW_V1, REVIEW_V2 } from "./swarm-fixtures.ts";
import {
	artifactKindMeta,
	artifactStatusLabel,
	artifactTone,
	assignmentKindLabel,
	assignmentStatusLabel,
	assignmentTone,
	memberStateMeta,
	objectKindLabel,
	postAuthor,
	postHeadline,
	reviewVerdictLabel,
	verdictTone,
} from "./swarm-labels.ts";
import type { SentinelSwarmArtifactStatus, SentinelSwarmAssignmentStatus, SentinelSwarmReviewVerdict } from "./types.ts";

afterEach(() => {
	storeLanguage("zh");
});

const ASSIGNMENT_STATUSES: SentinelSwarmAssignmentStatus[] = [
	"assigned",
	"in_progress",
	"submitted",
	"in_review",
	"approved",
	"rework_required",
	"insufficient_evidence",
	"cancelled",
];
const ARTIFACT_STATUSES: SentinelSwarmArtifactStatus[] = ["submitted", "approved", "rework_required", "insufficient_evidence", "superseded"];
const VERDICTS: SentinelSwarmReviewVerdict[] = ["approved", "rework_required", "insufficient_evidence"];

test("every status has a Chinese label, and a rework stays a rework wherever it appears", () => {
	expect(ASSIGNMENT_STATUSES.map(assignmentStatusLabel)).toEqual([
		"已分配",
		"进行中",
		"已提交",
		"复核中",
		"已通过",
		"需返工",
		"证据不足",
		"已取消",
	]);
	expect(ARTIFACT_STATUSES.map(artifactStatusLabel)).toEqual(["已提交", "已通过", "需返工", "证据不足", "已被新版本取代"]);
	expect(VERDICTS.map(reviewVerdictLabel)).toEqual(["复核通过", "需返工", "证据不足"]);
});

test("every status is translated, so the English console never shows an identifier", () => {
	storeLanguage("en");
	const labels = [
		...ASSIGNMENT_STATUSES.map(assignmentStatusLabel),
		...ARTIFACT_STATUSES.map(artifactStatusLabel),
		...VERDICTS.map(reviewVerdictLabel),
	];
	for (const label of labels) {
		expect(label).toMatch(/[A-Za-z]/);
		expect(label).not.toMatch(/_/);
	}
	expect(assignmentStatusLabel("rework_required")).toBe("Rework required");
	expect(artifactStatusLabel("superseded")).toBe("Superseded by a newer version");
	expect(reviewVerdictLabel("approved")).toBe("Approved on review");
});

test("the tone of a status is the same everywhere it is shown", () => {
	expect(ASSIGNMENT_STATUSES.map(assignmentTone)).toEqual(["default", "processing", "warning", "processing", "success", "error", "error", "default"]);
	expect(ARTIFACT_STATUSES.map(artifactTone)).toEqual(["warning", "success", "error", "error", "default"]);
	expect(VERDICTS.map(verdictTone)).toEqual(["success", "error", "warning"]);
});

test("object, assignment and conclusion kinds have labels and colors in both languages", () => {
	expect(assignmentKindLabel("test")).toBe("测试");
	expect(assignmentKindLabel("audit")).toBe("审计");
	expect(assignmentKindLabel("custom")).toBe("custom");
	expect(objectKindLabel("host")).toBe("主机");
	expect(objectKindLabel("repository")).toBe("代码仓库");
	expect(objectKindLabel("custom")).toBe("custom");
	expect(artifactKindMeta("general")).toEqual({ label: "未分类", color: "default" });
	expect(artifactKindMeta("finding")).toEqual({ label: "发现", color: "orange" });
	expect(artifactKindMeta("profile")).toEqual({ label: "画像", color: "purple" });
	expect(artifactKindMeta("record")).toEqual({ label: "记录", color: "blue" });

	storeLanguage("en");
	expect(assignmentKindLabel("test")).toBe("Test");
	expect(assignmentKindLabel("audit")).toBe("Audit");
	expect(objectKindLabel("host")).toBe("Host");
	expect(objectKindLabel("repository")).toBe("Repository");
	expect(artifactKindMeta("finding").label).toBe("发现");
});

test("a member's state is two tags: working, waiting or removed, and why it waits", () => {
	expect(memberStateMeta({ ...RECON, status: "working", stateReason: "model_error" })).toEqual({
		status: { label: "工作中", color: "processing" },
		reason: undefined,
	});
	expect(memberStateMeta({ ...RECON, status: "waiting", stateReason: "quota_error" })).toEqual({
		status: { label: "等待", color: "default" },
		reason: { label: "额度/限流", color: "error" },
	});
	expect(memberStateMeta({ ...RECON, status: "removed", stateReason: "removed" })).toEqual({
		status: { label: "已移除", color: "default" },
		reason: undefined,
	});
});

test("a post's headline says what it did, without the identifiers of its body", () => {
	const entities = { assignments: [ASSIGNMENT], artifacts: [ARTIFACT_V1, ARTIFACT_V2], reviews: [REVIEW_V1, REVIEW_V2] };
	expect(BOARD.map((item) => postHeadline(item, entities))).toEqual([
		"成员入队：@recon",
		"发布分工「登录面排查」",
		"@coordinator 登录接口已定位",
		"提交成果 v1：「登录面排查」",
		"复核 需返工：「登录面排查」",
		"提交成果 v2：「登录面排查」",
		"复核 复核通过：「登录面排查」",
		"操作员要求：补充越权检查",
		"成员 @recon 本轮超出单轮时间上限，已回到等待。",
	]);
	// A post about something the engine no longer lists, or a message quoting identifiers.
	expect(postHeadline(post(4, { kind: "artifact", artifactId: "art-gone", body: "【候选成果 v1】" }), entities)).toBe("提交成果");
	expect(postHeadline(post(5, { body: "【阶段汇总】assign-59dc1234 已完成，请复核。" }), entities)).toBe("… 已完成，请复核。");
});

test("a post is signed with a member's handle, and with the role when no member wrote it", () => {
	expect(postAuthor(BOARD[2])).toBe("@recon");
	expect(postAuthor(BOARD[7])).toBe("操作员");
	expect(postAuthor(BOARD[8])).toBe("系统");
	storeLanguage("en");
	expect(postAuthor(BOARD[7])).toBe("Operator");
	expect(postAuthor(BOARD[8])).toBe("System");
	storeLanguage("zh");
});

test("every new label is translated, so the English console never shows Chinese", () => {
	storeLanguage("en");
	expect(assignmentTone("rework_required")).toBe("error");
	expect(memberStateMeta({ ...RECON, status: "waiting", stateReason: "quota_error" }).reason?.label).toBe("Quota/rate limited");
	const entities = { assignments: [ASSIGNMENT], artifacts: [ARTIFACT_V1, ARTIFACT_V2], reviews: [REVIEW_V1, REVIEW_V2] };
	// What the post did is the console's wording; a message's own words are its author's and stay as written.
	for (const item of BOARD.filter((post) => post.kind !== "message" && post.kind !== "steering" && post.kind !== "system"))
		expect(postHeadline(item, entities)).toMatch(/^[A-Za-z]/);
	expect(postHeadline(BOARD[2], entities)).toMatch(/^@coordinator /);
});
