/**
 * Role-scoped Swarm tools:
 * - Coordinator: team management, public assignments, blackboard messaging,
 *   bounded submission input reads, pause/finish. Deliberately no bash, file
 *   read/write/edit, or artifact/review submission. A member's model is chosen
 *   when the member is added; no tool changes it afterwards.
 * - Executor: blackboard collaboration, versioned candidate artifact submission,
 *   exclusive resource locking. Cannot add/remove members or spawn sub-agents.
 * - Verifier: blackboard collaboration, independent version-bound review submission.
 *   Cannot review its own artifacts, add/remove members, or spawn sub-agents.
 */

import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { CodeReproductionResult } from "./code-reproduction.ts";
import type {
	SentinelSwarmArtifact,
	SentinelSwarmArtifactKind,
	SentinelSwarmAssignment,
	SentinelSwarmEvidenceRef,
	SentinelSwarmMember,
	SentinelSwarmObject,
	SentinelSwarmPost,
	SentinelSwarmPostKind,
	SentinelSwarmResourceLock,
	SentinelSwarmReview,
	SentinelSwarmReviewVerdict,
} from "./protocol.ts";
import {
	artifactKindLabel,
	assignmentKindLabel,
	formatPostLine,
	formatSwarmAssignments,
	formatSwarmObjects,
	formatSwarmRoster,
	objectKindLabel,
} from "./swarm-board.ts";

type MaybePromise<T> = T | Promise<T>;

const EvidenceRefSchema = Type.Object({
	kind: Type.Union([
		Type.Literal("file"),
		Type.Literal("vuln"),
		Type.Literal("asset"),
		Type.Literal("command"),
		Type.Literal("url"),
		Type.Literal("session"),
		Type.Literal("other"),
	]),
	ref: Type.String({
		minLength: 1,
		maxLength: 1000,
		description: "Evidence path, vuln label, asset id, command or URL.",
	}),
	label: Type.Optional(Type.String({ maxLength: 160, description: "Short human-readable label." })),
});

export interface SwarmBoardReadResult {
	members: SentinelSwarmMember[];
	objects: SentinelSwarmObject[];
	assignments: SentinelSwarmAssignment[];
	artifacts: SentinelSwarmArtifact[];
	reviews: SentinelSwarmReview[];
	locks: SentinelSwarmResourceLock[];
	posts: SentinelSwarmPost[];
}

export interface SwarmCommonPort {
	post(input: {
		body: string;
		mentions?: string[];
		evidenceRefs?: SentinelSwarmEvidenceRef[];
		kind?: SentinelSwarmPostKind;
	}): MaybePromise<{ post?: SentinelSwarmPost; error?: string }>;
	readBoard(input: {
		afterSeq?: number;
		limit?: number;
		author?: string;
		kind?: SentinelSwarmPostKind;
		assignmentId?: string;
		artifactId?: string;
	}): SwarmBoardReadResult;
}

export interface SwarmCoordinatorPort extends SwarmCommonPort {
	presetOptional: boolean;
	addMember(input: {
		name: string;
		role: "executor" | "verifier";
		groupName?: string | null;
		presetId?: string | null;
		modelEntryId?: string | null;
		workspace?: string | null;
		brief: string;
	}): MaybePromise<{ member?: SentinelSwarmMember; post?: SentinelSwarmPost; error?: string }>;
	removeMember(memberNameOrId: string, reason: string): MaybePromise<{ ok: boolean; error?: string }>;
	assign(input: {
		title: string;
		objective: string;
		target: string | null;
		objectId?: string | null;
		kind?: string;
		owner: string;
		verifier?: string | null;
		scopeRules: string;
		criteria: string[];
		requiresReview: boolean;
		exclusiveResources?: string[];
		sourceArtifactId?: string | null;
		sourceReviewId?: string | null;
	}): MaybePromise<{ assignment?: SentinelSwarmAssignment; post?: SentinelSwarmPost; error?: string }>;
	createObject(input: {
		kind?: string;
		label: string;
		ref?: string | null;
		note?: string | null;
		assetId?: string | null;
	}): MaybePromise<{ object?: SentinelSwarmObject; created?: boolean; error?: string }>;
	updateObject(input: {
		objectId: string;
		kind?: string;
		label?: string;
		ref?: string | null;
		note?: string | null;
		assetId?: string | null;
	}): MaybePromise<{ object?: SentinelSwarmObject; error?: string }>;
	updateAssignment(input: {
		assignmentId: string;
		owner?: string;
		verifier?: string | null;
		scopeRules?: string;
		criteria?: string[];
		requiresReview?: boolean;
		cancelReason?: string;
	}): MaybePromise<{ assignment?: SentinelSwarmAssignment; error?: string }>;
	readSubmissionInput(input: { section?: string; offset?: number; limit?: number; ruleId?: string }): string;
	pause(reason: string): MaybePromise<{ ok: boolean; error?: string }>;
	finish(
		report: string,
		reproduction?: CodeReproductionResult,
		fields?: Record<string, string>,
	): MaybePromise<{ ok: boolean; error?: string }>;
}

export interface SwarmDerivePort extends SwarmCommonPort {
	deriveAssignment(input: {
		sourceArtifactId?: string | null;
		sourceReviewId?: string | null;
		title: string;
		objective: string;
	}): MaybePromise<{
		assignment?: SentinelSwarmAssignment;
		owner?: SentinelSwarmMember;
		post?: SentinelSwarmPost;
		error?: string;
	}>;
}

export interface SwarmExecutorPort extends SwarmDerivePort {
	submitArtifact(input: {
		assignmentId: string;
		summary: string;
		conclusion: string;
		evidenceRefs: SentinelSwarmEvidenceRef[];
		kind?: SentinelSwarmArtifactKind;
	}): MaybePromise<{ artifact?: SentinelSwarmArtifact; post?: SentinelSwarmPost; error?: string }>;
	acquireLock(resourceKey: string, assignmentId?: string | null): MaybePromise<{ ok: boolean; error?: string }>;
	releaseLock(resourceKey: string): MaybePromise<{ ok: boolean; error?: string }>;
}

export interface SwarmVerifierPort extends SwarmDerivePort {
	submitReview(input: {
		artifactId: string;
		verdict: SentinelSwarmReviewVerdict;
		summary: string;
		issues: string[];
		checkedEvidence: SentinelSwarmEvidenceRef[];
	}): MaybePromise<{ review?: SentinelSwarmReview; post?: SentinelSwarmPost; error?: string }>;
}

function formatBoardRead(
	result: SwarmBoardReadResult,
	options: { assignmentId?: string; artifactId?: string; author?: string; kind?: string },
): string {
	const sections: string[] = [];
	if (options.artifactId) {
		const artifact = result.artifacts.find((item) => item.id === options.artifactId);
		if (!artifact) return `成果 ${options.artifactId} 不存在。`;
		const reviews = result.reviews.filter((item) => item.artifactId === artifact.id);
		sections.push(
			`【成果 ${artifact.id}】分工：${artifact.assignmentId}，版本：v${artifact.version}，类型：${artifactKindLabel(artifact.kind)}，作者：@${artifact.authorName}，状态：${artifact.status}`,
			`摘要：${artifact.summary}`,
			`候选结论：\n${artifact.conclusion}`,
			artifact.evidenceRefs.length > 0
				? `证据引用：\n${artifact.evidenceRefs.map((ref) => `- [${ref.kind}] ${ref.label ? `${ref.label}: ` : ""}${ref.ref}`).join("\n")}`
				: "证据引用：无",
			reviews.length > 0
				? `复核记录：\n${reviews
						.map(
							(rev) =>
								`- ${rev.id} (@${rev.verifierName}, v${rev.artifactVersion})：${rev.verdict} — ${rev.summary}` +
								(rev.issues.length > 0 ? `\n  问题：${rev.issues.join("；")}` : ""),
						)
						.join("\n")}`
				: "复核记录：尚无",
		);
		return sections.join("\n\n");
	}

	if (options.assignmentId) {
		const assignment = result.assignments.find((item) => item.id === options.assignmentId);
		if (!assignment) return `分工 ${options.assignmentId} 不存在。`;
		const artifacts = result.artifacts.filter((item) => item.assignmentId === assignment.id);
		const reviews = result.reviews.filter((item) => item.assignmentId === assignment.id);
		const object = assignment.objectId ? result.objects.find((item) => item.id === assignment.objectId) : undefined;
		const source = assignment.sourceArtifactId
			? `派生自成果 ${assignment.sourceArtifactId}`
			: assignment.sourceReviewId
				? `派生自复核 ${assignment.sourceReviewId}`
				: "";
		sections.push(
			`【分工 ${assignment.id}】「${assignment.title}」状态：${assignment.status}`,
			`负责人：@${assignment.ownerName}${assignment.verifierName ? `，验证者：@${assignment.verifierName}` : ""}，目标：${assignment.target ?? "全局"}，事项类型：${assignmentKindLabel(assignment.kind)}，需独立复核：${assignment.requiresReview ? "是" : "否"}`,
			object ? `对象：${object.label}（${objectKindLabel(object.kind)}）` : "",
			source,
			`任务说明：\n${assignment.objective}`,
			assignment.scopeRules ? `范围与约束：\n${assignment.scopeRules}` : "",
			assignment.criteria.length > 0 ? `验收标准：\n${assignment.criteria.map((c) => `- ${c}`).join("\n")}` : "",
			artifacts.length > 0
				? `成果版本：\n${artifacts.map((art) => `- ${art.id} v${art.version} (${artifactKindLabel(art.kind)}, ${art.status}, @${art.authorName})：${art.summary}`).join("\n")}`
				: "成果版本：尚无",
			reviews.length > 0
				? `复核记录：\n${reviews.map((rev) => `- ${rev.id} v${rev.artifactVersion} (${rev.verdict}, @${rev.verifierName})：${rev.summary}`).join("\n")}`
				: "复核记录：尚无",
		);
		return sections.filter(Boolean).join("\n\n");
	}

	let posts = result.posts;
	if (options.author) {
		const target = options.author.trim().replace(/^@+/, "").toLowerCase();
		posts = posts.filter((post) => post.authorName.toLowerCase() === target);
	}
	if (options.kind) {
		posts = posts.filter((post) => post.kind === options.kind);
	}

	sections.push(`【团队成员】\n${formatSwarmRoster(result.members)}`);
	sections.push(`【对象清单】\n${formatSwarmObjects(result.objects)}`);
	sections.push(
		`【分工看板】\n${formatSwarmAssignments(result.assignments, result.artifacts, result.reviews, result.objects)}`,
	);
	if (result.locks.length > 0) {
		sections.push(
			`【独占资源锁】\n${result.locks.map((lock) => `- ${lock.resourceKey}：@${lock.ownerName}${lock.assignmentId ? `（${lock.assignmentId}）` : ""}`).join("\n")}`,
		);
	}
	sections.push(
		posts.length > 0
			? `【黑板消息（${posts.length} 条）】\n${posts.map(formatPostLine).join("\n\n")}`
			: "【黑板消息】暂无匹配记录。",
	);
	return sections.join("\n\n");
}

function createSharedBoardTools(port: SwarmCommonPort): ToolDefinition[] {
	const readBoard = defineTool({
		name: "swarm_read_board",
		label: "Read blackboard",
		description:
			"Read the shared Swarm blackboard, member roster, assignments, resource locks, and optionally inspect one assignment or artifact version in detail.",
		parameters: Type.Object({
			after_seq: Type.Optional(Type.Number({ minimum: 0, description: "Only return posts with seq > after_seq." })),
			limit: Type.Optional(
				Type.Number({ minimum: 1, maximum: 100, description: "Max posts to return (default 30)." }),
			),
			author: Type.Optional(Type.String({ description: "Filter posts by author name." })),
			kind: Type.Optional(
				Type.Union([
					Type.Literal("brief"),
					Type.Literal("message"),
					Type.Literal("assignment"),
					Type.Literal("artifact"),
					Type.Literal("review"),
					Type.Literal("steering"),
					Type.Literal("system"),
				]),
			),
			assignment_id: Type.Optional(
				Type.String({ description: "Inspect one assignment with its artifacts and reviews." }),
			),
			artifact_id: Type.Optional(
				Type.String({ description: "Inspect one specific artifact version and its reviews." }),
			),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			const data = port.readBoard({
				afterSeq: params.after_seq,
				limit: params.limit ?? 30,
				author: params.author,
				kind: params.kind,
				assignmentId: params.assignment_id,
				artifactId: params.artifact_id,
			});
			return {
				content: [
					{
						type: "text",
						text: formatBoardRead(data, {
							assignmentId: params.assignment_id,
							artifactId: params.artifact_id,
							author: params.author,
							kind: params.kind,
						}),
					},
				],
				details: undefined,
			};
		},
	});

	const post = defineTool({
		name: "swarm_post",
		label: "Post to blackboard",
		description:
			"Post a public message to the shared Swarm blackboard. Use @name, @group, or @all to notify specific waiting members; everyone on the team can read all posts. Do not paste huge raw tool logs—reference evidence files/ids instead.",
		parameters: Type.Object({
			body: Type.String({ minLength: 1, maxLength: 16000, description: "Public message content in Markdown." }),
			mentions: Type.Optional(
				Type.Array(Type.String(), {
					description:
						"Optional explicit member names, group names, or 'all' to notify in addition to @tokens in body.",
				}),
			),
			evidence_refs: Type.Optional(Type.Array(EvidenceRefSchema)),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			const res = await port.post({
				body: params.body.trim(),
				mentions: params.mentions,
				evidenceRefs: params.evidence_refs,
				kind: "message",
			});
			if (res.error || !res.post) {
				return {
					content: [{ type: "text", text: `黑板发帖失败：${res.error ?? "未知错误"}` }],
					details: undefined,
					isError: true,
				};
			}
			const notified = res.post.mentions.map((item) => item.raw).join(" ") || "无（仅公开记录）";
			return {
				content: [{ type: "text", text: `已发布黑板消息 #${res.post.seq}（通知：${notified}）。` }],
				details: undefined,
			};
		},
	});

	return [readBoard, post];
}

export function createSwarmCoordinatorTools(port: SwarmCoordinatorPort): ToolDefinition[] {
	const shared = createSharedBoardTools(port);

	const addMember = defineTool({
		name: "swarm_add_member",
		label: "Add swarm member",
		description:
			"Add a named executor or verifier to the Swarm team with a clean independent context and post their public brief to the blackboard. Adding a member wakes them immediately.",
		promptGuidelines: [
			"Split non-colliding work across named executors (e.g. recon, web-auth, source-audit) and add at least one independent verifier when deliverables need verification.",
			port.presetOptional
				? "Set `preset` to a listed preset id when it matches the member's specialty, or omit it to use the default agent."
				: "Every member must specify a `preset` from the allowed preset list.",
		],
		parameters: Type.Object({
			name: Type.String({
				minLength: 1,
				maxLength: 48,
				description: "Unique member handle, e.g. 'recon', 'web-1', 'verifier'.",
			}),
			role: Type.Union([Type.Literal("executor"), Type.Literal("verifier")], {
				description:
					"Member role: 'executor' performs work and submits artifacts; 'verifier' independently checks evidence and reviews artifacts.",
			}),
			group: Type.Optional(
				Type.String({
					maxLength: 48,
					description: "Optional group handle for @group mentions, e.g. 'web' or 'audit'.",
				}),
			),
			preset: Type.Optional(
				Type.String({ description: "Optional preset agent id from the available preset list." }),
			),
			model_entry_id: Type.Optional(
				Type.String({
					description:
						"Optional model library entry id overriding the default main model. Chosen once here: a member's model cannot be changed after it is added.",
				}),
			),
			workspace: Type.Optional(
				Type.String({
					maxLength: 80,
					description: "Optional isolated subdirectory name under /work/members/ for source-editing tasks.",
				}),
			),
			brief: Type.String({
				minLength: 1,
				maxLength: 12000,
				description:
					"Public onboarding brief posted to the blackboard: scope, ownership, prohibited actions, and expected verification bar.",
			}),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			const res = await port.addMember({
				name: params.name,
				role: params.role,
				groupName: params.group ?? null,
				presetId: params.preset?.trim() || null,
				modelEntryId: params.model_entry_id?.trim() || null,
				workspace: params.workspace?.trim() || null,
				brief: params.brief.trim(),
			});
			if (res.error || !res.member) {
				return {
					content: [{ type: "text", text: `添加成员失败：${res.error ?? "未知错误"}` }],
					details: undefined,
					isError: true,
				};
			}
			return {
				content: [
					{
						type: "text",
						text: `已添加${res.member.role === "verifier" ? "验证者" : "执行者"} @${res.member.name}（id=${res.member.id}），公开说明已发布到黑板 #${res.post?.seq ?? "?"} 并已唤醒。`,
					},
				],
				details: undefined,
			};
		},
	});

	const removeMember = defineTool({
		name: "swarm_remove_member",
		label: "Remove swarm member",
		description:
			"Permanently remove a member from the team. Aborts any in-flight turn and releases its resource locks. A removed member cannot be woken again; add a new member referencing public records if follow-up work is needed.",
		parameters: Type.Object({
			member: Type.String({ minLength: 1, description: "Member name/handle or id." }),
			reason: Type.String({ minLength: 1, maxLength: 500, description: "Why the member is being removed." }),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			const res = await port.removeMember(params.member, params.reason.trim());
			if (!res.ok) {
				return {
					content: [{ type: "text", text: `移除成员失败：${res.error ?? "未知错误"}` }],
					details: undefined,
					isError: true,
				};
			}
			return { content: [{ type: "text", text: `成员 ${params.member} 已永久移除。` }], details: undefined };
		},
	});

	const assign = defineTool({
		name: "swarm_assign",
		label: "Assign work",
		description:
			"Issue a public work assignment to a named executor, optionally naming an independent verifier and claiming exclusive resources. Posts to the blackboard and wakes the owner.",
		parameters: Type.Object({
			title: Type.String({ minLength: 1, maxLength: 120 }),
			objective: Type.String({
				minLength: 1,
				maxLength: 12000,
				description: "Self-contained goal, methods, and expected deliverable.",
			}),
			target: Type.Optional(
				Type.String({
					description:
						"Specific target host/URL/IP/repo this assignment covers; omit for global work. A non-empty target is automatically linked to a board object.",
				}),
			),
			object_id: Type.Optional(
				Type.String({
					description: "Existing board object id to link; omit for global work or auto-link from target.",
				}),
			),
			kind: Type.Optional(
				Type.String({
					maxLength: 40,
					description:
						"Assignment kind (open vocabulary): general, test, audit, check, incident, remediate, model, or a custom kind.",
				}),
			),
			owner: Type.String({ minLength: 1, description: "Executor member name/handle or id." }),
			verifier: Type.Optional(Type.String({ description: "Independent verifier member name/handle or id." })),
			scope_rules: Type.Optional(
				Type.String({
					maxLength: 4000,
					description: "Scope boundaries, forbidden actions, and resource ownership.",
				}),
			),
			criteria: Type.Optional(Type.Array(Type.String(), { description: "Concrete acceptance criteria." })),
			requires_review: Type.Optional(
				Type.Boolean({
					description:
						"Default true. When true, an independent verifier must review the latest artifact before finishing.",
				}),
			),
			exclusive_resources: Type.Optional(
				Type.Array(Type.String(), {
					description: "Exclusive resources (account/device/target/output path) locked to this owner.",
				}),
			),
			source_artifact_id: Type.Optional(
				Type.String({
					description:
						"Optional artifact id this assignment is derived from; mutually exclusive with source_review_id.",
				}),
			),
			source_review_id: Type.Optional(
				Type.String({
					description:
						"Optional review id this assignment is derived from; mutually exclusive with source_artifact_id.",
				}),
			),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			const res = await port.assign({
				title: params.title.trim(),
				objective: params.objective.trim(),
				target: params.target?.trim() || null,
				objectId: params.object_id?.trim() || null,
				kind: params.kind?.trim() || undefined,
				owner: params.owner,
				verifier: params.verifier?.trim() || null,
				scopeRules: params.scope_rules?.trim() ?? "",
				criteria: (params.criteria ?? []).map((item) => item.trim()).filter(Boolean),
				requiresReview: params.requires_review !== false,
				exclusiveResources: params.exclusive_resources,
				sourceArtifactId: params.source_artifact_id?.trim() || null,
				sourceReviewId: params.source_review_id?.trim() || null,
			});
			if (res.error || !res.assignment) {
				return {
					content: [{ type: "text", text: `分工失败：${res.error ?? "未知错误"}` }],
					details: undefined,
					isError: true,
				};
			}
			return {
				content: [
					{
						type: "text",
						text: `已发布分工 ${res.assignment.id}「${res.assignment.title}」给 @${res.assignment.ownerName}（黑板 #${res.post?.seq ?? "?"}）。直接结束本轮等待成员回报即可。`,
					},
				],
				details: undefined,
			};
		},
	});

	const updateAssignment = defineTool({
		name: "swarm_update_assignment",
		label: "Update assignment",
		description:
			"Reassign an assignment, assign/change its verifier, adjust scope/criteria, or cancel it with a reason.",
		parameters: Type.Object({
			assignment_id: Type.String({ minLength: 1 }),
			owner: Type.Optional(Type.String({ description: "New executor name/handle or id." })),
			verifier: Type.Optional(Type.String({ description: "Verifier name/handle or id, or '' to clear." })),
			scope_rules: Type.Optional(Type.String()),
			criteria: Type.Optional(Type.Array(Type.String())),
			requires_review: Type.Optional(Type.Boolean()),
			cancel_reason: Type.Optional(
				Type.String({ description: "When set, marks the assignment cancelled with this public reason." }),
			),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			const res = await port.updateAssignment({
				assignmentId: params.assignment_id.trim(),
				owner: params.owner?.trim() || undefined,
				verifier: params.verifier === undefined ? undefined : params.verifier.trim() || null,
				scopeRules: params.scope_rules,
				criteria: params.criteria,
				requiresReview: params.requires_review,
				cancelReason: params.cancel_reason?.trim() || undefined,
			});
			if (res.error || !res.assignment) {
				return {
					content: [{ type: "text", text: `更新分工失败：${res.error ?? "未知错误"}` }],
					details: undefined,
					isError: true,
				};
			}
			return {
				content: [{ type: "text", text: `已更新分工 ${res.assignment.id}（状态：${res.assignment.status}）。` }],
				details: undefined,
			};
		},
	});

	const objectTool = defineTool({
		name: "swarm_object",
		label: "Manage board object",
		description:
			"Add or update a board object: a host, service, repository, document, account, process, dataset, or custom kind. Objects have no lifecycle state; use them to group related assignments. A non-empty target on swarm_assign auto-creates and links an object.",
		parameters: Type.Object({
			action: Type.Union([Type.Literal("add"), Type.Literal("update")]),
			object_id: Type.Optional(Type.String({ description: "Object id; required for update." })),
			kind: Type.Optional(
				Type.String({
					maxLength: 40,
					description:
						"Open vocabulary kind, e.g. general, host, service, repository, document, account, cloud, process, dataset.",
				}),
			),
			label: Type.Optional(
				Type.String({ maxLength: 300, description: "Human-readable name; required when adding." }),
			),
			ref: Type.Optional(
				Type.String({ maxLength: 1000, description: "Optional identifier/location such as IP, URL, or path." }),
			),
			note: Type.Optional(Type.String({ maxLength: 2000 })),
			asset_id: Type.Optional(
				Type.String({ maxLength: 200, description: "Optional loose reference to an asset-library id." }),
			),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			if (params.action === "add") {
				const label = params.label?.trim() ?? "";
				if (!label) {
					return {
						content: [{ type: "text", text: "添加对象失败：label 不能为空" }],
						details: undefined,
						isError: true,
					};
				}
				const res = await port.createObject({
					kind: params.kind,
					label,
					ref: params.ref?.trim() || null,
					note: params.note?.trim() || null,
					assetId: params.asset_id?.trim() || null,
				});
				if (res.error || !res.object) {
					return {
						content: [{ type: "text", text: `添加对象失败：${res.error ?? "未知错误"}` }],
						details: undefined,
						isError: true,
					};
				}
				return {
					content: [
						{
							type: "text",
							text: `${res.created === false ? "已有相同对象" : "已添加对象"} ${res.object.id}「${res.object.label}」（类型：${objectKindLabel(res.object.kind)}）。`,
						},
					],
					details: undefined,
				};
			}
			const objectId = params.object_id?.trim() ?? "";
			if (!objectId) {
				return {
					content: [{ type: "text", text: "更新对象失败：object_id 不能为空" }],
					details: undefined,
					isError: true,
				};
			}
			if (params.label !== undefined && !params.label.trim()) {
				return {
					content: [{ type: "text", text: "更新对象失败：label 不能为空" }],
					details: undefined,
					isError: true,
				};
			}
			const res = await port.updateObject({
				objectId,
				kind: params.kind,
				label: params.label?.trim(),
				ref: params.ref === undefined ? undefined : params.ref.trim() || null,
				note: params.note === undefined ? undefined : params.note.trim() || null,
				assetId: params.asset_id === undefined ? undefined : params.asset_id.trim() || null,
			});
			if (res.error || !res.object) {
				return {
					content: [{ type: "text", text: `更新对象失败：${res.error ?? "未知错误"}` }],
					details: undefined,
					isError: true,
				};
			}
			return {
				content: [
					{
						type: "text",
						text: `已更新对象 ${res.object.id}「${res.object.label}」（类型：${objectKindLabel(res.object.kind)}）。`,
					},
				],
				details: undefined,
			};
		},
	});

	const readInput = defineTool({
		name: "swarm_read_input",
		label: "Read engineering input",
		description:
			"Read bounded metadata or paginated items (e.g. security-check rules, threat-intel IPs, OSS repro repository paths) from this engineering run's submission input.",
		parameters: Type.Object({
			section: Type.Optional(Type.String({ description: "'summary' (default), 'rules', 'ips', or 'raw'." })),
			offset: Type.Optional(Type.Number({ minimum: 0 })),
			limit: Type.Optional(Type.Number({ minimum: 1, maximum: 50 })),
			rule_id: Type.Optional(Type.String({ description: "Read one specific security-check rule by id." })),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			return {
				content: [
					{
						type: "text",
						text: port.readSubmissionInput({
							section: params.section,
							offset: params.offset,
							limit: params.limit,
							ruleId: params.rule_id,
						}),
					},
				],
				details: undefined,
			};
		},
	});

	const pause = defineTool({
		name: "swarm_pause",
		label: "Pause engineering run",
		description:
			"Pause the engineering run when blocked on operator action or unresolved external conditions. Put the operator-facing explanation in `reason`: the run pauses as soon as this call returns and your turn ends there.",
		parameters: Type.Object({
			reason: Type.String({ minLength: 1, maxLength: 500 }),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			const res = await port.pause(params.reason.trim());
			if (!res.ok) {
				return {
					content: [{ type: "text", text: `暂停失败：${res.error ?? "未知错误"}` }],
					details: undefined,
					isError: true,
				};
			}
			return {
				content: [
					{
						type: "text",
						text: `工程已暂停：${params.reason.trim()}\n本轮回复到此结束，不要再调用工具；操作员处理后会在工程层继续运行。`,
					},
				],
				details: undefined,
			};
		},
	});

	const finish = defineTool({
		name: "swarm_finish",
		label: "Finish engineering run",
		description:
			"Archive a new version of the final report in the project report center and complete the engineering run. Refused while any member is working or any required assignment/independent review is unsettled. Honest negative conclusions (no findings / insufficient conditions / failed) are valid.",
		parameters: Type.Object({
			report: Type.String({
				minLength: 1,
				description:
					"Final markdown report following the report template: coverage, verified findings (hub labels), evidence refs, negative/unverified items, failures and blockers, and operator next steps.",
			}),
			reproduction: Type.Optional(
				Type.Object({
					outcome: Type.Union([
						Type.Literal("confirmed"),
						Type.Literal("not_reproduced"),
						Type.Literal("inconclusive"),
						Type.Literal("failed"),
					]),
					summary: Type.String({ minLength: 1, maxLength: 4000 }),
					pocPath: Type.Optional(Type.String({ maxLength: 8000 })),
					vulnerableEvidence: Type.Optional(Type.String({ maxLength: 8000 })),
					fixedEvidence: Type.Optional(Type.String({ maxLength: 8000 })),
				}),
			),
			fields: Type.Optional(Type.Record(Type.String(), Type.String())),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			const res = await port.finish(params.report.trim(), params.reproduction, params.fields);
			if (!res.ok) {
				return {
					content: [{ type: "text", text: `不能结束工程：${res.error ?? "未知错误"}` }],
					details: undefined,
					isError: true,
				};
			}
			return { content: [{ type: "text", text: "工程已结束，总报告已归档。" }], details: undefined };
		},
	});

	return [...shared, addMember, removeMember, assign, updateAssignment, objectTool, readInput, pause, finish];
}

function createSwarmDeriveTool(port: SwarmDerivePort): ToolDefinition {
	return defineTool({
		name: "swarm_derive_assignment",
		label: "Derive sub-assignment",
		description:
			"Derive a new sub-assignment from one artifact version or one review when follow-up work is needed. Provide exactly one source id. Executor-derived assignments belong to yourself; verifier-derived assignments belong to the source artifact author. The new assignment inherits the source assignment's object, target, scope, kind, and review requirement, but not its acceptance criteria. Use this for new work only: rework of a rejected version still submits a new version under the original assignment.",
		parameters: Type.Object({
			source_artifact_id: Type.Optional(
				Type.String({ description: "Artifact id to derive from; mutually exclusive with source_review_id." }),
			),
			source_review_id: Type.Optional(
				Type.String({ description: "Review id to derive from; mutually exclusive with source_artifact_id." }),
			),
			title: Type.String({ minLength: 1, maxLength: 120, description: "Short title of the derived assignment." }),
			objective: Type.String({
				minLength: 1,
				maxLength: 12000,
				description: "Self-contained task description, scope, and expected deliverable.",
			}),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			const res = await port.deriveAssignment({
				sourceArtifactId: params.source_artifact_id?.trim() || null,
				sourceReviewId: params.source_review_id?.trim() || null,
				title: params.title.trim(),
				objective: params.objective.trim(),
			});
			if (res.error || !res.assignment) {
				return {
					content: [{ type: "text", text: `派生分工失败：${res.error ?? "未知错误"}` }],
					details: undefined,
					isError: true,
				};
			}
			return {
				content: [
					{
						type: "text",
						text: `已派生分工 ${res.assignment.id}「${res.assignment.title}」，负责人 @${res.assignment.ownerName}${res.assignment.verifierName ? `，验证者 @${res.assignment.verifierName}` : ""}，已发布到黑板 #${res.post?.seq ?? "?"}。`,
					},
				],
				details: undefined,
			};
		},
	});
}

export function createSwarmExecutorTools(port: SwarmExecutorPort): ToolDefinition[] {
	const shared = createSharedBoardTools(port);
	const deriveAssignment = createSwarmDeriveTool(port);

	const submitArtifact = defineTool({
		name: "swarm_submit_artifact",
		label: "Submit candidate artifact",
		description:
			"Submit a versioned candidate artifact for your assignment. Submitting does not mark the finding verified—an independent verifier checks the evidence. Automatically posts to the blackboard and notifies the verifier or coordinator.",
		parameters: Type.Object({
			assignment_id: Type.String({ minLength: 1, description: "Assignment id from the blackboard." }),
			summary: Type.String({
				minLength: 1,
				maxLength: 2000,
				description: "Concise summary of this artifact version.",
			}),
			conclusion: Type.String({
				minLength: 1,
				maxLength: 16000,
				description:
					"Candidate conclusion separating raw evidence sources, analysis, and negative/blocked results honestly.",
			}),
			evidence_refs: Type.Array(EvidenceRefSchema, {
				description: "Concrete evidence references (files, vuln ids, asset ids, command outputs, URLs).",
			}),
			kind: Type.Optional(
				Type.Union(
					[Type.Literal("general"), Type.Literal("finding"), Type.Literal("profile"), Type.Literal("record")],
					{
						description:
							"Conclusion kind: general (unclassified), finding, profile (e.g. functional matrix/profile), or record. Fixed once submitted.",
					},
				),
			),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			const res = await port.submitArtifact({
				assignmentId: params.assignment_id.trim(),
				summary: params.summary.trim(),
				conclusion: params.conclusion.trim(),
				evidenceRefs: params.evidence_refs,
				kind: params.kind,
			});
			if (res.error || !res.artifact) {
				return {
					content: [{ type: "text", text: `提交成果失败：${res.error ?? "未知错误"}` }],
					details: undefined,
					isError: true,
				};
			}
			return {
				content: [
					{
						type: "text",
						text: `已提交候选成果 ${res.artifact.id}（v${res.artifact.version}），并发布到黑板 #${res.post?.seq ?? "?"}。请结束本轮等待复核反馈或新通知。`,
					},
				],
				details: undefined,
			};
		},
	});

	const acquireLock = defineTool({
		name: "swarm_acquire_lock",
		label: "Acquire resource lock",
		description:
			"Claim exclusive access to a shared resource (account, device, target state, or output directory) before mutating it.",
		parameters: Type.Object({
			resource_key: Type.String({ minLength: 1, maxLength: 160 }),
			assignment_id: Type.Optional(Type.String()),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			const res = await port.acquireLock(params.resource_key, params.assignment_id ?? null);
			if (!res.ok) {
				return {
					content: [{ type: "text", text: `获取资源锁失败：${res.error ?? "已被占用"}` }],
					details: undefined,
					isError: true,
				};
			}
			return { content: [{ type: "text", text: `已独占资源锁：${params.resource_key}` }], details: undefined };
		},
	});

	const releaseLock = defineTool({
		name: "swarm_release_lock",
		label: "Release resource lock",
		description: "Release an exclusive resource lock you previously acquired.",
		parameters: Type.Object({
			resource_key: Type.String({ minLength: 1, maxLength: 160 }),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			const res = await port.releaseLock(params.resource_key);
			if (!res.ok) {
				return {
					content: [{ type: "text", text: `释放资源锁失败：${res.error ?? "未持有该锁"}` }],
					details: undefined,
					isError: true,
				};
			}
			return { content: [{ type: "text", text: `已释放资源锁：${params.resource_key}` }], details: undefined };
		},
	});

	return [...shared, submitArtifact, acquireLock, releaseLock, deriveAssignment];
}

export function createSwarmVerifierTools(port: SwarmVerifierPort): ToolDefinition[] {
	const shared = createSharedBoardTools(port);
	const deriveAssignment = createSwarmDeriveTool(port);

	const submitReview = defineTool({
		name: "swarm_submit_review",
		label: "Submit independent review",
		description:
			"Submit an independent verification verdict bound to one exact artifact version after inspecting raw evidence (requests/responses, command outputs, source locations, or vuln-vs-fixed comparison). Self-review is forbidden by runtime.",
		parameters: Type.Object({
			artifact_id: Type.String({ minLength: 1, description: "Exact artifact id being reviewed." }),
			verdict: Type.Union([
				Type.Literal("approved"),
				Type.Literal("rework_required"),
				Type.Literal("insufficient_evidence"),
			]),
			summary: Type.String({ minLength: 1, maxLength: 4000, description: "Evidence-backed review conclusion." }),
			issues: Type.Optional(
				Type.Array(Type.String(), { description: "Concrete gaps or rework items required from the author." }),
			),
			checked_evidence: Type.Array(EvidenceRefSchema, {
				description: "Raw evidence references you actually inspected.",
			}),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			const res = await port.submitReview({
				artifactId: params.artifact_id.trim(),
				verdict: params.verdict,
				summary: params.summary.trim(),
				issues: (params.issues ?? []).map((item) => item.trim()).filter(Boolean),
				checkedEvidence: params.checked_evidence,
			});
			if (res.error || !res.review) {
				return {
					content: [{ type: "text", text: `提交复核失败：${res.error ?? "未知错误"}` }],
					details: undefined,
					isError: true,
				};
			}
			return {
				content: [
					{
						type: "text",
						text: `已提交独立复核 ${res.review.id}（结论：${res.review.verdict}，版本：v${res.review.artifactVersion}），并发布到黑板 #${res.post?.seq ?? "?"}。`,
					},
				],
				details: undefined,
			};
		},
	});

	return [...shared, submitReview, deriveAssignment];
}
