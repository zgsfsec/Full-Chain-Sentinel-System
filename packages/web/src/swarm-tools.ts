/**
 * Role-scoped Swarm tools:
 * - Coordinator: team management, public assignments, blackboard messaging,
 *   bounded submission input reads, pause/finish. Deliberately no bash, file
 *   read/write/edit, or artifact/review submission. A member's model is chosen
 *   by the operator per engineering role in settings, never by a tool.
 * - Executor: blackboard collaboration, versioned candidate artifact submission,
 *   exclusive resource locking. Cannot add/remove team members; local helper
 *   delegation via spawn_agent stays inside the executor's own session budget.
 * - Verifier: blackboard collaboration, independent version-bound review submission.
 *   Cannot review its own artifacts, add/remove members, or spawn sub-agents.
 */

import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { type TSchema, Type } from "typebox";
import type { CodeReproductionResult } from "./code-reproduction.ts";
import { swarmIntentDispatchMode, swarmIntentPromptMode } from "./intent-concurrency.ts";
import type {
	SentinelSwarmArtifact,
	SentinelSwarmArtifactKind,
	SentinelSwarmAssignment,
	SentinelSwarmEvidenceRef,
	SentinelSwarmHive,
	SentinelSwarmLocalBoard,
	SentinelSwarmLocalBoardItemKind,
	SentinelSwarmMember,
	SentinelSwarmObject,
	SentinelSwarmPost,
	SentinelSwarmPostKind,
	SentinelSwarmResourceLock,
	SentinelSwarmReview,
	SentinelSwarmReviewVerdict,
	SentinelTeamGoal,
	SentinelTeamGoalCompletion,
	SentinelTeamGoalCriterionResult,
} from "./protocol.ts";
import {
	artifactKindLabel,
	assignmentKindLabel,
	formatPostLine,
	formatSwarmAssignments,
	formatSwarmConclusionDigest,
	formatSwarmHiveOverview,
	formatSwarmObjects,
	formatSwarmRoster,
	objectKindLabel,
	type SwarmHiveSummary,
} from "./swarm-board.ts";
import {
	formatTeamGoal,
	normalizeTeamGoalCriteria,
	sameTeamGoalCriterion,
	TEAM_GOAL_MAX_CRITERIA,
	teamGoalStatusLabel,
} from "./swarm-goal.ts";
import {
	LOCAL_BOARD_ITEM_KINDS,
	LOCAL_BOARD_LIMITS,
	LOCAL_BOARD_MAX_INTENT_REQUIRES,
	LOCAL_BOARD_MAX_ITEM_CHARS,
	type LocalBoardBatchInputItem,
	type LocalBoardBatchItemResult,
	type LocalBoardEvictedItem,
	localBoardItemsFor,
	localBoardKindLabel,
} from "./swarm-local-board.ts";

type MaybePromise<T> = T | Promise<T>;

/** Conditionally add the optional `hive` property to a TypeBox object schema. */
function hiveFields(enabled: boolean, description: string): Record<string, TSchema> {
	return enabled ? { hive: Type.Optional(Type.String({ description })) } : {};
}

/** Read the optional `hive` tool parameter typed safely across conditional schemas. */
function readHiveParam(params: object, enabled: boolean): string | undefined {
	if (!enabled) return undefined;
	const raw = (params as { hive?: unknown }).hive;
	return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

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
	/** Present only for a Swarm coordinator's read; members never see the Goal. */
	goal?: SentinelTeamGoal | null;
	goalRoundLimit?: number;
	/** Coordinator multi-hive overview: every hive with per-hive counters (when no hive was requested). */
	hives?: SentinelSwarmHive[];
	hiveSummaries?: SwarmHiveSummary[];
	/** The single hive this board read is scoped to, when any. */
	hive?: SentinelSwarmHive | null;
	/** Display name of the hive this read is scoped to, so post lines show where they belong. */
	hiveName?: string | null;
	/** Set when the read request itself was rejected (unknown/ambiguous hive, closed-hive writes, etc.). */
	error?: string;
}

export interface SwarmCommonPort {
	/** Count any coordinator tool call, including direct calls from tests, for the no-progress fuse. */
	toolCalled?(): void;
	/** Whether multi-hive partitioning is enabled for this run. */
	hivesEnabled?: boolean;
	post(input: {
		body: string;
		mentions?: string[];
		evidenceRefs?: SentinelSwarmEvidenceRef[];
		kind?: SentinelSwarmPostKind;
		hive?: string;
	}): MaybePromise<{ post?: SentinelSwarmPost; error?: string }>;
	readBoard(input: {
		afterSeq?: number;
		limit?: number;
		author?: string;
		kind?: SentinelSwarmPostKind;
		assignmentId?: string;
		artifactId?: string;
		hive?: string;
	}): SwarmBoardReadResult;
}

export interface SwarmCoordinatorPort extends SwarmCommonPort {
	presetOptional: boolean;
	/** Whether independent verifier members/reviews are enabled for this run. Defaults to true. */
	verifiersEnabled?: boolean;
	createHive(input: {
		name: string;
		description?: string | null;
	}): MaybePromise<{ hive?: SentinelSwarmHive; error?: string }>;
	closeHive(input: { hive: string; note?: string | null }): MaybePromise<{ hive?: SentinelSwarmHive; error?: string }>;
	addMember(input: {
		name: string;
		role: "executor" | "verifier";
		hive?: string;
		groupName?: string | null;
		presetId?: string | null;
		workspace?: string | null;
		workspaceSource?: string | null;
		forkFrom?: string | null;
		brief: string;
	}): MaybePromise<{ member?: SentinelSwarmMember; post?: SentinelSwarmPost; error?: string }>;
	spawnGroup(input: {
		hive?: string;
		members: Array<{
			name: string;
			role: "executor" | "verifier";
			groupName?: string | null;
			presetId?: string | null;
			workspace?: string | null;
			workspaceSource?: string | null;
			forkFrom?: string | null;
		}>;
		brief?: string | null;
		tasks: Array<{
			title: string;
			objective: string;
			owner: string;
			target?: string | null;
			objectId?: string | null;
			kind?: string;
			verifier?: string | null;
			scopeRules: string;
			criteria: string[];
			requiresReview: boolean;
			parallelIntents?: boolean;
			exclusiveResources?: string[];
		}>;
	}): MaybePromise<{
		members?: SentinelSwarmMember[];
		assignments?: SentinelSwarmAssignment[];
		briefPost?: SentinelSwarmPost;
		assignmentPosts?: SentinelSwarmPost[];
		workspacePaths?: Record<string, string>;
		error?: string;
	}>;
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
		parallelIntents?: boolean;
		exclusiveResources?: string[];
		sourceArtifactId?: string | null;
		sourceReviewId?: string | null;
		hive?: string;
	}): MaybePromise<{ assignment?: SentinelSwarmAssignment; post?: SentinelSwarmPost; error?: string }>;
	createObject(input: {
		kind?: string;
		label: string;
		ref?: string | null;
		note?: string | null;
		assetId?: string | null;
		hive?: string;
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
		parallelIntents?: boolean;
		cancelReason?: string;
	}): MaybePromise<{ assignment?: SentinelSwarmAssignment; error?: string }>;
	readSubmissionInput(input: { section?: string; offset?: number; limit?: number; ruleId?: string }): string;
	pause(reason: string): MaybePromise<{ ok: boolean; error?: string }>;
	finish(
		report: string,
		reproduction?: CodeReproductionResult,
		fields?: Record<string, string>,
	): MaybePromise<{ ok: boolean; error?: string; archived?: boolean }>;
	/** The engine's coordinator-only Goal (single-hive runs); multi-hive reads resolve a hive's Goal. */
	currentGoal(hive?: string | null): SentinelTeamGoal | undefined;
	/**
	 * Resolve the Goal for a goal tool call, returning a user-facing error when the
	 * hive reference is missing/ambiguous/unknown. Falls back to `currentGoal` when absent.
	 */
	goalState?(hive?: string | null): { goal: SentinelTeamGoal | null; error?: string };
	setGoal(input: {
		objective: string;
		criteria: string[];
		hive?: string | null;
	}): MaybePromise<{ goal?: SentinelTeamGoal; error?: string }>;
	goalProgress(input: {
		done: string[];
		todo: string[];
		blockers: string[];
		hive?: string | null;
	}): MaybePromise<{ goal?: SentinelTeamGoal; error?: string }>;
	completeGoal(
		completion: SentinelTeamGoalCompletion,
		hive?: string | null,
	): MaybePromise<{ goal?: SentinelTeamGoal; error?: string }>;
	blockGoal(input: {
		reason: string;
		evidence: string[];
		hive?: string | null;
	}): MaybePromise<{ goal?: SentinelTeamGoal; error?: string }>;
}

export interface SwarmDerivePort extends SwarmCommonPort {
	/** Whether independent verifier members/reviews are enabled for this run. Defaults to true. */
	verifiersEnabled?: boolean;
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

export interface SwarmLocalBoardResult {
	board?: SentinelSwarmLocalBoard;
	mirrorPath?: string | null;
	changed?: boolean;
	results?: LocalBoardBatchItemResult[];
	evicted?: LocalBoardEvictedItem[];
	applied?: number;
	error?: string;
}

/** Private per-executor board operations; bound to one owning executor by the engine. */
export interface SwarmLocalBoardPort {
	readLocalBoard(input: {
		assignmentId?: string | null;
		kind?: SentinelSwarmLocalBoardItemKind;
		limit?: number;
		sinceRevision?: number;
	}): MaybePromise<SwarmLocalBoardResult>;
	upsertLocalBoardItem(input: {
		assignmentId?: string | null;
		kind: SentinelSwarmLocalBoardItemKind;
		key: string;
		content: string;
		status?: "open" | "blocked";
		requires?: string[];
		source?: "manual" | "auto" | "fork";
	}): MaybePromise<SwarmLocalBoardResult>;
	/** Optional atomic batch upsert (one revision bump / mirror sync). */
	upsertLocalBoardItems?(input: {
		assignmentId?: string | null;
		items: ReadonlyArray<{
			kind: SentinelSwarmLocalBoardItemKind;
			key: string;
			content: string;
			status?: "open" | "blocked";
			requires?: string[];
			source?: "manual" | "auto" | "fork";
		}>;
	}): MaybePromise<SwarmLocalBoardResult>;
	/** Optional mixed batch (upsert/remove/conclude) with per-item results. */
	applyLocalBoardBatch?(input: {
		assignmentId?: string | null;
		items: ReadonlyArray<LocalBoardBatchInputItem>;
	}): MaybePromise<SwarmLocalBoardResult>;
	/** Close one intent and record its resulting fact atomically. */
	concludeLocalBoardIntent(input: {
		assignmentId?: string | null;
		intentKey: string;
		factKey?: string;
		content: string;
		status?: "open" | "blocked";
		requires?: string[];
		source?: "manual" | "auto" | "fork";
	}): MaybePromise<SwarmLocalBoardResult>;
	removeLocalBoardItem(input: {
		assignmentId?: string | null;
		kind: SentinelSwarmLocalBoardItemKind;
		key: string;
	}): MaybePromise<SwarmLocalBoardResult>;
	clearLocalBoard(input: {
		assignmentId?: string | null;
		kind?: SentinelSwarmLocalBoardItemKind;
	}): MaybePromise<SwarmLocalBoardResult>;
	setLocalBoardGoal(input: { assignmentId?: string | null; goal: string }): MaybePromise<SwarmLocalBoardResult>;
	/** Whether the coordinator enabled parallel_intents for the resolved assignment. */
	intentDispatchEnabled?(input: { assignmentId?: string | null }): MaybePromise<boolean>;
}

export interface SwarmExecutorPort extends SwarmDerivePort {
	/** Private local blackboard bound to this executor; absent only in legacy tests. */
	localBoard?: SwarmLocalBoardPort;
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
	options: {
		assignmentId?: string;
		artifactId?: string;
		author?: string;
		kind?: string;
		includeSettled?: boolean;
	},
): string {
	const sections: string[] = [];
	if (result.error) return `读板失败：${result.error}`;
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
			`负责人：@${assignment.ownerName}${assignment.verifierName ? `，验证者：@${assignment.verifierName}` : ""}，目标：${assignment.target ?? "全局"}，事项类型：${assignmentKindLabel(assignment.kind)}，需独立复核：${assignment.requiresReview ? "是" : "否"}，多意图并发：${assignment.parallelIntents ? "已开启" : "关闭"}`,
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

	if (result.hiveSummaries) {
		sections.push(`【蜂巢总览】\n${formatSwarmHiveOverview(result.hiveSummaries, result.goalRoundLimit ?? 1)}`);
		if (posts.length > 0) {
			sections.push(
				`【工程级黑板消息（${posts.length} 条）】\n${posts.map((post) => formatPostLine(post)).join("\n\n")}`,
			);
		}
		return sections.join("\n\n");
	}

	const hiveName = result.hiveName ?? result.hive?.name ?? null;
	if (hiveName) {
		sections.push(`【当前蜂巢】${hiveName}${result.hive ? `（${result.hive.id}）` : ""}`);
	}
	if (result.goal) {
		sections.push(formatTeamGoal(result.goal, result.goalRoundLimit ?? 1));
	} else if (result.hive) {
		sections.push(`【Goal】未设置：请调用 swarm_goal_set（hive="${result.hive.name}"）为本蜂巢设定 Goal。`);
	}
	sections.push(`【团队成员】\n${formatSwarmRoster(result.members)}`);
	sections.push(`【对象清单】\n${formatSwarmObjects(result.objects)}`);
	sections.push(formatSwarmConclusionDigest(result.assignments, result.artifacts, result.reviews));
	sections.push(
		`【分工看板】\n${formatSwarmAssignments(result.assignments, result.artifacts, result.reviews, result.objects, {
			includeSettled: options.includeSettled,
		})}`,
	);
	if (result.locks.length > 0) {
		sections.push(
			`【独占资源锁】\n${result.locks.map((lock) => `- ${lock.resourceKey}：@${lock.ownerName}${lock.assignmentId ? `（${lock.assignmentId}）` : ""}`).join("\n")}`,
		);
	}
	sections.push(
		posts.length > 0
			? `【黑板消息（${posts.length} 条）】\n${posts.map((post) => formatPostLine(post, { hiveName })).join("\n\n")}`
			: "【黑板消息】暂无匹配记录。",
	);
	return sections.join("\n\n");
}

function createSharedBoardTools(port: SwarmCommonPort, options: { allowHive?: boolean } = {}): ToolDefinition[] {
	const allowHive = options.allowHive === true;
	const readBoard = defineTool({
		name: "swarm_read_board",
		label: "Read blackboard",
		description: allowHive
			? "Read the shared Swarm blackboard. In multi-hive mode, omit `hive` to get the hive overview (each hive's status, Goal, counters and close note); pass `hive` (name, handle or id) to read one hive's full board: Goal, roster, objects, assignments, artifact/review digest, resource locks and posts. Optionally inspect one assignment or artifact version in detail."
			: "Read the shared Swarm blackboard, member roster, assignments, resource locks, and optionally inspect one assignment or artifact version in detail.",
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
			include_settled: Type.Optional(
				Type.Boolean({
					description:
						"When true, expand all settled/cancelled assignments in the board table even on large boards (>12 assignments). Defaults to folding settled items into the summary once assignments exceed 12.",
				}),
			),
			...hiveFields(
				allowHive,
				"Multi-hive mode: hive name, handle or id. Omit to read the hive overview; required to read one hive's full board when several hives exist. For assignment_id/artifact_id omission auto-locates their hive.",
			),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			port.toolCalled?.();
			const hive = readHiveParam(params, allowHive);
			const data = port.readBoard({
				afterSeq: params.after_seq,
				limit: params.limit ?? 30,
				author: params.author,
				kind: params.kind,
				assignmentId: params.assignment_id,
				artifactId: params.artifact_id,
				...(hive ? { hive } : {}),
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
							includeSettled: params.include_settled,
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
		description: allowHive
			? "Post a message to the Swarm blackboard. In multi-hive mode pass `hive` (name, handle or id; omitted when only one hive exists) to post inside that hive: only that hive's members and the coordinator can read it and be notified. Use @name, @group or @all to notify waiting members inside that hive. Do not paste huge raw tool logs—reference evidence files/ids instead."
			: "Post a public message to the shared Swarm blackboard. Use @name, @group, or @all to notify specific waiting members; everyone on the team can read all posts. Do not paste huge raw tool logs—reference evidence files/ids instead.",
		parameters: Type.Object({
			body: Type.String({ minLength: 1, maxLength: 16000, description: "Public message content in Markdown." }),
			mentions: Type.Optional(
				Type.Array(Type.String(), {
					description:
						"Optional explicit member names, group names, or 'all' to notify in addition to @tokens in body.",
				}),
			),
			evidence_refs: Type.Optional(Type.Array(EvidenceRefSchema)),
			...hiveFields(
				allowHive,
				"Multi-hive mode: hive name, handle or id. Only that hive's members and the coordinator see and receive this post.",
			),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			port.toolCalled?.();
			const hive = readHiveParam(params, allowHive);
			const res = await port.post({
				body: params.body.trim(),
				mentions: params.mentions,
				evidenceRefs: params.evidence_refs,
				kind: "message",
				...(hive ? { hive } : {}),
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
	const hivesEnabled = port.hivesEnabled === true;
	const shared = createSharedBoardTools(port, { allowHive: hivesEnabled });
	const verifiersEnabled = port.verifiersEnabled !== false;
	const goalFailure = (text: string): AgentToolResult => ({
		content: [{ type: "text", text }],
		details: undefined,
		isError: true,
	});
	const resolveGoal = (hive?: string | null): { goal: SentinelTeamGoal | null; error?: string } => {
		if (port.goalState) return port.goalState(hive);
		return { goal: port.currentGoal(hive) ?? null };
	};
	const requireActiveGoal = (
		goalId: string | undefined,
		hive?: string | null,
	): { goal: SentinelTeamGoal } | { error: string } => {
		const state = resolveGoal(hive);
		if (state.error) return { error: state.error };
		const goal = state.goal;
		if (!goal) {
			return {
				error:
					hivesEnabled && hive
						? `蜂巢「${hive}」还没有 Goal：请先调用 swarm_goal_set（hive="${hive}"）提炼目标与逐条验收标准。`
						: "当前还没有 Goal：请先调用 swarm_goal_set 提炼目标与逐条验收标准。",
			};
		}
		if (goalId && goalId !== goal.id) {
			return { error: `Goal ID 不匹配：当前 Goal ID 是 ${goal.id}，收到 ${goalId}。请使用当前 Goal 的 ID。` };
		}
		if (goal.status !== "active") {
			return { error: `Goal 当前状态为「${teamGoalStatusLabel(goal.status)}」，不能再调用该工具。` };
		}
		return { goal };
	};
	const readHive = (params: object): string | undefined => readHiveParam(params, hivesEnabled);
	const goalHiveField = hiveFields(
		hivesEnabled,
		"Multi-hive mode: hive name, handle or id. May be omitted only when the run has exactly one hive.",
	);
	const goalIdSchema = Type.Optional(
		Type.String({ description: "Goal ID from the Goal block; a mismatched ID is refused." }),
	);

	const hiveTools: ToolDefinition[] = [];
	if (hivesEnabled) {
		const hiveCreate = defineTool({
			name: "swarm_hive_create",
			label: "Create hive",
			description:
				"Multi-hive mode: create a new hive partition. Members, blackboard posts, objects, assignments, artifacts, reviews and the Goal of a hive are isolated from every other hive; only you (the coordinator) can see across hives. Use one hive for related work and a new hive for independent tasks (for example one hive per CTF challenge). Set that hive's Goal with swarm_goal_set(hive=...) before adding members or assignments.",
			promptSnippet: "Create a hive partition for an independent workstream",
			promptGuidelines: [
				"Put tasks that share targets, assets, dependencies or context in the same hive; put unrelated tasks in separate hives",
				"After creating a hive, call swarm_goal_set with hive=<name> and use hive=<name> on member/assignment/object/post tools for that hive",
			],
			parameters: Type.Object({
				name: Type.String({
					minLength: 1,
					maxLength: 48,
					description: "Unique hive name, e.g. 'web' or 'challenge-1'; also used as its handle.",
				}),
				description: Type.Optional(
					Type.String({ maxLength: 1000, description: "Optional short description of this hive's scope." }),
				),
			}),
			async execute(_id, params): Promise<AgentToolResult> {
				port.toolCalled?.();
				const res = await port.createHive({
					name: params.name.trim(),
					description: params.description?.trim() || null,
				});
				if (res.error || !res.hive) {
					return {
						content: [{ type: "text", text: `创建蜂巢失败：${res.error ?? "未知错误"}` }],
						details: undefined,
						isError: true,
					};
				}
				return {
					content: [
						{
							type: "text",
							text: `已创建蜂巢 ${res.hive.id}「${res.hive.name}」（handle: ${res.hive.handle}）。请先调用 swarm_goal_set（hive="${res.hive.name}"）为本蜂巢设定 Goal，再添加成员与分工。`,
						},
					],
					details: undefined,
				};
			},
		});
		const hiveClose = defineTool({
			name: "swarm_hive_close",
			label: "Close hive",
			description:
				"Multi-hive mode: close one hive once its Goal is completed or blocked, all of its assignments are settled, it has no working or queued members, and every review-required assignment has an independent approval. A closed hive rejects further member/assignment/post/object/lock writes. After every hive is closed, call swarm_finish for the final report.",
			promptSnippet: "Close one completed or blocked hive",
			parameters: Type.Object({
				hive: Type.String({ minLength: 1, description: "Hive name, handle or id to close." }),
				note: Type.Optional(
					Type.String({
						maxLength: 2000,
						description: "Optional closing note (e.g. conclusion or blocker summary).",
					}),
				),
			}),
			async execute(_id, params): Promise<AgentToolResult> {
				port.toolCalled?.();
				const res = await port.closeHive({
					hive: params.hive.trim(),
					note: params.note?.trim() || null,
				});
				if (res.error || !res.hive) {
					return {
						content: [{ type: "text", text: `结案蜂巢失败：${res.error ?? "未知错误"}` }],
						details: undefined,
						isError: true,
					};
				}
				return {
					content: [
						{
							type: "text",
							text: `蜂巢 ${res.hive.id}「${res.hive.name}」已结案。${res.hive.closeNote ? `结案说明：${res.hive.closeNote}` : ""}`,
						},
					],
					details: undefined,
				};
			},
		});
		hiveTools.push(hiveCreate, hiveClose);
	}

	const addMember = defineTool({
		name: "swarm_add_member",
		label: "Add swarm member",
		description: verifiersEnabled
			? "Add a named executor or verifier to the Swarm team with a clean independent context (or forked from an existing waiting member's conversation) and post their public brief to the blackboard. Adding a member wakes them immediately. When adding several members for a batch of work, prefer swarm_spawn_group so members and assignments are created before anyone wakes."
			: "Add a named executor to the Swarm team with a clean independent context (or forked from an existing waiting member's conversation) and post their public brief to the blackboard. Independent verifiers are disabled for this run, so only executor members can be added. Adding a member wakes them immediately. When adding several members for a batch of work, prefer swarm_spawn_group so members and assignments are created before anyone wakes.",
		promptGuidelines: [
			verifiersEnabled
				? "Split non-colliding work across named executors (e.g. recon, web-auth, source-audit) and add at least one independent verifier when deliverables need verification."
				: "Split non-colliding work across named executors (e.g. recon, web-auth, source-audit); independent verifiers are disabled for this run, so do not add verifier members.",
			"Use `fork_from` when a new executor needs the full codebase/protocol context an existing waiting member already explored, instead of making it re-read everything from scratch.",
			port.presetOptional
				? "Set `preset` to a listed preset id when it matches the member's specialty, or omit it to use the default agent."
				: "Every member must specify a `preset` from the allowed preset list.",
		],
		parameters: Type.Object({
			...hiveFields(
				hivesEnabled,
				"Multi-hive mode: hive this member belongs to (name, handle or id). May be omitted only when exactly one hive exists.",
			),
			name: Type.String({
				minLength: 1,
				maxLength: 48,
				description: verifiersEnabled
					? "Unique member handle, e.g. 'recon', 'web-1', 'verifier'."
					: "Unique member handle, e.g. 'recon', 'web-1'.",
			}),
			role: Type.Union([Type.Literal("executor"), Type.Literal("verifier")], {
				description: verifiersEnabled
					? "Member role: 'executor' performs work and submits artifacts; 'verifier' independently checks evidence and reviews artifacts."
					: "Member role: only 'executor' is allowed; independent verifiers are disabled for this run.",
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
			workspace: Type.Optional(
				Type.String({
					maxLength: 80,
					description:
						"Optional isolated workspace directory name. Created under the project's engine-scoped members directory (/work/<hash>/engines/<engine>/members/<slug>) and becomes the member session's default working directory.",
				}),
			),
			workspace_source: Type.Optional(
				Type.String({
					maxLength: 240,
					description:
						"Optional project-relative source directory (e.g. 'src-app' or 'repro/vuln') copied into this member's isolated workspace before waking so parallel executors can edit independent copies without path breakage across host and container.",
				}),
			),
			fork_from: Type.Optional(
				Type.String({
					maxLength: 64,
					description:
						"Optional existing member name/handle or id whose saved session transcript this new member forks from, inheriting its explored context.",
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
			port.toolCalled?.();
			if (!verifiersEnabled && params.role === "verifier") {
				return {
					content: [{ type: "text", text: "添加成员失败：本工程已关闭独立验证者，不能添加验证者" }],
					details: undefined,
					isError: true,
				};
			}
			const workspaceSource = params.workspace_source?.trim() || null;
			const explicitWorkspace = params.workspace?.trim() || null;
			const hive = readHive(params);
			const res = await port.addMember({
				name: params.name,
				role: params.role,
				...(hive ? { hive } : {}),
				groupName: params.group ?? null,
				presetId: params.preset?.trim() || null,
				workspace: explicitWorkspace ?? (workspaceSource ? params.name.trim() : null),
				...(workspaceSource ? { workspaceSource } : {}),
				...(params.fork_from?.trim() ? { forkFrom: params.fork_from.trim() } : {}),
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

	const spawnGroup = defineTool({
		name: "swarm_spawn_group",
		label: "Spawn member group with sharded work",
		description: verifiersEnabled
			? "Add several named members and their shard assignments in one atomic batch: every member, workspace directory, assignment and blackboard post is created before anyone is woken, so each new member's first turn already contains its own assignment instead of an empty onboarding turn. Tasks without an explicit owner are dealt round-robin across the new executors in `members` order. Optionally post one shared brief to the whole group."
			: "Add several named executor members and their shard assignments in one atomic batch: every member, workspace directory, assignment and blackboard post is created before anyone is woken, so each new member's first turn already contains its own assignment instead of an empty onboarding turn. Independent verifiers are disabled for this run, so members must be executors and every task is created review-waived without a verifier. Tasks without an explicit owner are dealt round-robin across the new executors in `members` order. Optionally post one shared brief to the whole group.",
		promptSnippet: "Add a group of members and their sharded assignments in one call before waking anyone",
		promptGuidelines: [
			"Prefer swarm_spawn_group over repeated swarm_add_member + swarm_assign when starting a batch of parallel work: new members wake once with their own assignment already on the board.",
			"Omit `owner` on tasks to shard them round-robin across the new executors in `members` order, or set `owner` to an existing executor to reuse someone already on the team.",
			"Set `workspace: true` when new executors will edit source code or write files so each gets its own working directory, or set `workspace` on one member explicitly; omit it for read-only or web-only work.",
			"Multi-intent dispatch (explore_intents) is off by default per task: set a task's `parallel_intents: true` only when it is read-only/idempotent, has 2+ independent directions with no shared mutable state, holds no exclusive_resources, and sub-agents do not need to write the public board; if unsure leave it off or split public assignments instead.",
			verifiersEnabled
				? "Set `requires_review: false` only when an external system or the operator can judge correctness deterministically; leave it unset to require an independent verifier review."
				: "Independent verifiers are disabled for this run: all tasks are automatically review-waived and no verifier can be assigned.",
			port.presetOptional
				? "Set the tool-level `preset` to give every new member the same default preset, or override it per member; omit it to use the default agent."
				: "Every new member must end up with a `preset` from the allowed preset list: set the tool-level `preset` or provide one per member.",
		],
		parameters: Type.Object({
			...hiveFields(
				hivesEnabled,
				"Multi-hive mode: hive these members and assignments belong to (name, handle or id). May be omitted only when exactly one hive exists.",
			),
			group: Type.Optional(
				Type.String({
					maxLength: 48,
					description:
						"Optional group handle for @group mentions, applied to new members that omit their own group.",
				}),
			),
			preset: Type.Optional(
				Type.String({ description: "Optional default preset agent id for new members that omit preset." }),
			),
			workspace: Type.Optional(
				Type.Boolean({
					description:
						"When true, create an isolated workspace directory named after each new executor (members that specify workspace keep their own name). Default false.",
				}),
			),
			workspace_source: Type.Optional(
				Type.String({
					maxLength: 240,
					description:
						"Optional default project-relative source directory copied into each new executor's isolated workspace.",
				}),
			),
			fork_from: Type.Optional(
				Type.String({
					maxLength: 64,
					description:
						"Optional default existing member name/handle or id whose session history new members fork from.",
				}),
			),
			brief: Type.Optional(
				Type.String({
					maxLength: 12000,
					description:
						"Shared public onboarding brief posted once and delivered to all new members: scope, ownership, prohibited actions, and expected verification bar.",
				}),
			),
			members: Type.Array(
				Type.Object({
					name: Type.String({
						minLength: 1,
						maxLength: 48,
						description: verifiersEnabled
							? "Unique member handle, e.g. 'recon', 'web-1', 'verifier'."
							: "Unique member handle, e.g. 'recon', 'web-1'.",
					}),
					role: Type.Optional(
						Type.Union([Type.Literal("executor"), Type.Literal("verifier")], {
							description: verifiersEnabled
								? "Member role; defaults to 'executor'."
								: "Member role; only 'executor' is allowed because independent verifiers are disabled for this run.",
						}),
					),
					group: Type.Optional(
						Type.String({ maxLength: 48, description: "Optional group handle for this member." }),
					),
					preset: Type.Optional(Type.String({ description: "Optional preset agent id for this member." })),
					workspace: Type.Optional(
						Type.String({
							maxLength: 80,
							description: "Optional isolated workspace directory name for this member.",
						}),
					),
					workspace_source: Type.Optional(
						Type.String({
							maxLength: 240,
							description: "Optional project-relative source directory copied into this member's workspace.",
						}),
					),
					fork_from: Type.Optional(
						Type.String({
							maxLength: 64,
							description: "Optional existing member name/handle or id to fork session context from.",
						}),
					),
				}),
				{ minItems: 1, maxItems: 16, description: "New members to create atomically; names must be unique." },
			),
			tasks: Type.Optional(
				Type.Array(
					Type.Object({
						title: Type.String({ minLength: 1, maxLength: 120 }),
						objective: Type.String({
							minLength: 1,
							maxLength: 12000,
							description: "Self-contained goal, methods, and expected deliverable.",
						}),
						owner: Type.Optional(
							Type.String({
								description:
									"Executor name/handle or id; omit to deal the task round-robin to the new executors in `members`.",
							}),
						),
						target: Type.Optional(Type.String()),
						object_id: Type.Optional(Type.String()),
						kind: Type.Optional(Type.String({ maxLength: 40 })),
						verifier: Type.Optional(
							Type.String({
								description: verifiersEnabled
									? "Independent verifier; defaults to the tool's verifier."
									: "Ignored: independent verifiers are disabled for this run.",
							}),
						),
						scope_rules: Type.Optional(Type.String({ maxLength: 4000 })),
						criteria: Type.Optional(Type.Array(Type.String())),
						requires_review: Type.Optional(
							Type.Boolean({
								description: verifiersEnabled
									? "Defaults to the tool's requires_review (true)."
									: "Ignored: tasks are always review-waived because independent verifiers are disabled for this run.",
							}),
						),
						parallel_intents: Type.Optional(
							Type.Boolean({
								description:
									"Enable multi-intent dispatch (explore_intents) for this task. Default false; turn on only for read-only/idempotent work with 2+ independent directions and no shared mutable state or exclusive resources.",
							}),
						),
						exclusive_resources: Type.Optional(Type.Array(Type.String())),
					}),
					{
						maxItems: 32,
						description: "Optional assignments created together with the members before waking anyone.",
					},
				),
			),
			verifier: Type.Optional(
				Type.String({
					description: verifiersEnabled
						? "Default independent verifier for tasks that omit verifier."
						: "Ignored: independent verifiers are disabled for this run.",
				}),
			),
			requires_review: Type.Optional(
				Type.Boolean({
					description: verifiersEnabled
						? "Default review requirement for tasks that omit requires_review; true unless set false."
						: "Ignored: tasks are always review-waived because independent verifiers are disabled for this run.",
				}),
			),
			scope_rules: Type.Optional(
				Type.String({
					maxLength: 4000,
					description: "Default scope boundaries for tasks that omit scope_rules.",
				}),
			),
			criteria: Type.Optional(
				Type.Array(Type.String(), {
					description: "Default acceptance criteria for tasks that omit criteria.",
				}),
			),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			port.toolCalled?.();
			const failure = (text: string): AgentToolResult => ({
				content: [{ type: "text", text: `成组建队失败：${text}` }],
				details: undefined,
				isError: true,
			});
			if (!verifiersEnabled) {
				const verifierSpec = params.members.find((member) => member.role === "verifier");
				if (verifierSpec) {
					return failure(
						`本工程已关闭独立验证者，不能添加验证者 @${verifierSpec.name.trim() || verifierSpec.name}`,
					);
				}
			}
			const defaultWorkspaceSource = params.workspace_source?.trim() || null;
			const defaultForkFrom = params.fork_from?.trim() || null;
			const members = params.members.map((member) => {
				const role = member.role ?? "executor";
				const workspaceSource =
					member.workspace_source?.trim() || (role === "executor" ? defaultWorkspaceSource : null);
				const explicitWorkspace = member.workspace?.trim() || null;
				const autoWorkspace =
					(params.workspace === true || Boolean(workspaceSource)) && role === "executor"
						? member.name.trim()
						: null;
				const forkFrom = member.fork_from?.trim() || defaultForkFrom;
				return {
					name: member.name,
					role,
					groupName: member.group?.trim() || params.group?.trim() || null,
					presetId: member.preset?.trim() || params.preset?.trim() || null,
					workspace: explicitWorkspace ?? autoWorkspace,
					...(workspaceSource ? { workspaceSource } : {}),
					...(forkFrom ? { forkFrom } : {}),
				};
			});
			const brief = params.brief?.trim() || null;
			const rawTasks = params.tasks ?? [];
			if (!brief && rawTasks.length === 0) {
				return failure("至少需要提供 brief 或 tasks 之一，否则新成员没有任何唤醒内容。");
			}
			const newExecutors = members.filter((member) => member.role === "executor");
			let nextExecutor = 0;
			const defaultVerifier = verifiersEnabled ? params.verifier?.trim() || null : null;
			const defaultRequiresReview = verifiersEnabled ? params.requires_review !== false : false;
			const defaultScopeRules = params.scope_rules?.trim() ?? "";
			const defaultCriteria = (params.criteria ?? []).map((item) => item.trim()).filter(Boolean);
			const tasks = [];
			for (const [index, task] of rawTasks.entries()) {
				const title = task.title.trim();
				const objective = task.objective.trim();
				if (!title || !objective) {
					return failure(`第 ${index + 1} 项任务缺少标题或任务说明。`);
				}
				let owner = task.owner?.trim() || "";
				if (!owner) {
					if (newExecutors.length === 0) {
						return failure(
							`第 ${index + 1} 项任务没有 owner，且 members 中没有新建执行者可供自动分片：请指定 owner，或在 members 中加入执行者。`,
						);
					}
					owner = newExecutors[nextExecutor % newExecutors.length]?.name ?? "";
					nextExecutor += 1;
				}
				const criteria = (task.criteria ?? []).map((item) => item.trim()).filter(Boolean);
				tasks.push({
					title,
					objective,
					owner,
					target: task.target?.trim() || null,
					objectId: task.object_id?.trim() || null,
					kind: task.kind?.trim() || undefined,
					verifier: verifiersEnabled ? task.verifier?.trim() || defaultVerifier : null,
					scopeRules: task.scope_rules?.trim() ?? defaultScopeRules,
					criteria: criteria.length > 0 ? criteria : defaultCriteria,
					requiresReview: verifiersEnabled
						? task.requires_review !== undefined
							? task.requires_review !== false
							: defaultRequiresReview
						: false,
					parallelIntents: task.parallel_intents === true,
					exclusiveResources: task.exclusive_resources,
				});
			}
			const hive = readHive(params);
			const res = await port.spawnGroup({
				...(hive ? { hive } : {}),
				members,
				brief,
				tasks,
			});
			if (res.error || !res.members) {
				return failure(res.error ?? "未知错误");
			}
			const assignments = res.assignments ?? [];
			const lines = [
				`已创建 ${res.members.length} 名成员${assignments.length > 0 ? `并发布 ${assignments.length} 项分工` : ""}${res.briefPost ? `（公开说明黑板 #${res.briefPost.seq}）` : ""}：`,
			];
			for (const member of res.members) {
				const roleLabel = member.role === "verifier" ? "验证者" : "执行者";
				const extras: string[] = [];
				if (member.groupName) extras.push(`分组 @${member.groupName}`);
				if (member.workspace) extras.push(`隔离目录 ${res.workspacePaths?.[member.id] ?? member.workspace}`);
				const mine = assignments.filter((item) => item.ownerMemberId === member.id);
				const taskText =
					mine.length > 0 ? ` → 分工 ${mine.map((item) => `${item.id}「${item.title}」`).join("、")}` : "";
				lines.push(
					`- ${roleLabel} @${member.name}${extras.length > 0 ? `（${extras.join("；")}）` : ""}${taskText}`,
				);
			}
			lines.push(
				brief
					? "公开说明已发送给全体新成员，分工已就绪；已统一调度唤醒，直接结束本轮等待成员回报即可。"
					: "分工通知已发送给各负责人；已统一调度唤醒，直接结束本轮等待成员回报即可。",
			);
			return {
				content: [{ type: "text", text: lines.join("\n") }],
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
			port.toolCalled?.();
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
		description: verifiersEnabled
			? "Issue a public work assignment to a named executor, optionally naming an independent verifier and claiming exclusive resources. Posts to the blackboard and wakes the owner."
			: "Issue a public work assignment to a named executor and claim exclusive resources. Independent verifiers are disabled for this run, so assignments are created without a verifier and review-waived. Posts to the blackboard and wakes the owner.",
		parameters: Type.Object({
			...hiveFields(
				hivesEnabled,
				"Multi-hive mode: hive this assignment belongs to (name, handle or id). Owner, verifier, object and any source artifact/review must belong to the same hive. May be omitted only when exactly one hive exists.",
			),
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
			verifier: Type.Optional(
				Type.String({
					description: verifiersEnabled
						? "Independent verifier member name/handle or id."
						: "Ignored: independent verifiers are disabled for this run.",
				}),
			),
			scope_rules: Type.Optional(
				Type.String({
					maxLength: 4000,
					description: "Scope boundaries, forbidden actions, and resource ownership.",
				}),
			),
			criteria: Type.Optional(Type.Array(Type.String(), { description: "Concrete acceptance criteria." })),
			requires_review: Type.Optional(
				Type.Boolean({
					description: verifiersEnabled
						? "Default true. When true, an independent verifier must review the latest artifact before finishing."
						: "Ignored: assignments are always review-waived because independent verifiers are disabled for this run.",
				}),
			),
			parallel_intents: Type.Optional(
				Type.Boolean({
					description:
						"Enable multi-intent dispatch (explore_intents) for this assignment. Default false; turn on only for read-only/idempotent work with 2+ independent directions and no shared mutable state or exclusive resources.",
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
			port.toolCalled?.();
			const hive = readHive(params);
			const res = await port.assign({
				...(hive ? { hive } : {}),
				title: params.title.trim(),
				objective: params.objective.trim(),
				target: params.target?.trim() || null,
				objectId: params.object_id?.trim() || null,
				kind: params.kind?.trim() || undefined,
				owner: params.owner,
				verifier: verifiersEnabled ? params.verifier?.trim() || null : null,
				scopeRules: params.scope_rules?.trim() ?? "",
				criteria: (params.criteria ?? []).map((item) => item.trim()).filter(Boolean),
				requiresReview: verifiersEnabled ? params.requires_review !== false : false,
				parallelIntents: params.parallel_intents === true,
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
		description: verifiersEnabled
			? "Reassign an assignment, assign/change its verifier, adjust scope/criteria, or cancel it with a reason."
			: "Reassign an assignment, adjust scope/criteria, or cancel it with a reason. Independent verifiers are disabled for this run, so assignments stay review-waived without a verifier.",
		parameters: Type.Object({
			assignment_id: Type.String({ minLength: 1 }),
			owner: Type.Optional(Type.String({ description: "New executor name/handle or id." })),
			verifier: Type.Optional(
				Type.String({
					description: verifiersEnabled
						? "Verifier name/handle or id, or '' to clear."
						: "Ignored: independent verifiers are disabled for this run.",
				}),
			),
			scope_rules: Type.Optional(Type.String()),
			criteria: Type.Optional(Type.Array(Type.String())),
			requires_review: Type.Optional(
				Type.Boolean({
					description: verifiersEnabled
						? undefined
						: "Ignored: assignments are always review-waived because independent verifiers are disabled for this run.",
				}),
			),
			parallel_intents: Type.Optional(
				Type.Boolean({
					description:
						"Turn multi-intent dispatch (explore_intents) on or off for this assignment. Default false; only enable for read-only/idempotent work with 2+ independent directions and no shared mutable state or exclusive resources.",
				}),
			),
			cancel_reason: Type.Optional(
				Type.String({ description: "When set, marks the assignment cancelled with this public reason." }),
			),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			port.toolCalled?.();
			const res = await port.updateAssignment({
				assignmentId: params.assignment_id.trim(),
				owner: params.owner?.trim() || undefined,
				verifier: verifiersEnabled
					? params.verifier === undefined
						? undefined
						: params.verifier.trim() || null
					: null,
				scopeRules: params.scope_rules,
				criteria: params.criteria,
				requiresReview: verifiersEnabled ? params.requires_review : false,
				parallelIntents: params.parallel_intents,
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
			...hiveFields(
				hivesEnabled,
				"Multi-hive mode (add only): hive this object belongs to (name, handle or id). May be omitted only when exactly one hive exists. Objects cannot move between hives.",
			),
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
			port.toolCalled?.();
			if (params.action === "add") {
				const label = params.label?.trim() ?? "";
				if (!label) {
					return {
						content: [{ type: "text", text: "添加对象失败：label 不能为空" }],
						details: undefined,
						isError: true,
					};
				}
				const hive = readHive(params);
				const res = await port.createObject({
					...(hive ? { hive } : {}),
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
			if (readHive(params)) {
				return {
					content: [{ type: "text", text: "更新对象失败：对象不能跨蜂巢移动，请省略 hive 参数" }],
					details: undefined,
					isError: true,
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
			port.toolCalled?.();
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
			port.toolCalled?.();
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
		description: hivesEnabled
			? `Complete the run by submitting its final conclusion or report. When a report template is set, a new version of the final markdown report is archived in the project report center; without one (a team run), the final conclusion is saved with the run and not archived. Multi-hive mode: every hive must be closed first (each hive's Goal completed or blocked, assignments settled, independent reviews approved, then swarm_hive_close), and no member may be working or have pending deliveries. Honest negative conclusions (no findings / insufficient conditions / failed) are valid.`
			: verifiersEnabled
				? "Complete the run by submitting its final conclusion or report. When a report template is set, a new version of the final markdown report is archived in the project report center; without one (a team run), the final conclusion is saved with the run and not archived. Refused while any member is working, while any required assignment/independent review is unsettled, or while the coordinator-only Goal is missing or still active: call swarm_goal_complete with per-criterion evidence, or swarm_goal_blocked, before finishing. Honest negative conclusions (no findings / insufficient conditions / failed) are valid."
				: "Complete the run by submitting its final conclusion or report. When a report template is set, a new version of the final markdown report is archived in the project report center; without one (a team run), the final conclusion is saved with the run and not archived. Refused while any member is working, while any required assignment is unsettled, or while the coordinator-only Goal is missing or still active: call swarm_goal_complete with per-criterion evidence, or swarm_goal_blocked, before finishing. Honest negative conclusions (no findings / insufficient conditions / failed) are valid.",
		parameters: Type.Object({
			report: Type.String({
				minLength: 1,
				description:
					"Final markdown report/conclusion. Follow the report template when one is set; otherwise state each assignment's conclusion, evidence location, unfinished items and blockers, plus operator next steps.",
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
			port.toolCalled?.();
			const res = await port.finish(params.report.trim(), params.reproduction, params.fields);
			if (!res.ok) {
				return {
					content: [{ type: "text", text: `不能结束工程：${res.error ?? "未知错误"}` }],
					details: undefined,
					isError: true,
				};
			}
			return {
				content: [
					{
						type: "text",
						text: res.archived === false ? "已结束，最终结论已保存。" : "工程已结束，总报告已归档。",
					},
				],
				details: undefined,
			};
		},
	});

	const goalSet = defineTool({
		name: "swarm_goal_set",
		label: "Set swarm goal",
		description:
			"Extract and record the coordinator-only persistent Goal of this Swarm run from the operator's targets/command doctrines (engagement) or task brief (team). Provide one clear objective and at least one concrete acceptance criterion that can be judged from evidence. This is the only call that creates the Goal; once set it cannot be replaced. Members never see the Goal and still work from self-contained assignments.",
		promptSnippet: "Create the Swarm Goal (objective + verifiable acceptance criteria)",
		promptGuidelines: [
			"Call swarm_goal_set first after reading the targets/doctrines or task brief, before building the team",
			"Keep the objective and criteria faithful to the operator's targets, doctrines, or brief; do not invent extra requirements or numeric counts",
			"Write concrete criteria that can each be checked against raw evidence",
		],
		parameters: Type.Object({
			...goalHiveField,
			objective: Type.String({
				minLength: 1,
				maxLength: 4000,
				description: "Goal objective extracted from the operator's task brief.",
			}),
			criteria: Type.Array(Type.String(), {
				minItems: 1,
				maxItems: TEAM_GOAL_MAX_CRITERIA,
				description:
					"Verifiable acceptance criteria; every one must later be answered with a verdict and evidence.",
			}),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			port.toolCalled?.();
			const objective = params.objective.trim();
			if (!objective) {
				return goalFailure("Goal 目标不能为空：请从任务说明中提炼一个明确的总目标。");
			}
			const criteria = normalizeTeamGoalCriteria(params.criteria ?? []);
			if (criteria.length === 0) {
				return goalFailure("验收标准不能为空：请至少写一条能凭原始证据判断是否满足的标准。");
			}
			const hive = readHive(params) ?? null;
			const res = await port.setGoal({
				objective,
				criteria,
				...(hivesEnabled ? { hive } : {}),
			});
			if (res.error || !res.goal) return goalFailure(`设定 Goal 失败：${res.error ?? "未知错误"}`);
			return {
				content: [
					{
						type: "text",
						text: `Goal 已设定（${res.goal.id}）：${res.goal.objective}\n验收标准 ${res.goal.criteria.length} 条。${
							hivesEnabled
								? "Goal 未达成或未上报阻塞前，不能结案本蜂巢；全部蜂巢结案前 swarm_finish 会被拒绝。"
								: "Goal 未达成或未上报阻塞前，swarm_finish 会被拒绝。"
						}`,
					},
				],
				details: undefined,
			};
		},
	});

	const goalProgress = defineTool({
		name: "swarm_goal_progress",
		label: "Update team goal progress",
		description:
			"Record what this round finished, what remains, and any blockers for the team Goal. The next automatic continuation is built from this list, so keep items concrete: a file, a proof, a check that still has to run.",
		promptSnippet: "Record the team Goal progress (done / todo / blockers)",
		promptGuidelines: [
			"Call swarm_goal_progress before ending each automatic continuation round",
			"Keep progress items concrete and claim only what the board evidence supports",
		],
		parameters: Type.Object({
			...goalHiveField,
			goal_id: goalIdSchema,
			done: Type.Array(Type.String(), { description: "What this round completed, item by item." }),
			todo: Type.Array(Type.String(), { description: "What remains before the Goal can be completed." }),
			blockers: Type.Optional(Type.Array(Type.String(), { description: "Current blockers." })),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			port.toolCalled?.();
			const hive = readHive(params) ?? null;
			const active = requireActiveGoal(params.goal_id, hive);
			if ("error" in active) return goalFailure(active.error);
			const update = {
				done: params.done.map((item) => item.trim()).filter(Boolean),
				todo: params.todo.map((item) => item.trim()).filter(Boolean),
				blockers: (params.blockers ?? []).map((item) => item.trim()).filter(Boolean),
				...(hivesEnabled ? { hive } : {}),
			};
			const res = await port.goalProgress(update);
			if (res.error || !res.goal) return goalFailure(`更新 Goal 进度失败：${res.error ?? "未知错误"}`);
			const updated = res.goal;
			return {
				content: [
					{
						type: "text",
						text: `Goal 进度已更新：已完成 ${updated.progress.done.length} 项，待办 ${updated.progress.todo.length} 项${
							updated.progress.blockers.length > 0 ? `，阻塞 ${updated.progress.blockers.length} 项` : ""
						}。自动续跑已用 ${updated.roundsUsed} 轮。`,
					},
				],
				details: undefined,
			};
		},
	});

	const goalComplete = defineTool({
		name: "swarm_goal_complete",
		label: "Complete team goal",
		description: verifiersEnabled
			? "Declare the team Goal achieved. Requires a conclusion, concrete evidence, and one verdict with evidence for every acceptance criterion in the original order. Any missing criterion, unmet criterion, or empty evidence is refused. Completing the Goal opens the final gate; swarm_finish still checks members, assignments and independent reviews."
			: "Declare the team Goal achieved. Requires a conclusion, concrete evidence, and one verdict with evidence for every acceptance criterion in the original order. Any missing criterion, unmet criterion, or empty evidence is refused. Completing the Goal opens the final gate; swarm_finish still checks members and assignments.",
		promptSnippet: "Declare the team Goal achieved with evidence and a verdict per acceptance criterion",
		promptGuidelines: [
			"Call swarm_goal_complete only when every acceptance criterion has raw evidence",
			"Copy each criterion in original order, set met=true only when proven, and give its own evidence",
			"After the Goal is completed, call swarm_finish to submit the final conclusion or report",
		],
		parameters: Type.Object({
			...goalHiveField,
			goal_id: goalIdSchema,
			summary: Type.String({ minLength: 1, maxLength: 4000, description: "Conclusion of how the Goal was met." }),
			evidence: Type.Array(Type.String(), {
				minItems: 1,
				description: "Key evidence: command and output, board artifact/review ids, file paths.",
			}),
			criteria: Type.Array(
				Type.Object({
					criterion: Type.String({ description: "Acceptance criterion text; include the original wording." }),
					met: Type.Boolean({ description: "Whether this criterion is satisfied; every one must be true." }),
					evidence: Type.String({ description: "How this criterion was proven." }),
				}),
				{ minItems: 1, description: "One entry per Goal acceptance criterion, in the original order." },
			),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			port.toolCalled?.();
			const hive = readHive(params) ?? null;
			const active = requireActiveGoal(params.goal_id, hive);
			if ("error" in active) return goalFailure(active.error);
			const goal = active.goal;
			const summary = params.summary.trim();
			if (!summary) return goalFailure("完成结论不能为空。");
			const evidence = params.evidence.map((item) => item.trim()).filter(Boolean);
			if (evidence.length === 0)
				return goalFailure(
					verifiersEnabled
						? "完成证据不能为空：请给出命令与输出摘要、黑板成果/复核编号或文件路径。"
						: "完成证据不能为空：请给出命令与输出摘要、黑板成果编号或文件路径。",
				);

			const criteria: SentinelTeamGoalCriterionResult[] = [];
			if (goal.criteria.length > 0) {
				const given = params.criteria ?? [];
				if (given.length !== goal.criteria.length) {
					return goalFailure(
						`验收标准必须逐条对照：Goal 有 ${goal.criteria.length} 条，收到 ${given.length} 条。请按顺序逐条填写：\n${goal.criteria
							.map((item, index) => `  ${index + 1}. ${item}`)
							.join("\n")}`,
					);
				}
				for (const [index, expected] of goal.criteria.entries()) {
					const actual = given[index];
					if (!actual || !sameTeamGoalCriterion(actual.criterion ?? "", expected)) {
						return goalFailure(
							`第 ${index + 1} 条验收标准应原样填写：${expected}（收到 ${actual?.criterion ?? "（空）"}）。`,
						);
					}
					if (!actual.met) {
						return goalFailure(
							`验收标准第 ${index + 1} 条「${expected}」未满足，不能声明 Goal 达成。请继续推进；确实无法推进时用 swarm_goal_blocked 说明阻塞。`,
						);
					}
					const criterionEvidence = actual.evidence?.trim() ?? "";
					if (!criterionEvidence) {
						return goalFailure(`验收标准第 ${index + 1} 条「${expected}」缺少判定依据。`);
					}
					criteria.push({ criterion: expected, met: true, evidence: criterionEvidence });
				}
			}

			const completion: SentinelTeamGoalCompletion = {
				summary,
				evidence,
				criteria,
				at: Date.now(),
			};
			const res = await port.completeGoal(completion, hivesEnabled ? hive : undefined);
			if (res.error || !res.goal) return goalFailure(`声明 Goal 达成失败：${res.error ?? "未知错误"}`);
			return {
				content: [
					{
						type: "text",
						text: `Goal 已达成：${summary}\n证据 ${evidence.length} 条${
							criteria.length > 0 ? `，验收标准 ${criteria.length} 条全部满足` : ""
						}。${
							hivesEnabled
								? `现在可调用 swarm_hive_close 结案本蜂巢；${
										verifiersEnabled
											? "结案仍会检查成员、分工与独立复核，全部蜂巢结案后才能调用 swarm_finish。"
											: "结案仍会检查成员与分工，全部蜂巢结案后才能调用 swarm_finish。"
									}`
								: `现在可调用 swarm_finish 提交最终结论或总报告；${
										verifiersEnabled
											? "swarm_finish 仍会检查成员、分工与独立复核。"
											: "swarm_finish 仍会检查成员与分工。"
									}`
						}`,
					},
				],
				details: undefined,
			};
		},
	});

	const goalBlocked = defineTool({
		name: "swarm_goal_blocked",
		label: "Report team goal blocked",
		description:
			"Report that the team Goal cannot be advanced because of an external condition. Requires a concrete reason and evidence. Marking the Goal blocked stops automatic continuation and lets swarm_finish run, so the final conclusion or report can state the blocker honestly.",
		promptSnippet: "Report the team Goal blocked by an external condition",
		promptGuidelines: [
			"Call swarm_goal_blocked only after trying available alternatives, and list what was tried",
			"After marking the Goal blocked, call swarm_finish and explain the blocker in the final conclusion or report",
		],
		parameters: Type.Object({
			...goalHiveField,
			goal_id: goalIdSchema,
			reason: Type.String({
				minLength: 1,
				maxLength: 2000,
				description: "Blocking condition: what is missing and what was tried.",
			}),
			evidence: Type.Array(Type.String(), {
				minItems: 1,
				description: "Evidence of the blocker: error text, command output, missing permission/credential.",
			}),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			port.toolCalled?.();
			const hive = readHive(params) ?? null;
			const active = requireActiveGoal(params.goal_id, hive);
			if ("error" in active) return goalFailure(active.error);
			const reason = params.reason.trim();
			if (!reason) return goalFailure("阻塞原因不能为空。");
			const evidence = params.evidence.map((item) => item.trim()).filter(Boolean);
			if (evidence.length === 0) return goalFailure("阻塞必须给出证据：报错原文、命令与输出或缺失条件。");
			const res = await port.blockGoal({
				reason,
				evidence,
				...(hivesEnabled ? { hive } : {}),
			});
			if (res.error || !res.goal) return goalFailure(`上报 Goal 阻塞失败：${res.error ?? "未知错误"}`);
			return {
				content: [
					{
						type: "text",
						text: `Goal 已标记阻塞：${reason}\n自动续跑已停止；${
							hivesEnabled
								? "请调用 swarm_hive_close 结案本蜂巢（在结案说明中写明阻塞），全部蜂巢结案后再调用 swarm_finish 收尾。"
								: "请调用 swarm_finish 在最终结论或报告中如实写明阻塞原因与证据并收尾。"
						}`,
					},
				],
				details: undefined,
			};
		},
	});

	return [
		...shared,
		...hiveTools,
		addMember,
		spawnGroup,
		removeMember,
		assign,
		updateAssignment,
		objectTool,
		readInput,
		pause,
		finish,
		goalSet,
		goalProgress,
		goalComplete,
		goalBlocked,
	];
}

function createSwarmDeriveTool(port: SwarmDerivePort, verifiersEnabled = true): ToolDefinition {
	return defineTool({
		name: "swarm_derive_assignment",
		label: "Derive sub-assignment",
		description: verifiersEnabled
			? "Derive a new sub-assignment from one artifact version or one review when follow-up work is needed. Provide exactly one source id. Executor-derived assignments belong to yourself; verifier-derived assignments belong to the source artifact author. The new assignment inherits the source assignment's object, target, scope, kind, and review requirement, but not its acceptance criteria. Use this for new work only: rework of a rejected version still submits a new version under the original assignment."
			: "Derive a new sub-assignment from one artifact version when follow-up work is needed. Provide source_artifact_id. Executor-derived assignments belong to yourself. The new assignment inherits the source assignment's object, target, scope, and kind, but not its acceptance criteria, and is automatically review-waived because independent verifiers are disabled for this run. Use this for new work only: rework still submits a new version under the original assignment.",
		parameters: Type.Object({
			source_artifact_id: Type.Optional(
				Type.String({ description: "Artifact id to derive from; mutually exclusive with source_review_id." }),
			),
			source_review_id: Type.Optional(
				Type.String({
					description: verifiersEnabled
						? "Review id to derive from; mutually exclusive with source_artifact_id."
						: "Unavailable: independent verifiers are disabled for this run.",
				}),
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

function formatLocalBoardFull(
	board: SentinelSwarmLocalBoard,
	mirrorPath?: string | null,
	options: { kind?: SentinelSwarmLocalBoardItemKind; limit?: number; sinceRevision?: number } = {},
): string {
	if (options.sinceRevision !== undefined && board.revision <= options.sinceRevision) {
		return `【私有小黑板】分工 ${board.assignmentId} · rev ${board.revision}（自 rev ${options.sinceRevision} 无新变更）`;
	}
	const lines = [
		`【私有小黑板】分工 ${board.assignmentId} · rev ${board.revision}`,
		`目标：${board.goal || "（未设置）"}`,
		`来源：${board.origin || "（无）"}`,
		`更新时间：${new Date(board.updatedAt).toISOString()}`,
	];
	const kinds = options.kind ? [options.kind] : (["intent", "dead_end", "hint", "fact"] as const);
	for (const kind of kinds) {
		const allItems = localBoardItemsFor(board, kind);
		const items =
			options.limit !== undefined && options.limit > 0 && allItems.length > options.limit
				? [...allItems].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, options.limit)
				: allItems;
		lines.push("", `${localBoardKindLabel(kind)}（${allItems.length}）：`);
		if (items.length === 0) {
			lines.push("- （无）");
			continue;
		}
		for (const item of items) {
			const meta: string[] = [];
			if (kind === "intent") {
				meta.push(`status=${item.status === "blocked" ? "blocked" : "open"}`);
				if (item.requires && item.requires.length > 0) meta.push(`requires=${item.requires.join(",")}`);
			}
			if (item.source) meta.push(`source=${item.source}`);
			const suffix = meta.length > 0 ? ` {${meta.join(", ")}}` : "";
			lines.push(`- [${kind}:${item.key}]${suffix} ${item.content}`);
		}
	}
	if (mirrorPath) lines.push("", `完整镜像文件：${mirrorPath}`);
	lines.push(
		"",
		"隔离说明：此板仅本执行者（及其本地子代理只读）可访问，不会上全局黑板、不唤醒其他成员、不参与资源锁。",
	);
	return lines.join("\n");
}

function boardCountsText(board: SentinelSwarmLocalBoard): string {
	return `facts=${board.facts.length}/${LOCAL_BOARD_LIMITS.fact}，intents=${board.intents.length}/${LOCAL_BOARD_LIMITS.intent}，dead_ends=${board.deadEnds.length}/${LOCAL_BOARD_LIMITS.dead_end}，hints=${board.hints.length}/${LOCAL_BOARD_LIMITS.hint}`;
}

function formatLocalBoardGetJson(
	board: SentinelSwarmLocalBoard,
	options: { kind?: SentinelSwarmLocalBoardItemKind; limit?: number; sinceRevision?: number } = {},
): string {
	if (options.sinceRevision !== undefined && board.revision <= options.sinceRevision) {
		return JSON.stringify({
			assignmentId: board.assignmentId,
			revision: board.revision,
			unchanged: true,
		});
	}
	const selectItems = (kind: SentinelSwarmLocalBoardItemKind) => {
		const allItems = localBoardItemsFor(board, kind);
		const selected =
			options.limit !== undefined && options.limit > 0 && allItems.length > options.limit
				? [...allItems].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, options.limit)
				: allItems;
		if (kind !== "intent") return selected.map((item) => ({ ...item }));
		return selected.map((item) => ({
			...item,
			status: item.status === "blocked" ? ("blocked" as const) : ("open" as const),
			requires: [...(item.requires ?? [])],
		}));
	};
	const payload: Record<string, unknown> = {
		assignmentId: board.assignmentId,
		revision: board.revision,
		updatedAt: board.updatedAt,
		goal: board.goal,
	};
	const kinds: readonly SentinelSwarmLocalBoardItemKind[] = options.kind
		? [options.kind]
		: (["intent", "fact", "dead_end", "hint"] as const);
	for (const kind of kinds) {
		const key =
			kind === "intent" ? "intents" : kind === "fact" ? "facts" : kind === "dead_end" ? "deadEnds" : "hints";
		payload[key] = selectItems(kind);
	}
	return JSON.stringify(payload);
}

const LocalBoardKindSchema = Type.Union([
	Type.Literal("fact"),
	Type.Literal("intent"),
	Type.Literal("dead_end"),
	Type.Literal("hint"),
]);

const LocalBoardItemKindSchema = Type.Union(
	[Type.Literal("fact"), Type.Literal("intent"), Type.Literal("dead_end"), Type.Literal("hint")],
	{
		description:
			"Item kind; upsert/remove inherit the top-level kind when omitted, and remove without any kind matches by key across fact/intent/dead_end/hint.",
	},
);

/**
 * Build the private `local_board` tool. The parent executor gets full read/write;
 * a local sub-agent gets the same tool name in read-only mode so it can inspect
 * the parent's current board view but must return results for the parent to write.
 */
export function createLocalBoardTool(
	port: SwarmLocalBoardPort,
	options: { readOnly?: boolean; jsonFormat?: boolean } = {},
): ToolDefinition {
	const readOnly = options.readOnly === true;
	const jsonFormatEnabled = options.jsonFormat ?? swarmIntentPromptMode() === "codemode";
	const dispatchGuidanceEnabled = !readOnly && swarmIntentDispatchMode() === "blocking";
	const baseDescription = readOnly
		? "Read-only view of the parent executor's private local blackboard (isolated per member and assignment). Use it to avoid repeating known dead ends; return any new findings to the parent executor, which alone may write."
		: "Record confirmed facts and dead ends immediately on your private local board (per assignment, visible only to you; local sub-agents read-only). Use items for atomic batches (op: upsert|remove|conclude); batch items inherit top-level kind when omitted, and remove without kind matches the key across fact/intent/dead_end/hint. Put fact follow-up leads after => next1, next2; action=conclude closes a finished intent and records its fact (fact_key defaults to the intent key). Keyed fact/intent/dead_end/hint with LRU caps; intents accept optional status (open|blocked) and requires (up to 8 fact keys, auto-unblocked on fact writes); writing a fact/dead_end auto-closes a same-key intent; get supports kind, limit, since_revision. Keep entries short and reference workspace files; .swarm/local-board.md mirror is read-only.";
	const modeDescription = jsonFormatEnabled
		? `${baseDescription} ${
				readOnly
					? 'get supports format:"json" for compact machine-readable output.'
					: 'get supports format:"text"|"json" (json returns compact JSON with assignmentId, revision and the requested kind arrays, e.g. intents, for script parsing).'
			}`
		: baseDescription;
	const description = dispatchGuidanceEnabled
		? `${modeDescription} Multi-intent dispatch: only when the coordinator enabled parallel_intents for the current assignment and 2+ unblocked open intents exist, call explore_intents next to run them in parallel instead of probing serially (otherwise claims are rejected).`
		: modeDescription;
	const promptGuidelines: string[] = [];
	if (jsonFormatEnabled) {
		promptGuidelines.push(
			'For scripted reads (e.g. inside codemode), call local_board with action:"get", kind:"intent", format:"json" and parse the compact JSON (assignmentId, revision, intents) instead of scraping text output',
			'Batch writebacks always use action:"upsert" with items:[...] where each item carries op:"upsert"|"conclude"|"remove" and kind; there is no "items" action',
		);
	}
	if (dispatchGuidanceEnabled) {
		promptGuidelines.push(
			"Only when the coordinator enabled parallel_intents for the current assignment and 2+ unblocked open intents exist (or one long independent direction), call explore_intents next instead of probing them serially; it auto-claims up to max_parallel open intents and writes results back automatically",
		);
	}
	return defineTool({
		name: "local_board",
		label: "Private local blackboard",
		description,
		...(promptGuidelines.length > 0 ? { promptGuidelines } : {}),
		parameters: Type.Object({
			action: Type.Union([
				Type.Literal("get"),
				Type.Literal("upsert"),
				Type.Literal("conclude"),
				Type.Literal("remove"),
				Type.Literal("clear"),
				Type.Literal("set_goal"),
			]),
			assignment_id: Type.Optional(
				Type.String({
					maxLength: 200,
					description: "Owned assignment id; omitted uses your current active assignment.",
				}),
			),
			kind: Type.Optional(LocalBoardKindSchema),
			key: Type.Optional(
				Type.String({
					maxLength: 64,
					description: "Stable short key for update/remove/conclude (for conclude: the intent key).",
				}),
			),
			fact_key: Type.Optional(
				Type.String({
					maxLength: 64,
					description: "Fact key written by action=conclude; defaults to the intent key.",
				}),
			),
			content: Type.Optional(
				Type.String({
					maxLength: LOCAL_BOARD_MAX_ITEM_CHARS,
					description: `Concise entry text (max ${LOCAL_BOARD_MAX_ITEM_CHARS} chars). Reference workspace files for long logs.`,
				}),
			),
			status: Type.Optional(
				Type.Union([Type.Literal("open"), Type.Literal("blocked")], {
					description: "Intent only: open (ready) or blocked (waiting on requires).",
				}),
			),
			requires: Type.Optional(
				Type.Array(Type.String({ maxLength: 64 }), {
					maxItems: LOCAL_BOARD_MAX_INTENT_REQUIRES,
					description: "Intent only: fact keys this intent waits on; auto-unblocked when those facts are written.",
				}),
			),
			limit: Type.Optional(
				Type.Integer({
					minimum: 1,
					maximum: 200,
					description: "get: maximum items shown per kind (most recent first).",
				}),
			),
			since_revision: Type.Optional(
				Type.Integer({
					minimum: 0,
					description: "get: return a short no-change line when nothing changed after this revision.",
				}),
			),
			items: Type.Optional(
				Type.Array(
					Type.Object({
						op: Type.Optional(
							Type.Union([Type.Literal("upsert"), Type.Literal("remove"), Type.Literal("conclude")], {
								description: "Batch operation (defaults to upsert / the top-level action).",
							}),
						),
						kind: Type.Optional(LocalBoardItemKindSchema),
						key: Type.String({ maxLength: 64 }),
						content: Type.Optional(Type.String({ maxLength: LOCAL_BOARD_MAX_ITEM_CHARS })),
						fact_key: Type.Optional(Type.String({ maxLength: 64 })),
						status: Type.Optional(Type.Union([Type.Literal("open"), Type.Literal("blocked")])),
						requires: Type.Optional(
							Type.Array(Type.String({ maxLength: 64 }), { maxItems: LOCAL_BOARD_MAX_INTENT_REQUIRES }),
						),
					}),
					{
						minItems: 1,
						maxItems: 40,
						description:
							"Batch operations in one call; invalid items are skipped and valid items still apply (one revision bump). Items inherit top-level kind when omitted; remove without any kind removes the first matching key in fact/intent/dead_end/hint order.",
					},
				),
			),
			goal: Type.Optional(Type.String({ maxLength: 300, description: "Updated short goal for set_goal." })),
			...(jsonFormatEnabled
				? {
						format: Type.Optional(
							Type.Union([Type.Literal("text"), Type.Literal("json")], {
								description:
									'get: output format; "json" returns compact JSON with assignmentId, revision and the requested kind arrays (e.g. intents).',
							}),
						),
					}
				: {}),
		}),
		async execute(_id, params): Promise<AgentToolResult> {
			const fail = (text: string): AgentToolResult => ({
				content: [{ type: "text", text }],
				details: undefined,
				isError: true,
			});
			const assignmentId = params.assignment_id?.trim() || null;
			const openIntentHint = async (board: SentinelSwarmLocalBoard): Promise<string> => {
				if (!dispatchGuidanceEnabled) return "";
				const enabled = (await port.intentDispatchEnabled?.({ assignmentId })) === true;
				if (!enabled) return "";
				const openCount = board.intents.filter((item) => item.status !== "blocked").length;
				return openCount >= 2
					? `\n并发提示：当前有 ${openCount} 条未阻塞 open intent，本分工已开启多意图并发，下一步请立即调用一次 explore_intents（省略 intent_keys 自动认领最多 max_parallel 条）并行探索，不要串行逐条探测。`
					: "";
			};
			if (params.action === "get") {
				const res = await port.readLocalBoard({
					assignmentId,
					...(params.kind ? { kind: params.kind } : {}),
					...(params.limit !== undefined ? { limit: params.limit } : {}),
					...(params.since_revision !== undefined ? { sinceRevision: params.since_revision } : {}),
				});
				if (res.error || !res.board) return fail(`读取私有小黑板失败：${res.error ?? "未知错误"}`);
				const requestedFormat = jsonFormatEnabled ? (params as { format?: unknown }).format : undefined;
				const getOptions: {
					kind?: SentinelSwarmLocalBoardItemKind;
					limit?: number;
					sinceRevision?: number;
				} = {
					...(params.kind ? { kind: params.kind } : {}),
					...(params.limit !== undefined ? { limit: params.limit } : {}),
					...(params.since_revision !== undefined ? { sinceRevision: params.since_revision } : {}),
				};
				return {
					content: [
						{
							type: "text",
							text:
								requestedFormat === "json"
									? formatLocalBoardGetJson(res.board, getOptions)
									: formatLocalBoardFull(res.board, res.mirrorPath, getOptions),
						},
					],
					details: undefined,
				};
			}
			if (readOnly) {
				return fail("子代理对私有小黑板只有只读权限：请把发现返回给父执行者，由父执行者确认后写入。");
			}
			if (params.action === "set_goal") {
				const goal = params.goal?.trim() ?? "";
				if (!goal) return fail("set_goal 需要非空的 goal");
				const res = await port.setLocalBoardGoal({ assignmentId, goal });
				if (res.error || !res.board) return fail(`更新私有小黑板目标失败：${res.error ?? "未知错误"}`);
				return {
					content: [
						{
							type: "text",
							text: `已更新私有小黑板目标（rev ${res.board.revision}）：${res.board.goal}${res.mirrorPath ? `\n镜像：${res.mirrorPath}` : ""}`,
						},
					],
					details: undefined,
				};
			}
			if (params.action === "clear") {
				const res = await port.clearLocalBoard({ assignmentId, kind: params.kind });
				if (res.error || !res.board) return fail(`清空私有小黑板失败：${res.error ?? "未知错误"}`);
				return {
					content: [
						{
							type: "text",
							text: `已清空${params.kind ? localBoardKindLabel(params.kind) : "全部条目"}（rev ${res.board.revision}）；当前 ${boardCountsText(res.board)}${res.mirrorPath ? `\n镜像：${res.mirrorPath}` : ""}`,
						},
					],
					details: undefined,
				};
			}
			if (params.items && params.items.length > 0) {
				const defaultOp: LocalBoardBatchInputItem["op"] =
					params.action === "remove" || params.action === "conclude" ? params.action : "upsert";
				const items: LocalBoardBatchInputItem[] = params.items.map((item) => {
					const op = item.op ?? defaultOp;
					const inheritedKind = op === "upsert" || op === "remove" ? params.kind : undefined;
					const itemKind = item.kind ?? inheritedKind;
					return {
						op,
						...(itemKind ? { kind: itemKind } : {}),
						key: item.key.trim(),
						...(item.content !== undefined ? { content: item.content.trim() } : {}),
						...(item.fact_key ? { factKey: item.fact_key.trim() } : {}),
						...(item.status ? { status: item.status } : {}),
						...(item.requires ? { requires: item.requires } : {}),
					};
				});
				let board: SentinelSwarmLocalBoard | undefined;
				let mirrorPath: string | null | undefined;
				let results: LocalBoardBatchItemResult[] = [];
				let evicted: LocalBoardEvictedItem[] = [];
				let appliedCount = 0;
				if (port.applyLocalBoardBatch) {
					const res = await port.applyLocalBoardBatch({ assignmentId, items });
					if (res.error || !res.board) return fail(`批量写入私有小黑板失败：${res.error ?? "未知错误"}`);
					board = res.board;
					mirrorPath = res.mirrorPath;
					results = res.results ?? [];
					evicted = res.evicted ?? [];
					appliedCount = res.applied ?? results.filter((item) => item.ok).length;
				} else if (
					port.upsertLocalBoardItems &&
					items.every((item) => (item.op ?? "upsert") === "upsert" && item.kind && item.content !== undefined)
				) {
					const plain = items.map((item) => ({
						kind: item.kind as SentinelSwarmLocalBoardItemKind,
						key: item.key,
						content: item.content as string,
						...(item.status ? { status: item.status } : {}),
						...(item.requires ? { requires: item.requires } : {}),
					}));
					const res = await port.upsertLocalBoardItems({ assignmentId, items: plain });
					if (res.error || !res.board) return fail(`批量写入私有小黑板失败：${res.error ?? "未知错误"}`);
					board = res.board;
					mirrorPath = res.mirrorPath;
					results = items.map((_, index) => ({ index, ok: true, op: "upsert" as const }));
					appliedCount = res.applied ?? items.length;
				} else {
					let lastRes: SwarmLocalBoardResult = {};
					for (const [index, item] of items.entries()) {
						const op = item.op ?? "upsert";
						try {
							if (op === "remove") {
								if (item.kind) {
									lastRes = await port.removeLocalBoardItem({ assignmentId, kind: item.kind, key: item.key });
								} else {
									// No item/top-level kind: remove the first matching key across kinds in deterministic order.
									let removed = false;
									let lastError: string | undefined;
									for (const candidateKind of LOCAL_BOARD_ITEM_KINDS) {
										const attempt = await port.removeLocalBoardItem({
											assignmentId,
											kind: candidateKind,
											key: item.key,
										});
										if (attempt.error) {
											lastError = attempt.error;
											continue;
										}
										lastRes = attempt;
										if (attempt.changed !== false) {
											removed = true;
											break;
										}
									}
									if (!removed) {
										throw new Error(
											lastError ??
												`remove 未找到 key「${item.key}」（无 kind 时按 fact/intent/dead_end/hint 顺序查找）；如需指定类型请传 kind（remove 需要 kind：fact|intent|dead_end|hint）`,
										);
									}
								}
							} else if (op === "conclude") {
								if (!item.content) throw new Error("conclude 需要非空 content");
								lastRes = await port.concludeLocalBoardIntent({
									assignmentId,
									intentKey: item.key,
									factKey: item.factKey,
									content: item.content,
								});
							} else {
								if (!item.kind)
									throw new Error("upsert 缺少 kind（fact|intent|dead_end|hint）：请在 item 或顶层 kind 指定");
								if (!item.content) throw new Error("upsert 需要非空 content");
								lastRes = await port.upsertLocalBoardItem({
									assignmentId,
									kind: item.kind,
									key: item.key,
									content: item.content,
									...(item.status ? { status: item.status } : {}),
									...(item.requires ? { requires: item.requires } : {}),
								});
							}
							if (lastRes.error) throw new Error(lastRes.error);
							results.push({
								index,
								ok: true,
								op,
								...(typeof lastRes.changed === "boolean" ? { changed: lastRes.changed } : {}),
							});
							if (!(op === "remove" && lastRes.changed === false)) appliedCount += 1;
						} catch (error) {
							results.push({
								index,
								ok: false,
								op,
								error: error instanceof Error ? error.message : String(error),
							});
						}
					}
					if (lastRes.board) {
						board = lastRes.board;
						mirrorPath = lastRes.mirrorPath;
					}
				}
				if (!board) return fail("批量写入私有小黑板失败：没有任何条目成功");
				const okCount = results.filter((item) => item.ok).length;
				const failed = results.filter((item) => !item.ok);
				if (appliedCount === 0) {
					const lines = [
						`批量写入私有小黑板失败：没有任何条目生效（已写入 0，跳过 ${failed.length}）（rev ${board.revision}）；当前 ${boardCountsText(board)}${mirrorPath ? `\n镜像：${mirrorPath}` : ""}`,
					];
					for (const item of failed) lines.push(`items[${item.index}]: ${item.error ?? "无效条目"}`);
					if (failed.length === 0) lines.push("所有条目均未产生变更（例如移除的 key 不存在）。");
					return fail(lines.join("\n"));
				}
				const lines = [
					`已写入 ${okCount}，跳过 ${failed.length}（rev ${board.revision}）；当前 ${boardCountsText(board)}${mirrorPath ? `\n镜像：${mirrorPath}` : ""}`,
				];
				for (const item of failed) lines.push(`items[${item.index}]: ${item.error ?? "无效条目"}`);
				if (evicted.length > 0) {
					lines.push(`淘汰 ${evicted.length} 条：${evicted.map((item) => `${item.kind}:${item.key}`).join("、")}`);
				}
				return {
					content: [{ type: "text", text: lines.join("\n") + (await openIntentHint(board)) }],
					details: undefined,
				};
			}
			const kind = params.kind;
			const key = params.key?.trim() ?? "";
			if (params.action === "conclude") {
				if (!key) return fail("conclude 需要要结案的 intent key");
				const content = params.content?.trim() ?? "";
				if (!content) return fail("conclude 需要非空 content（结案得到的事实）");
				if (content.length > LOCAL_BOARD_MAX_ITEM_CHARS) {
					return fail(
						`单条内容超过 ${LOCAL_BOARD_MAX_ITEM_CHARS} 字符上限（当前 ${content.length} 字符）。请把详细日志写入工作区文件，只在此记录简短结论与文件路径引用。`,
					);
				}
				const factKey = params.fact_key?.trim() || undefined;
				const res = await port.concludeLocalBoardIntent({
					assignmentId,
					intentKey: key,
					factKey,
					content,
				});
				if (res.error || !res.board) return fail(`结案私有小黑板意图失败：${res.error ?? "未知错误"}`);
				return {
					content: [
						{
							type: "text",
							text: `已结案意图 [intent:${key}] → 事实 [fact:${factKey ?? key}]（rev ${res.board.revision}）；当前 ${boardCountsText(res.board)}${res.mirrorPath ? `\n镜像：${res.mirrorPath}` : ""}${await openIntentHint(res.board)}`,
						},
					],
					details: undefined,
				};
			}
			if (!kind) {
				return fail(
					`${params.action} 需要 kind（fact|intent|dead_end|hint）；批量操作可用 items:[{op,kind,key,...}]`,
				);
			}
			if (!key) return fail(`${params.action} 需要非空 key`);
			if (params.action === "remove") {
				const res = await port.removeLocalBoardItem({ assignmentId, kind, key });
				if (res.error || !res.board) return fail(`删除私有小黑板条目失败：${res.error ?? "未知错误"}`);
				return {
					content: [
						{
							type: "text",
							text: `${res.changed === false ? "未找到该 key" : "已删除"} [${kind}:${key}]（rev ${res.board.revision}）；当前 ${boardCountsText(res.board)}${res.mirrorPath ? `\n镜像：${res.mirrorPath}` : ""}`,
						},
					],
					details: undefined,
				};
			}
			const content = params.content?.trim() ?? "";
			if (!content) return fail("upsert 需要非空 content");
			if (content.length > LOCAL_BOARD_MAX_ITEM_CHARS) {
				return fail(
					`单条内容超过 ${LOCAL_BOARD_MAX_ITEM_CHARS} 字符上限（当前 ${content.length} 字符）。请把详细日志写入工作区文件，只在此记录简短结论与文件路径引用。`,
				);
			}
			if (kind !== "intent" && (params.status !== undefined || params.requires !== undefined)) {
				return fail("status/requires 仅适用于 intent 类型的条目");
			}
			const res = await port.upsertLocalBoardItem({
				assignmentId,
				kind,
				key,
				content,
				...(params.status !== undefined ? { status: params.status } : {}),
				...(params.requires !== undefined ? { requires: params.requires } : {}),
			});
			if (res.error || !res.board) return fail(`写入私有小黑板失败：${res.error ?? "未知错误"}`);
			return {
				content: [
					{
						type: "text",
						text: `已写入 [${kind}:${key}]（rev ${res.board.revision}）；当前 ${boardCountsText(res.board)}${res.mirrorPath ? `\n镜像：${res.mirrorPath}` : ""}${await openIntentHint(res.board)}`,
					},
				],
				details: undefined,
			};
		},
	});
}

export function createSwarmExecutorTools(port: SwarmExecutorPort): ToolDefinition[] {
	const shared = createSharedBoardTools(port);
	const verifiersEnabled = port.verifiersEnabled !== false;
	const deriveAssignment = createSwarmDeriveTool(port, verifiersEnabled);
	const localBoardTool = port.localBoard ? [createLocalBoardTool(port.localBoard)] : [];

	const submitArtifact = defineTool({
		name: "swarm_submit_artifact",
		label: "Submit candidate artifact",
		description: verifiersEnabled
			? "Submit a versioned candidate artifact for your assignment. Submitting does not mark the finding verified—an independent verifier checks the evidence. Automatically posts to the blackboard and notifies the verifier or coordinator."
			: "Submit a versioned candidate artifact for your assignment. Independent verifiers are disabled for this run, so the coordinator checks the evidence instead. Automatically posts to the blackboard and notifies the coordinator.",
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
						text: `已提交候选成果 ${res.artifact.id}（v${res.artifact.version}），并发布到黑板 #${res.post?.seq ?? "?"}。请结束本轮等待${verifiersEnabled ? "复核反馈" : "协调者确认"}或新通知。`,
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

	return [...shared, submitArtifact, acquireLock, releaseLock, deriveAssignment, ...localBoardTool];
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
