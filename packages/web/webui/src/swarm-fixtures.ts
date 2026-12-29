/**
 * Swarm records for the view tests: a coordinator, an executor and a verifier,
 * and the board of one assignment that went through a rework and an approval.
 */

import type {
	SentinelAssetSummary,
	SentinelSwarmArtifact,
	SentinelSwarmAssignment,
	SentinelSwarmAssetOutput,
	SentinelSwarmLocalBoard,
	SentinelSwarmMember,
	SentinelSwarmMention,
	SentinelSwarmObject,
	SentinelSwarmPost,
	SentinelSwarmReview,
	SentinelVulnSummary,
} from "./types.ts";

export function member(over: Partial<SentinelSwarmMember>): SentinelSwarmMember {
	return {
		id: "m-member",
		engineId: "e1",
		role: "executor",
		name: "member",
		handle: "member",
		groupName: null,
		presetId: null,
		presetName: null,
		workspace: null,
		sessionId: null,
		status: "waiting",
		stateReason: "idle",
		stateDetail: null,
		lastPostSeq: null,
		usage: null,
		vulns: 0,
		createdAt: 1,
		updatedAt: 1,
		removedAt: null,
		...over,
	};
}

export const COORDINATOR = member({ id: "m-coordinator", role: "coordinator", name: "coordinator", handle: "coordinator" });
export const RECON = member({
	id: "m-recon",
	name: "recon",
	handle: "recon",
	presetId: "web-recon",
	presetName: "Web 侦察",
	sessionId: "session-recon",
	lastPostSeq: 6,
	usage: { input: 900, output: 100, total: 1000, cost: null },
	vulns: 2,
});
export const AUDIT = member({ id: "m-audit", role: "verifier", name: "audit", handle: "audit", lastPostSeq: 7 });
export const TEAM = [COORDINATOR, RECON, AUDIT];

export function mention(raw: string, ...memberIds: string[]): SentinelSwarmMention {
	return { raw, kind: "member", target: raw.slice(1), memberIds };
}

export function post(seq: number, over: Partial<SentinelSwarmPost> = {}): SentinelSwarmPost {
	return {
		id: `post-${seq}`,
		engineId: "e1",
		seq,
		authorMemberId: COORDINATOR.id,
		authorName: COORDINATOR.name,
		authorRole: "coordinator",
		kind: "message",
		mentions: [],
		body: `第 ${seq} 条消息`,
		evidenceRefs: [],
		assignmentId: null,
		artifactId: null,
		reviewId: null,
		createdAt: Date.UTC(2026, 11, 14, 1, 0, seq),
		...over,
	};
}

const EVIDENCE = [{ kind: "file" as const, ref: "/work/evidence/login.txt", label: "请求样本" }];

export const OBJECT: SentinelSwarmObject = {
	id: "obj-1",
	engineId: "e1",
	kind: "host",
	label: "10.0.0.5",
	ref: "10.0.0.5",
	note: null,
	assetId: null,
	source: "target",
	createdAt: 1,
	updatedAt: 1,
};

export const OBJECTS: SentinelSwarmObject[] = [OBJECT];

export const ASSIGNMENT: SentinelSwarmAssignment = {
	id: "assign-1",
	engineId: "e1",
	seq: 1,
	title: "登录面排查",
	objective: "验证登录接口的认证边界并留存证据",
	target: "10.0.0.5",
	objectId: OBJECT.id,
	kind: "test",
	sourceArtifactId: null,
	sourceReviewId: null,
	ownerMemberId: RECON.id,
	ownerName: RECON.name,
	verifierMemberId: AUDIT.id,
	verifierName: AUDIT.name,
	scopeRules: "不修改任何数据",
	criteria: ["提供复现请求与响应"],
	requiresReview: true,
	parallelIntents: false,
	status: "approved",
	latestArtifactId: "art-2",
	latestReviewId: "rev-2",
	createdAt: 2,
	updatedAt: 7,
};

export const LOCAL_BOARD: SentinelSwarmLocalBoard = {
	engineId: "e1",
	memberId: RECON.id,
	assignmentId: ASSIGNMENT.id,
	goal: "确认登录接口的认证边界",
	origin: "assignment:assign-1，负责人:@recon",
	facts: [
		{ key: "login-path", content: "登录接口是 POST /api/login", createdAt: 3, updatedAt: 3 },
		{ key: "token", content: "令牌不过期", createdAt: 4, updatedAt: 4 },
	],
	intents: [{ key: "logout", content: "验证登出后令牌是否仍可用", createdAt: 3, updatedAt: 3 }],
	deadEnds: [{ key: "captcha", content: "验证码无法绕过", createdAt: 5, updatedAt: 5 }],
	hints: [{ key: "cookie", content: "响应头带了旧会话 cookie", createdAt: 5, updatedAt: 5 }],
	revision: 3,
	createdAt: 2,
	updatedAt: 8,
};

export const ARTIFACT_V1: SentinelSwarmArtifact = {
	id: "art-1",
	engineId: "e1",
	assignmentId: ASSIGNMENT.id,
	kind: "finding",
	version: 1,
	authorMemberId: RECON.id,
	authorName: RECON.name,
	summary: "v1 摘要",
	conclusion: "会话令牌不过期",
	evidenceRefs: EVIDENCE,
	status: "superseded",
	createdAt: 4,
};

export const ARTIFACT_V2: SentinelSwarmArtifact = {
	...ARTIFACT_V1,
	id: "art-2",
	version: 2,
	summary: "v2 摘要",
	conclusion: "会话令牌在登出后仍然有效，附服务端响应",
	status: "approved",
	createdAt: 6,
};

export const REVIEW_V1: SentinelSwarmReview = {
	id: "rev-1",
	engineId: "e1",
	assignmentId: ASSIGNMENT.id,
	artifactId: ARTIFACT_V1.id,
	artifactVersion: 1,
	verifierMemberId: AUDIT.id,
	verifierName: AUDIT.name,
	verdict: "rework_required",
	summary: "缺少服务端响应",
	issues: ["补上登录失败的响应"],
	checkedEvidence: EVIDENCE,
	createdAt: 5,
};

export const REVIEW_V2: SentinelSwarmReview = {
	...REVIEW_V1,
	id: "rev-2",
	artifactId: ARTIFACT_V2.id,
	artifactVersion: 2,
	verdict: "approved",
	summary: "两份响应与结论一致",
	issues: [],
	createdAt: 7,
};

const byRecon = { authorMemberId: RECON.id, authorName: RECON.name, authorRole: "executor" as const };
const byAudit = { authorMemberId: AUDIT.id, authorName: AUDIT.name, authorRole: "verifier" as const };
const notOperator = { authorMemberId: null };

/** Nine posts: a brief, an assignment, a message, two artifacts, two reviews, an operator request, a system notice. */
export const VULN: SentinelVulnSummary = {
	id: "vuln-1",
	label: "E1-PROJECT-0001",
	number: 1,
	projectId: "project-1",
	projectName: "示例项目",
	engineId: "e1",
	taskId: RECON.id,
	assetId: "asset-1",
	assetLabel: "E1-PROJECT-A0001",
	source: "工程成员「@recon」",
	title: "登录接口路径穿越",
	severity: "high",
	cvss: 7.5,
	cvssVector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:N/A:N",
	status: "confirmed",
	target: "https://example.com/login",
	category: "路径穿越",
	description: "登录接口可以读取任意文件",
	createdAt: "2026-12-14T01:00:06.000Z",
	updatedAt: "2026-12-14T01:00:06.000Z",
	review: { state: "done", at: 1765674000000 },
	severityMismatch: false,
};

export const ASSET: SentinelAssetSummary = {
	id: "asset-1",
	label: "E1-PROJECT-A0001",
	number: 1,
	projectId: "project-1",
	projectName: "示例项目",
	kind: "url",
	name: "https://example.com/login",
	host: "example.com",
	url: "https://example.com/login",
	title: "登录页",
	tags: ["login"],
	status: "tested",
	source: "工程成员「@recon」",
	engineId: "e1",
	taskId: RECON.id,
	testCount: 2,
	lastOutcome: "vulnerable",
	lastTestedAt: "2026-12-14T01:00:07.000Z",
	firstSeenAt: "2026-12-14T01:00:05.000Z",
	lastSeenAt: "2026-12-14T01:00:07.000Z",
	createdAt: "2026-12-14T01:00:05.000Z",
	updatedAt: "2026-12-14T01:00:07.000Z",
};

export const VULNS: SentinelVulnSummary[] = [VULN];

export const ASSETS: SentinelSwarmAssetOutput[] = [{ asset: ASSET, memberIds: [RECON.id] }];

export const BOARD: SentinelSwarmPost[] = [
	post(1, { kind: "brief", mentions: [mention("@recon", RECON.id)], body: "【成员入队 · 执行者】@recon" }),
	post(2, {
		kind: "assignment",
		mentions: [mention("@recon", RECON.id)],
		body: "【公开分工 assign-1】「登录面排查」",
		assignmentId: ASSIGNMENT.id,
	}),
	post(3, { ...byRecon, mentions: [mention("@coordinator", COORDINATOR.id)], body: "@coordinator 登录接口已定位" }),
	post(4, {
		...byRecon,
		kind: "artifact",
		mentions: [mention("@audit", AUDIT.id)],
		body: "【候选成果 v1】分工 assign-1",
		evidenceRefs: ARTIFACT_V1.evidenceRefs,
		assignmentId: ASSIGNMENT.id,
		artifactId: ARTIFACT_V1.id,
	}),
	post(5, {
		...byAudit,
		kind: "review",
		mentions: [mention("@recon", RECON.id), mention("@coordinator", COORDINATOR.id)],
		body: "【独立复核 · 需返工】@recon 请在原会话修正并提交新版本成果。",
		assignmentId: ASSIGNMENT.id,
		artifactId: ARTIFACT_V1.id,
		reviewId: REVIEW_V1.id,
	}),
	post(6, {
		...byRecon,
		kind: "artifact",
		mentions: [mention("@audit", AUDIT.id)],
		body: "【候选成果 v2】分工 assign-1",
		assignmentId: ASSIGNMENT.id,
		artifactId: ARTIFACT_V2.id,
	}),
	post(7, {
		...byAudit,
		kind: "review",
		mentions: [mention("@coordinator", COORDINATOR.id)],
		body: "【独立复核 · 通过】@coordinator 请汇总推进或收尾。",
		assignmentId: ASSIGNMENT.id,
		artifactId: ARTIFACT_V2.id,
		reviewId: REVIEW_V2.id,
	}),
	post(8, {
		...notOperator,
		authorName: "operator",
		authorRole: "operator",
		kind: "steering",
		body: "操作员要求：补充越权检查",
	}),
	post(9, {
		...notOperator,
		authorName: "system",
		authorRole: "system",
		kind: "system",
		mentions: [mention("@coordinator", COORDINATOR.id)],
		body: "成员 @recon 本轮超出单轮时间上限，已回到等待。",
	}),
];
