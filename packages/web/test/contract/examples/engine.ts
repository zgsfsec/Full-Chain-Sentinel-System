import type { SentinelClientMessage, SentinelServerMessage } from "../../../src/protocol.ts";
import type { ClientExample, ServerExample } from "./types.ts";

const sampleEvent = {
	seq: 2,
	kind: "status" as const,
	at: 1763973000000,
	text: "示例文本",
	toolName: "示例文本",
	args: null,
	output: "text",
	isError: false,
	status: "done" as const,
	note: "示例文本",
	durationMs: 1250,
	from: "operator" as const,
	truncated: false,
};

const samplePost = {
	id: "post-1",
	engineId: "id-1",
	seq: 1,
	authorMemberId: "member-1",
	authorName: "coordinator",
	authorRole: "coordinator" as const,
	kind: "assignment" as const,
	mentions: [
		{
			raw: "@web1",
			kind: "member" as const,
			target: "web1",
			memberIds: ["member-2"],
		},
	],
	body: "@web1 负责登录面排查",
	evidenceRefs: [
		{
			kind: "file" as const,
			ref: "/work/evidence/login.txt",
			label: "请求样本",
		},
	],
	assignmentId: "assign-1",
	artifactId: null,
	reviewId: null,
	createdAt: 1763973000000,
};

const sampleMember = {
	id: "member-2",
	engineId: "id-1",
	role: "executor" as const,
	name: "web1",
	handle: "web1",
	groupName: "web",
	presetId: "preset-1",
	presetName: "示例文本",
	modelEntryId: null,
	modelLabel: null,
	workspace: "/work/web1",
	sessionId: "session-1",
	status: "waiting" as const,
	stateReason: "idle" as const,
	stateDetail: null,
	lastPostSeq: 1,
	usage: {
		input: 2,
		output: 2,
		total: 2,
		cost: 0.0125,
	},
	vulns: 1,
	createdAt: 1763973000000,
	updatedAt: 1763973000000,
	removedAt: null,
};

const sampleObject = {
	id: "obj-1",
	engineId: "id-1",
	kind: "host",
	label: "example.com",
	ref: "https://example.com",
	note: null,
	assetId: null,
	source: "target" as const,
	createdAt: 1763973000000,
	updatedAt: 1763973000000,
};

const sampleAssignment = {
	id: "assign-1",
	engineId: "id-1",
	seq: 1,
	title: "登录面排查",
	objective: "验证认证边界",
	target: "https://example.com",
	objectId: "obj-1",
	kind: "test",
	sourceArtifactId: null,
	sourceReviewId: null,
	ownerMemberId: "member-2",
	ownerName: "web1",
	verifierMemberId: "member-3",
	verifierName: "verifier1",
	scopeRules: "只测目标域名",
	criteria: ["提供复现请求与响应"],
	requiresReview: true,
	status: "approved" as const,
	latestArtifactId: "art-1",
	latestReviewId: "rev-1",
	createdAt: 1763973000000,
	updatedAt: 1763973000000,
};

const sampleArtifact = {
	id: "art-1",
	engineId: "id-1",
	assignmentId: "assign-1",
	kind: "finding" as const,
	version: 1,
	authorMemberId: "member-2",
	authorName: "web1",
	summary: "确认登录接口存在越权",
	conclusion: "已复现并记录证据",
	evidenceRefs: [
		{
			kind: "file" as const,
			ref: "/work/evidence/login.txt",
			label: "请求样本",
		},
	],
	status: "approved" as const,
	createdAt: 1763973000000,
};

const sampleReview = {
	id: "rev-1",
	engineId: "id-1",
	assignmentId: "assign-1",
	artifactId: "art-1",
	artifactVersion: 1,
	verifierMemberId: "member-3",
	verifierName: "verifier1",
	verdict: "approved" as const,
	summary: "独立复测一致",
	issues: [],
	checkedEvidence: [
		{
			kind: "file" as const,
			ref: "/work/evidence/login.txt",
			label: "请求样本",
		},
	],
	createdAt: 1763973000000,
};

const sampleEngine = {
	reportTemplate: {
		name: "示例文本",
		id: "id-1",
		markdown: "text",
		revision: "text",
	},
	id: "id-1",
	architecture: "swarm" as const,
	submissionSource: "text",
	projectId: "project-1",
	projectName: "示例文本",
	name: "示例文本",
	status: "completed" as const,
	pauseNote: "示例文本",
	targets: [
		{
			target: "text",
		},
	],
	doctrines: ["text"],
	presetIds: ["preset-1"],
	presetOptional: true,
	limits: {
		concurrency: 2,
		roundLimit: 3,
		tokenLimit: 3,
		timeLimitMin: 3,
		maxRetries: 100,
	},
	gateMode: "ai" as const,
	capabilities: {
		droid: false,
		ios: false,
		credentials: true,
	},
	createdAt: 1763973000000,
	startedAt: 1763973000000,
	endedAt: 1763973000000,
	schedule: {
		timezone: "text",
		startAt: 1763973000000,
		pauseAt: 1763973000000,
		resumeAt: 1763973000000,
		deadlineAt: 1763973000000,
		repeatDaily: true,
		phase: "finished" as const,
		applied: ["start" as const],
		finishedReason: "completed" as const,
		finishedAt: 1763973000000,
	},
	report: "text",
	reportVersions: [{ version: 1, createdAt: 1763973000000 }],
	reproduction: {
		outcome: "confirmed" as const,
		summary: "示例文本",
		pocPath: "/work/evidence/notes.md",
		vulnerableEvidence: "text",
		fixedEvidence: "text",
	},
	objects: [sampleObject],
	members: [sampleMember],
	assignments: [sampleAssignment],
	artifacts: [sampleArtifact],
	reviews: [sampleReview],
	postCount: 1,
	tasks: [
		{
			id: "id-1",
			engineId: "engine-1",
			title: "示例文本",
			objective: "示例文本",
			target: "text",
			workspace: "text",
			status: "done" as const,
			attempt: 2,
			criteria: ["text"],
			roundLimit: 3,
			pendingContinue: {
				instruction: "text",
				criteria: ["text"],
				roundLimit: 3,
				requestedAt: 1763973000000,
			},
			presetId: "preset-1",
			presetName: "示例文本",
			sessionId: "session-1",
			startedAt: 1763973000000,
			endedAt: 1763973000000,
			summary: "示例文本",
			error: "示例错误信息",
			usage: {
				input: 2,
				output: 2,
				total: 2,
				cost: 0.0125,
			},
			vulns: 2,
			autoResume: true,
		},
	],
};

/** One valid example of each browser-to-server message described in engine.md. */
export const client = {
	list_engines: {
		type: "list_engines",
	},
	engine_create: {
		type: "engine_create",
		input: {
			name: "示例文本",
			reportTemplateId: "id-1",
			targets: "text",
			doctrines: ["text"],
			presetIds: ["preset-1"],
			presetOptional: false,
			limits: {
				concurrency: 2,
				roundLimit: 3,
				tokenLimit: 3,
				timeLimitMin: 3,
				maxRetries: 100,
			},
			gateMode: "ai",
			capabilities: {
				droid: false,
				ios: false,
				credentials: true,
			},
			schedule: {
				timezone: "text",
				startAt: 1763973000000,
				pauseAt: 1763973000000,
				resumeAt: 1763973000000,
				deadlineAt: 1763973000000,
				repeatDaily: false,
			},
		},
	},
	engine_set_gate_mode: {
		type: "engine_set_gate_mode",
		id: "id-1",
		gateMode: "ai",
	},
	engine_set_presets: {
		type: "engine_set_presets",
		id: "id-1",
		presetIds: ["preset-1"],
	},
	engine_set_preset_optional: {
		type: "engine_set_preset_optional",
		id: "id-1",
		optional: true,
	},
	engine_set_report_template: {
		type: "engine_set_report_template",
		id: "id-1",
		templateId: "id-1",
	},
	engine_pause: {
		type: "engine_pause",
		id: "id-1",
	},
	engine_resume: {
		type: "engine_resume",
		id: "id-1",
	},
	engine_abort: {
		type: "engine_abort",
		id: "id-1",
	},
	engine_set_schedule: {
		type: "engine_set_schedule",
		id: "id-1",
		schedule: {
			timezone: "text",
			startAt: 1763973000000,
			pauseAt: 1763973000000,
			resumeAt: 1763973000000,
			deadlineAt: 1763973000000,
			repeatDaily: false,
		},
	},
	engine_cancel_schedule: {
		type: "engine_cancel_schedule",
		id: "id-1",
	},
	engine_delete: {
		type: "engine_delete",
		id: "id-1",
	},
	engine_add_targets: {
		type: "engine_add_targets",
		id: "id-1",
		targets: "text",
	},
	engine_steer_coordinator: {
		type: "engine_steer_coordinator",
		id: "id-1",
		text: "示例文本",
	},
	engine_board: {
		type: "engine_board",
		id: "id-1",
	},
	engine_member_events: {
		type: "engine_member_events",
		memberId: "member-2",
	},
	engine_open_member_session: {
		type: "engine_open_member_session",
		memberId: "member-2",
	},
	engine_task_events: {
		type: "engine_task_events",
		taskId: "task-1",
	},
	engine_commander_events: {
		type: "engine_commander_events",
		id: "id-1",
	},
	engine_open_task_session: {
		type: "engine_open_task_session",
		taskId: "task-1",
	},
	engine_report_snapshot: {
		type: "engine_report_snapshot",
		id: "id-1",
		version: 1,
	},
} satisfies Partial<{ [K in SentinelClientMessage["type"]]: ClientExample<K> }>;

/** One valid example of each server-to-browser message described in engine.md. */
export const server = {
	engine_update: {
		type: "engine_update",
		engine: sampleEngine,
	},
	engine_commander_event: {
		type: "engine_commander_event",
		engineId: "engine-1",
		event: sampleEvent,
	},
	engine_post: {
		type: "engine_post",
		engineId: "id-1",
		post: samplePost,
	},
	engine_board: {
		type: "engine_board",
		board: {
			engineId: "id-1",
			posts: [samplePost],
			deliveries: [
				{
					id: "del-1",
					engineId: "id-1",
					postId: "post-1",
					postSeq: 1,
					recipientMemberId: "member-2",
					status: "acked",
					createdAt: 1763973000000,
					deliveredAt: 1763973001000,
					ackedAt: 1763973002000,
				},
			],
			locks: [
				{
					engineId: "id-1",
					resourceKey: "account:admin",
					ownerMemberId: "member-2",
					ownerName: "web1",
					assignmentId: "assign-1",
					acquiredAt: 1763973000000,
				},
			],
		},
	},
	engine_member_event: {
		type: "engine_member_event",
		memberId: "member-2",
		event: sampleEvent,
	},
	engine_member_events: {
		type: "engine_member_events",
		memberId: "member-2",
		events: [sampleEvent],
	},
	engines: {
		type: "engines",
		engines: [sampleEngine],
	},
	engine_task_events: {
		type: "engine_task_events",
		taskId: "task-1",
		events: [sampleEvent],
	},
	engine_commander_events: {
		type: "engine_commander_events",
		id: "id-1",
		events: [sampleEvent],
	},
	engine_report: {
		type: "engine_report",
		id: "id-1",
		markdown: "text",
		filename: "示例文本",
	},
} satisfies Partial<{ [K in SentinelServerMessage["type"]]: ServerExample<K> }>;
