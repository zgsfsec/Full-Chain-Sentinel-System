/**
 * The collaboration canvas: which cards the board becomes, in which lane and
 * column, and which lines join them. Everything here is a pure function of the
 * board, so the same board always lays out the same way and the layout is
 * tested without a browser.
 *
 * The board reads as three kinds of blocks on one grid:
 * - the workflow zone: each assignment in a row of its own, then every version
 *   with its reviews to the right, like a small flow chart;
 * - the outputs zone: findings submitted to the vulnerability hub and assets
 *   reported or tested by this run's members, wrapping into a few columns;
 * - a block of messages per member, the member card first and its posts
 *   wrapping into a few columns so nobody becomes one long strip.
 * A line into an artifact or a post is backed by a board post, so clicking it
 * can jump to that post in the feed.
 */

import type {
	SentinelAssetSummary,
	SentinelSwarmArtifact,
	SentinelSwarmAssetOutput,
	SentinelSwarmAssignment,
	SentinelSwarmMember,
	SentinelSwarmObject,
	SentinelSwarmPost,
	SentinelSwarmReview,
	SentinelSwarmReviewVerdict,
	SentinelVulnSummary,
} from "./types.ts";

/** The operator and the system post without being members; each gets its own lane. */
export const OPERATOR_LANE = "operator";
export const SYSTEM_LANE = "system";
/** The workflow zone is not a member lane, but carries a label and its column captions. */
export const WORK_ZONE = "work";
/** The outputs zone holds the run's findings and assets. */
export const OUTPUT_ZONE = "outputs";

export type SwarmCanvasCard =
	| { id: string; kind: "member"; laneId: string; seq: null; member: SentinelSwarmMember; text: string }
	| { id: string; kind: "post"; laneId: string; seq: number; post: SentinelSwarmPost; text: string }
	| { id: string; kind: "assignment"; laneId: string; seq: number; assignment: SentinelSwarmAssignment; text: string }
	| { id: string; kind: "artifact"; laneId: string; seq: number; artifact: SentinelSwarmArtifact; text: string }
	| { id: string; kind: "review"; laneId: string; seq: number; review: SentinelSwarmReview; text: string }
	| { id: string; kind: "vuln"; laneId: string; seq: number; vuln: SentinelVulnSummary; memberIds: readonly string[]; text: string }
	| { id: string; kind: "asset"; laneId: string; seq: number; asset: SentinelAssetSummary; memberIds: readonly string[]; text: string };

export type SwarmCanvasCardKind = SwarmCanvasCard["kind"];

/**
 * `artifact`: an assignment produced it. `review`: a version was reviewed.
 * `rework`: a failed review led to the next version. `derive`: an artifact or
 * review was the source of a derived assignment. `author`: a member owns or
 * wrote the card (an assignment, an artifact, a review, a finding, an asset,
 * or a post shown in another member's block, like a brief). `mention`: a post
 * names a member. `evidence`: an artifact cited a finding or asset.
 * `asset`: a finding is linked to an inventory asset.
 */
export type SwarmCanvasEdgeKind = "artifact" | "review" | "rework" | "derive" | "author" | "mention" | "evidence" | "asset";

export interface SwarmCanvasEdge {
	id: string;
	kind: SwarmCanvasEdgeKind;
	/** Card ids. */
	from: string;
	to: string;
	/** The board sequence the line appeared at; replay hides lines after its cursor. */
	seq: number;
	/** The post a click on the line jumps to. */
	postSeq: number | null;
	verdict: SentinelSwarmReviewVerdict | null;
	/** The member's role on an `author` line, so the line carries the member's colour. */
	role?: SwarmCanvasLaneRole;
}

export type SwarmCanvasLaneRole = "operator" | "coordinator" | "executor" | "verifier" | "system";

export interface SwarmCanvasLane {
	id: string;
	role: SwarmCanvasLaneRole;
	name: string;
}

export interface SwarmCanvasModel {
	lanes: SwarmCanvasLane[];
	cards: SwarmCanvasCard[];
	edges: SwarmCanvasEdge[];
	maxSeq: number;
}

export const memberCardId = (memberId: string): string => `member:${memberId}`;
export const postCardId = (seq: number): string => `post:${seq}`;
export const vulnCardId = (vulnId: string): string => `vuln:${vulnId}`;
export const assetCardId = (assetId: string): string => `asset:${assetId}`;

/** The board sequence a record belongs at: the latest post written by its timestamp. */
function boardSeqAt(posts: readonly SentinelSwarmPost[], timestamp: number): number {
	if (!Number.isFinite(timestamp)) return 0;
	let seq = 0;
	for (const post of posts) {
		if (post.createdAt <= timestamp && post.seq > seq) seq = post.seq;
	}
	return seq;
}

function recordTime(value: string | undefined): number {
	return typeof value === "string" ? Date.parse(value) : Number.NaN;
}

function roleOrder(role: SwarmCanvasLaneRole): number {
	switch (role) {
		case "operator":
			return 0;
		case "coordinator":
			return 1;
		case "executor":
			return 2;
		case "verifier":
			return 3;
		case "system":
			return 4;
	}
}

/** The lane a post is shown in: a brief in the lane of the member it describes, any other post in its author's. */
export function laneOfPost(post: SentinelSwarmPost): string {
	if (post.kind === "brief") {
		const described = post.mentions.flatMap((mention) => mention.memberIds)[0];
		if (described) return described;
	}
	if (post.authorMemberId) return post.authorMemberId;
	return post.authorRole === "operator" ? OPERATOR_LANE : post.authorRole === "system" ? SYSTEM_LANE : "";
}

/** A lane per member in role order, plus the operator and the system when either has posted. */
export function buildSwarmCanvasLanes(
	members: readonly SentinelSwarmMember[],
	posts: readonly SentinelSwarmPost[],
): SwarmCanvasLane[] {
	const lanes: SwarmCanvasLane[] = members
		.slice()
		.sort((left, right) => roleOrder(left.role) - roleOrder(right.role) || left.createdAt - right.createdAt)
		.map((member) => ({ id: member.id, role: member.role, name: member.name }));
	const laneIds = new Set(lanes.map((lane) => lane.id));
	for (const post of posts) {
		const laneId = laneOfPost(post);
		if (laneIds.has(laneId)) continue;
		if (laneId !== OPERATOR_LANE && laneId !== SYSTEM_LANE) continue;
		laneIds.add(laneId);
		lanes.push({ id: laneId, role: laneId, name: laneId });
	}
	return lanes.sort((left, right) => roleOrder(left.role) - roleOrder(right.role));
}

/** The text the search box matches against: words only, no ids and no markup. */
export function canvasSearchText(...parts: Array<string | null | undefined>): string {
	return parts.filter((part): part is string => typeof part === "string").join("\n");
}

export function buildSwarmCanvas(
	members: readonly SentinelSwarmMember[],
	posts: readonly SentinelSwarmPost[],
	assignments: readonly SentinelSwarmAssignment[],
	artifacts: readonly SentinelSwarmArtifact[],
	reviews: readonly SentinelSwarmReview[],
	objects: readonly SentinelSwarmObject[] = [],
	vulns: readonly SentinelVulnSummary[] = [],
	assets: readonly SentinelSwarmAssetOutput[] = [],
): SwarmCanvasModel {
	const lanes = buildSwarmCanvasLanes(members, posts);
	const objectById = new Map(objects.map((object) => [object.id, object]));
	const cards: SwarmCanvasCard[] = [];
	for (const member of members) {
		cards.push({
			id: memberCardId(member.id),
			kind: "member",
			laneId: member.id,
			seq: null,
			member,
			text: canvasSearchText(member.name, member.groupName ?? undefined, member.stateDetail ?? undefined),
		});
	}
	// A post that stands for an entity (an assignment, an artifact, a review) has no
	// card of its own: the entity's card is its card. A missing entity falls back
	// to the post, so nothing on the board is ever dropped from the canvas.
	const represented = new Set(
		posts.flatMap((post) => {
			const kept =
				(post.kind === "assignment" && assignments.some((item) => item.id === post.assignmentId)) ||
				(post.kind === "artifact" && artifacts.some((item) => item.id === post.artifactId)) ||
				(post.kind === "review" && reviews.some((item) => item.id === post.reviewId));
			return kept ? [post.id] : [];
		}),
	);
	const seqOf = (predicate: (post: SentinelSwarmPost) => boolean): number => posts.find(predicate)?.seq ?? 0;
	for (const assignment of assignments) {
		const object = assignment.objectId ? objectById.get(assignment.objectId) : undefined;
		cards.push({
			id: `assignment:${assignment.id}`,
			kind: "assignment",
			laneId: assignment.ownerMemberId,
			seq: seqOf((post) => post.kind === "assignment" && post.assignmentId === assignment.id) || assignment.seq,
			assignment,
			text: canvasSearchText(
				assignment.title,
				assignment.target ?? undefined,
				assignment.verifierName ?? undefined,
				assignment.kind,
				object?.label,
			),
		});
	}
	// An artifact and a review sit in the lane of the assignment they belong to,
	// whoever wrote them: the lane reads as that assignment's history.
	const ownerOf = (assignmentId: string, fallback: string): string =>
		assignments.find((item) => item.id === assignmentId)?.ownerMemberId ?? fallback;
	for (const artifact of artifacts) {
		const assignment = assignments.find((item) => item.id === artifact.assignmentId);
		const object = assignment?.objectId ? objectById.get(assignment.objectId) : undefined;
		cards.push({
			id: `artifact:${artifact.id}`,
			kind: "artifact",
			laneId: ownerOf(artifact.assignmentId, artifact.authorMemberId),
			seq: seqOf((post) => post.artifactId === artifact.id),
			artifact,
			text: canvasSearchText(artifact.summary, artifact.authorName, artifact.kind, object?.label),
		});
	}
	for (const review of reviews) {
		cards.push({
			id: `review:${review.id}`,
			kind: "review",
			laneId: ownerOf(review.assignmentId, review.verifierMemberId),
			seq: seqOf((post) => post.reviewId === review.id),
			review,
			text: canvasSearchText(review.summary, review.verifierName),
		});
	}
	const memberOnCanvas = new Set(members.map((member) => member.id));
	for (const vuln of vulns) {
		const memberIds = vuln.taskId && memberOnCanvas.has(vuln.taskId) ? [vuln.taskId] : [];
		cards.push({
			id: vulnCardId(vuln.id),
			kind: "vuln",
			laneId: memberIds[0] ?? "",
			seq: boardSeqAt(posts, recordTime(vuln.createdAt)),
			vuln,
			memberIds,
			text: canvasSearchText(
				vuln.label,
				vuln.title,
				vuln.target,
				vuln.category,
				vuln.severity,
				vuln.status,
				vuln.source,
			),
		});
	}
	for (const output of assets) {
		const { asset } = output;
		const memberIds = [...new Set(output.memberIds)].filter((memberId) => memberOnCanvas.has(memberId));
		cards.push({
			id: assetCardId(asset.id),
			kind: "asset",
			laneId: memberIds[0] ?? "",
			seq: boardSeqAt(posts, recordTime(asset.firstSeenAt || asset.createdAt)),
			asset,
			memberIds,
			text: canvasSearchText(
				asset.label,
				asset.name,
				asset.host,
				asset.title,
				asset.kind,
				asset.status,
				asset.lastOutcome,
				asset.source,
				...asset.tags,
			),
		});
	}
	for (const post of posts) {
		if (represented.has(post.id)) continue;
		cards.push({
			id: postCardId(post.seq),
			kind: "post",
			laneId: laneOfPost(post),
			seq: post.seq,
			post,
			text: canvasSearchText(post.authorName, post.body),
		});
	}
	const cardIds = new Set(cards.map((card) => card.id));
	const edges: SwarmCanvasEdge[] = [];
	const edgeIds = new Set<string>();
	const add = (edge: SwarmCanvasEdge): void => {
		if (!cardIds.has(edge.from) || !cardIds.has(edge.to) || edgeIds.has(edge.id)) return;
		edgeIds.add(edge.id);
		edges.push(edge);
	};
	const seqAndPost = (postId: string | undefined): { seq: number; postSeq: number | null } => {
		const post = posts.find((item) => item.id === postId);
		return { seq: post?.seq ?? 0, postSeq: post?.seq ?? null };
	};
	// Assignments → artifacts → reviews, per assignment and in version order.
	for (const assignment of assignments) {
		const versions = artifacts
			.filter((artifact) => artifact.assignmentId === assignment.id)
			.sort((left, right) => left.version - right.version);
		for (const [index, artifact] of versions.entries()) {
			const artifactSeq = seqAndPost(posts.find((post) => post.artifactId === artifact.id)?.id);
			add({
				id: `artifact:${artifact.id}`,
				kind: "artifact",
				from: `assignment:${assignment.id}`,
				to: `artifact:${artifact.id}`,
				...artifactSeq,
				verdict: null,
			});
			const artifactReviews = reviews
				.filter((review) => review.artifactId === artifact.id)
				.sort((left, right) => left.createdAt - right.createdAt);
			for (const review of artifactReviews) {
				add({
					id: `review:${review.id}`,
					kind: "review",
					from: `artifact:${artifact.id}`,
					to: `review:${review.id}`,
					...seqAndPost(posts.find((post) => post.reviewId === review.id)?.id),
					verdict: review.verdict,
				});
			}
			// The previous version was sent back, and this version is the answer to it.
			const previous = versions[index - 1];
			if (previous) {
				const sentBack = reviews
					.filter((review) => review.artifactId === previous.id)
					.sort((left, right) => left.createdAt - right.createdAt)
					.at(-1);
				if (sentBack && sentBack.verdict !== "approved") {
					add({
						id: `rework:${sentBack.id}`,
						kind: "rework",
						from: `review:${sentBack.id}`,
						to: `artifact:${artifact.id}`,
						...artifactSeq,
						verdict: sentBack.verdict,
					});
				}
			}
		}
	}
	// A derived assignment follows the artifact version or review it came from.
	for (const assignment of assignments) {
		const sourceId =
			assignment.sourceArtifactId !== null && artifacts.some((item) => item.id === assignment.sourceArtifactId)
				? `artifact:${assignment.sourceArtifactId}`
				: assignment.sourceReviewId !== null && reviews.some((item) => item.id === assignment.sourceReviewId)
					? `review:${assignment.sourceReviewId}`
					: null;
		if (!sourceId) continue;
		const post = posts.find((item) => item.kind === "assignment" && item.assignmentId === assignment.id);
		add({
			id: `derive:${assignment.id}`,
			kind: "derive",
			from: sourceId,
			to: `assignment:${assignment.id}`,
			seq: post?.seq ?? assignment.seq,
			postSeq: post?.seq ?? null,
			verdict: null,
		});
	}
	// A member's cards: what they own or wrote. A card in the member's own
	// block is held to them by the block itself, so only the cards that sit
	// somewhere else — the workflow cards and posts shown in another member's
	// block (a brief, a steering note) — get a line.
	const memberRoles = new Map(members.map((member) => [member.id, member.role]));
	const addAuthor = (memberId: string, card: SwarmCanvasCard): void => {
		const role = memberRoles.get(memberId);
		if (!role) return;
		const output = card.kind === "vuln" || card.kind === "asset";
		add({
			id: output ? `author:${card.id}:${memberId}` : `author:${card.id}`,
			kind: "author",
			from: memberCardId(memberId),
			to: card.id,
			seq: card.seq ?? 0,
			postSeq: output ? null : card.seq,
			verdict: null,
			role,
		});
	};
	for (const card of cards) {
		if (card.kind === "assignment") addAuthor(card.assignment.ownerMemberId, card);
		else if (card.kind === "artifact") addAuthor(card.artifact.authorMemberId, card);
		else if (card.kind === "review") addAuthor(card.review.verifierMemberId, card);
		else if (card.kind === "vuln" || card.kind === "asset") {
			for (const memberId of card.memberIds) addAuthor(memberId, card);
		} else if (card.kind === "post" && card.post.authorMemberId && card.laneId !== card.post.authorMemberId) {
			addAuthor(card.post.authorMemberId, card);
		}
	}
	// Artifacts → the findings and assets their evidence references name. The
	// references are typed by the model, so matching is by id or label and a
	// reference that names no record on the canvas draws nothing.
	const vulnCardByRef = new Map<string, string>();
	for (const vuln of vulns) {
		const cardId = vulnCardId(vuln.id);
		if (!cardIds.has(cardId)) continue;
		for (const text of [vuln.id, vuln.label]) {
			const key = text.trim().toLowerCase();
			if (key && !vulnCardByRef.has(key)) vulnCardByRef.set(key, cardId);
		}
	}
	const assetCardByRef = new Map<string, string>();
	for (const output of assets) {
		const cardId = assetCardId(output.asset.id);
		if (!cardIds.has(cardId)) continue;
		for (const text of [output.asset.id, output.asset.label, output.asset.name, output.asset.host]) {
			const key = text.trim().toLowerCase();
			if (key && !assetCardByRef.has(key)) assetCardByRef.set(key, cardId);
		}
	}
	for (const artifact of artifacts) {
		const from = `artifact:${artifact.id}`;
		if (!cardIds.has(from)) continue;
		const post = posts.find((item) => item.artifactId === artifact.id);
		for (const ref of artifact.evidenceRefs) {
			const key = ref.ref.trim().toLowerCase();
			if (!key) continue;
			const target = ref.kind === "vuln" ? vulnCardByRef.get(key) : ref.kind === "asset" ? assetCardByRef.get(key) : undefined;
			if (!target) continue;
			add({
				id: `evidence:${from}:${target}`,
				kind: "evidence",
				from,
				to: target,
				seq: post?.seq ?? 0,
				postSeq: post?.seq ?? null,
				verdict: null,
			});
		}
	}
	// A finding linked to an inventory asset points at the asset's card.
	for (const vuln of vulns) {
		if (!vuln.assetId) continue;
		const from = vulnCardId(vuln.id);
		const to = assetCardId(vuln.assetId);
		if (!cardIds.has(from) || !cardIds.has(to)) continue;
		add({
			id: `link:${from}:${to}`,
			kind: "asset",
			from,
			to,
			seq: boardSeqAt(posts, recordTime(vuln.createdAt)),
			postSeq: null,
			verdict: null,
		});
	}
	// Posts → the members they name.
	for (const card of cards) {
		if (card.kind !== "post") continue;
		const mentioned = new Set(card.post.mentions.flatMap((mention) => mention.memberIds));
		for (const memberId of mentioned) {
			add({
				id: `mention:${card.post.id}:${memberId}`,
				kind: "mention",
				from: card.id,
				to: memberCardId(memberId),
				seq: card.seq,
				postSeq: card.seq,
				verdict: null,
			});
		}
	}
	return { lanes, cards, edges, maxSeq: posts.reduce((max, post) => Math.max(max, post.seq), 0) };
}

/* ---------- Layout ---------- */

/** Every card is the same width, like the Swarm board; height follows what the card holds. */
export const CARD_WIDTH = 208;
const COLUMN_STEP = 248;
const ROW_GAP = 20;
const ROW_HEIGHT: Record<SwarmCanvasCardKind, number> = {
	member: 128,
	post: 118,
	assignment: 114,
	artifact: 112,
	review: 112,
	vuln: 112,
	asset: 112,
};
/** The strip over a block holding its label. */
const ZONE_HEAD = 26;
/** The caption row of the workflow zone, under its label. */
const WORK_COL_HEAD = 22;
/** Space between two assignment rows of the workflow zone. */
const WORK_ROW_GAP = 24;
/** Space between two blocks. */
const BLOCK_GAP = 30;
const MARGIN = 30;
const MAX_BLOCK_COLS = 6;
/** How many rows a member's block is allowed before it asks for another column. */
const BLOCK_ROWS = [4, 5, 6, 8];
const MAX_BOARD_COLS = 32;
/** The free canvas area the board is laid out to fill as large as possible: a 1600x1000 window with the team panel open and the toolbars in place. */
const REFERENCE_AREA = { w: 1214, h: 759 };

export interface SwarmCanvasSize {
	w: number;
	h: number;
}

export interface SwarmCanvasNode {
	id: string;
	x: number;
	y: number;
	w: number;
	h: number;
}

export interface SwarmCanvasColumnHead {
	label: string;
	x: number;
	y: number;
}

/** A block on the board: the workflow zone, the outputs zone, or one member's card and messages. */
export interface SwarmCanvasZone {
	id: string;
	kind: "work" | "outputs" | "lane";
	/** The role of the member a lane block belongs to; null for the workflow and outputs zones. */
	role: SwarmCanvasLaneRole | null;
	x: number;
	y: number;
	w: number;
	h: number;
	/** Column captions; only the workflow zone has them. */
	columns: SwarmCanvasColumnHead[];
}

export interface SwarmCanvasPath {
	id: string;
	kind: SwarmCanvasEdgeKind;
	/** Card ids of both ends, for highlighting. */
	from: string;
	to: string;
	seq: number;
	postSeq: number | null;
	verdict: SentinelSwarmReviewVerdict | null;
	role?: SwarmCanvasLaneRole;
	d: string;
}

export interface SwarmCanvasLayout {
	nodes: Record<string, SwarmCanvasNode>;
	paths: SwarmCanvasPath[];
	zones: SwarmCanvasZone[];
	width: number;
	height: number;
}

/** How far a card has been dragged from its laid-out place, in board units. */
export interface SwarmCanvasOffset {
	dx: number;
	dy: number;
}

type HeightOf = (card: SwarmCanvasCard) => number;
type AssignmentCard = Extract<SwarmCanvasCard, { kind: "assignment" }>;
type ArtifactCard = Extract<SwarmCanvasCard, { kind: "artifact" }>;
type ReviewCard = Extract<SwarmCanvasCard, { kind: "review" }>;

interface WorkVersion {
	artifact: ArtifactCard | null;
	reviews: ReviewCard[];
}

interface WorkRow {
	assignment: AssignmentCard | null;
	versions: WorkVersion[];
}

interface LocalCard {
	x: number;
	y: number;
	h: number;
}

interface BlockSpec {
	id: string;
	kind: "work" | "outputs" | "lane";
	cols: number;
	width: number;
	height: number;
	/** Card positions relative to the block's top-left corner. */
	local: Map<string, LocalCard>;
	/** Column captions relative to the block's top-left corner. */
	columns: Array<{ label: string; x: number; y: number }>;
}

/**
 * The workflow zone: one row per assignment reading 分工 → 成果 v1 → 复核 →
 * 成果 v2 → …, with a caption over every column. Reviews of one version stack
 * under each other and push the next assignment row down.
 */
function buildWorkBlock(cards: SwarmCanvasCard[], heightOf: HeightOf): BlockSpec | null {
	const assignments = cards
		.filter((card): card is AssignmentCard => card.kind === "assignment")
		.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0) || a.id.localeCompare(b.id));
	const artifacts = cards
		.filter((card): card is ArtifactCard => card.kind === "artifact")
		.sort((a, b) => a.artifact.version - b.artifact.version || a.artifact.createdAt - b.artifact.createdAt || a.id.localeCompare(b.id));
	const reviews = cards
		.filter((card): card is ReviewCard => card.kind === "review")
		.sort((a, b) => a.review.createdAt - b.review.createdAt || a.id.localeCompare(b.id));
	if (assignments.length === 0 && artifacts.length === 0 && reviews.length === 0) return null;

	const versionsOf = new Map<string, ArtifactCard[]>();
	for (const artifact of artifacts) {
		const list = versionsOf.get(artifact.artifact.assignmentId) ?? [];
		list.push(artifact);
		versionsOf.set(artifact.artifact.assignmentId, list);
	}
	const reviewsOf = new Map<string, ReviewCard[]>();
	for (const review of reviews) {
		const list = reviewsOf.get(review.review.artifactId) ?? [];
		list.push(review);
		reviewsOf.set(review.review.artifactId, list);
	}
	const used = new Set<string>();
	const versionsFor = (list: ArtifactCard[] | undefined): WorkVersion[] => {
		const versions: WorkVersion[] = [];
		for (const artifact of list ?? []) {
			const attached = reviewsOf.get(artifact.artifact.id) ?? [];
			for (const review of attached) used.add(review.id);
			used.add(artifact.id);
			versions.push({ artifact, reviews: attached });
		}
		return versions;
	};
	const rows: WorkRow[] = [];
	const assignmentIds = new Set(assignments.map((card) => card.assignment.id));
	for (const assignment of assignments) {
		used.add(assignment.id);
		rows.push({ assignment, versions: versionsFor(versionsOf.get(assignment.assignment.id)) });
	}
	for (const [assignmentId, list] of versionsOf) {
		if (assignmentIds.has(assignmentId)) continue;
		rows.push({ assignment: null, versions: versionsFor(list) });
	}
	// A review whose artifact is gone still gets a place: with its assignment, or on its own.
	for (const review of reviews) {
		if (used.has(review.id)) continue;
		used.add(review.id);
		const row = rows.find((item) => item.assignment?.assignment.id === review.review.assignmentId);
		if (row) row.versions.push({ artifact: null, reviews: [review] });
		else rows.push({ assignment: null, versions: [{ artifact: null, reviews: [review] }] });
	}

	const assignmentColumn = assignments.length > 0 ? 1 : 0;
	const versionSlots = rows.reduce((max, row) => Math.max(max, row.versions.length), 0);
	const cols = Math.max(1, assignmentColumn + 2 * versionSlots);
	const columns: Array<{ label: string; x: number; y: number }> = [];
	if (assignmentColumn === 1) columns.push({ label: "分工", x: 0, y: ZONE_HEAD });
	for (let slot = 0; slot < versionSlots; slot++) {
		columns.push({ label: `成果 v${slot + 1}`, x: (assignmentColumn + 2 * slot) * COLUMN_STEP, y: ZONE_HEAD });
		columns.push({ label: "复核", x: (assignmentColumn + 2 * slot + 1) * COLUMN_STEP, y: ZONE_HEAD });
	}

	const local = new Map<string, LocalCard>();
	const put = (card: SwarmCanvasCard, column: number, y: number): number => {
		const h = heightOf(card);
		local.set(card.id, { x: column * COLUMN_STEP, y, h });
		return h;
	};
	let cursor = ZONE_HEAD + WORK_COL_HEAD;
	for (const row of rows) {
		let rowHeight = 0;
		if (row.assignment) rowHeight = Math.max(rowHeight, put(row.assignment, 0, cursor));
		for (const [slot, version] of row.versions.entries()) {
			const artifactColumn = assignmentColumn + 2 * slot;
			if (version.artifact) rowHeight = Math.max(rowHeight, put(version.artifact, artifactColumn, cursor));
			let reviewY = cursor;
			let reviewHeight = 0;
			for (const review of version.reviews) {
				put(review, artifactColumn + 1, reviewY);
				const h = heightOf(review);
				reviewY += h + ROW_GAP;
				reviewHeight = Math.max(reviewHeight, reviewY - cursor - ROW_GAP);
			}
			rowHeight = Math.max(rowHeight, reviewHeight);
		}
		cursor += rowHeight + WORK_ROW_GAP;
	}
	return {
		id: WORK_ZONE,
		kind: "work",
		cols,
		width: cols * COLUMN_STEP - (COLUMN_STEP - CARD_WIDTH),
		height: cursor - WORK_ROW_GAP,
		local,
		columns,
	};
}

/** One member's block: its card first, then its posts reading left to right, wrapping into rows. */
function buildLaneBlock(laneId: string, cards: SwarmCanvasCard[], heightOf: HeightOf, maxRows: number): BlockSpec {
	const ordered = cards.slice().sort((a, b) => {
		const left = a.kind === "member" ? -1 : (a.seq ?? 0);
		const right = b.kind === "member" ? -1 : (b.seq ?? 0);
		return left - right || a.id.localeCompare(b.id);
	});
	const total = ordered.length;
	const cols = total <= 1 ? 1 : Math.min(MAX_BLOCK_COLS, Math.max(2, Math.ceil(total / maxRows)));
	const local = new Map<string, LocalCard>();
	let cursor = ZONE_HEAD;
	for (let start = 0; start < total; start += cols) {
		const row = ordered.slice(start, start + cols);
		let rowHeight = 0;
		for (const [offset, card] of row.entries()) {
			const h = heightOf(card);
			local.set(card.id, { x: offset * COLUMN_STEP, y: cursor, h });
			rowHeight = Math.max(rowHeight, h);
		}
		cursor += rowHeight + ROW_GAP;
	}
	return {
		id: laneId,
		kind: "lane",
		cols,
		width: cols * COLUMN_STEP - (COLUMN_STEP - CARD_WIDTH),
		height: cursor - ROW_GAP,
		local,
		columns: [],
	};
}

/** The outputs zone: findings first, then assets, wrapping into rows like a member block. */
function buildOutputsBlock(cards: SwarmCanvasCard[], heightOf: HeightOf, maxRows: number): BlockSpec {
	const ordered = cards.slice().sort((a, b) => {
		const kind = (card: SwarmCanvasCard) => (card.kind === "vuln" ? 0 : 1);
		return kind(a) - kind(b) || (a.seq ?? 0) - (b.seq ?? 0) || a.id.localeCompare(b.id);
	});
	const total = ordered.length;
	const cols = total <= 1 ? 1 : Math.min(MAX_BLOCK_COLS, Math.max(2, Math.ceil(total / maxRows)));
	const local = new Map<string, LocalCard>();
	let cursor = ZONE_HEAD;
	for (let start = 0; start < total; start += cols) {
		const row = ordered.slice(start, start + cols);
		let rowHeight = 0;
		for (const [offset, card] of row.entries()) {
			const h = heightOf(card);
			local.set(card.id, { x: offset * COLUMN_STEP, y: cursor, h });
			rowHeight = Math.max(rowHeight, h);
		}
		cursor += rowHeight + ROW_GAP;
	}
	return {
		id: OUTPUT_ZONE,
		kind: "outputs",
		cols,
		width: cols * COLUMN_STEP - (COLUMN_STEP - CARD_WIDTH),
		height: cursor - ROW_GAP,
		local,
		columns: [],
	};
}

interface Placement {
	block: BlockSpec;
	col: number;
	y: number;
}

/**
 * Lays the blocks out like shelves, left to right in order, starting a new row
 * when the next block does not fit on the current one. Blocks in a row share
 * their top edge, so the board reads as tidy rows instead of a staggered skyline.
 * A block never splits across rows.
 */
function packBlocks(blocks: BlockSpec[], columns: number): { placements: Placement[]; usedCols: number; bottom: number } | null {
	const placements: Placement[] = [];
	let col = 0;
	let y = 0;
	let rowHeight = 0;
	let usedCols = 0;
	let bottom = 0;
	for (const block of blocks) {
		if (block.cols > columns) return null;
		if (col > 0 && col + block.cols > columns) {
			y += rowHeight + BLOCK_GAP;
			col = 0;
			rowHeight = 0;
		}
		placements.push({ block, col, y });
		col += block.cols;
		usedCols = Math.max(usedCols, col);
		rowHeight = Math.max(rowHeight, block.height);
		bottom = Math.max(bottom, y + block.height);
	}
	return { placements, usedCols, bottom };
}

/**
 * Places every visible card. `visible` decides by board sequence whether a card
 * is on the canvas (the replay cursor); member cards are always shown. `sizes`
 * are the measured heights of cards; a card not measured yet gets its default.
 *
 * The workflow zone comes first, then the outputs zone when there are findings
 * or assets, then one block per lane in role order. The grid width and the wrap
 * width of the blocks are tried over a small set of choices, and the one that
 * shows the whole board largest in a typical canvas wins, so a board is never
 * one long column or one long row.
 */
export function layoutSwarmCanvas(
	model: SwarmCanvasModel,
	sizes: Record<string, SwarmCanvasSize | undefined>,
	visible: (seq: number | null) => boolean,
): SwarmCanvasLayout {
	const heightOf: HeightOf = (card) => sizes[card.id]?.h ?? ROW_HEIGHT[card.kind];
	const workCards = model.cards.filter(
		(card) => (card.kind === "assignment" || card.kind === "artifact" || card.kind === "review") && visible(card.seq),
	);
	const outputCards = model.cards.filter((card) => (card.kind === "vuln" || card.kind === "asset") && visible(card.seq));
	const messageCards = model.cards.filter((card) => (card.kind === "member" || card.kind === "post") && visible(card.seq));
	const byLane = new Map<string, SwarmCanvasCard[]>();
	for (const card of messageCards) {
		const list = byLane.get(card.laneId) ?? [];
		list.push(card);
		byLane.set(card.laneId, list);
	}
	const laneIds = [
		...model.lanes.map((lane) => lane.id),
		...[...byLane.keys()].filter((id) => !model.lanes.some((lane) => lane.id === id)),
	].filter((id, index, all) => all.indexOf(id) === index && (byLane.get(id)?.length ?? 0) > 0);
	const workBlock = buildWorkBlock(workCards, heightOf);
	const fixed = workBlock ? [workBlock] : [];

	let best: { scale: number; placements: Placement[]; usedCols: number; bottom: number } | null = null;
	for (const maxRows of BLOCK_ROWS) {
		const blocks = [
			...fixed,
			...(outputCards.length > 0 ? [buildOutputsBlock(outputCards, heightOf, maxRows)] : []),
			...laneIds.map((id) => buildLaneBlock(id, byLane.get(id) ?? [], heightOf, maxRows)),
		];
		if (blocks.length === 0) continue;
		const minCols = Math.max(...blocks.map((block) => block.cols));
		const totalCols = blocks.reduce((sum, block) => sum + block.cols, 0);
		const maxCols = Math.min(totalCols, Math.max(MAX_BOARD_COLS, minCols));
		for (let columns = minCols; columns <= maxCols; columns++) {
			const packed = packBlocks(blocks, columns);
			if (!packed) continue;
			const width = MARGIN * 2 + packed.usedCols * COLUMN_STEP - (COLUMN_STEP - CARD_WIDTH);
			const height = MARGIN * 2 + packed.bottom;
			const scale = Math.min(REFERENCE_AREA.w / width, REFERENCE_AREA.h / height);
			if (!best || scale > best.scale + 1e-9) {
				best = { scale, placements: packed.placements, usedCols: packed.usedCols, bottom: packed.bottom };
			}
		}
	}
	if (!best) return { nodes: {}, paths: [], zones: [], width: MARGIN * 2, height: MARGIN * 2 };

	const nodes: Record<string, SwarmCanvasNode> = {};
	const zones: SwarmCanvasZone[] = [];
	const laneRole = new Map(model.lanes.map((lane) => [lane.id, lane.role]));
	for (const placement of best.placements) {
		const { block, col, y } = placement;
		const originX = MARGIN + col * COLUMN_STEP;
		const originY = MARGIN + y;
		for (const [id, point] of block.local) {
			nodes[id] = { id, x: originX + point.x, y: originY + point.y, w: CARD_WIDTH, h: point.h };
		}
		zones.push({
			id: block.id,
			kind: block.kind,
			role: block.kind === "lane" ? (laneRole.get(block.id) ?? null) : null,
			x: originX,
			y: originY,
			w: block.width,
			h: block.height,
			columns: block.columns.map((column) => ({ label: column.label, x: originX + column.x, y: originY + column.y })),
		});
	}

	// Every line joins two card borders, curving between them and ending in an
	// arrow at the card it points at. Two cards side by side are joined on their
	// facing sides; two cards one above the other on their top and bottom; the
	// nearer side wins when both apply, so a short link stays short.
	const paths: SwarmCanvasPath[] = [];
	for (const edge of model.edges) {
		if (!visible(edge.seq)) continue;
		const from = nodes[edge.from];
		const to = nodes[edge.to];
		if (!from || !to) continue;
		paths.push({ ...edge, d: routeSwarmCanvasEdge(from, to) });
	}
	return {
		nodes,
		paths,
		zones,
		width: MARGIN * 2 + best.usedCols * COLUMN_STEP - (COLUMN_STEP - CARD_WIDTH),
		height: MARGIN * 2 + best.bottom,
	};
}

/**
 * The curve from one card border to another, ending in an arrow at the card
 * the line points at. Two cards side by side are joined on their facing sides;
 * two cards one above the other on their top and bottom; the nearer side wins
 * when both apply, so a short link stays short. The drag handler calls this
 * every frame to keep a moved card's lines attached to it.
 */
export function routeSwarmCanvasEdge(from: SwarmCanvasNode, to: SwarmCanvasNode): string {
	const fcx = from.x + from.w / 2;
	const fcy = from.y + from.h / 2;
	const tcx = to.x + to.w / 2;
	const tcy = to.y + to.h / 2;
	const right = to.x - (from.x + from.w);
	const left = from.x - (to.x + to.w);
	const below = to.y - (from.y + from.h);
	const above = from.y - (to.y + to.h);
	const xGap = right >= 0 ? right : left >= 0 ? left : null;
	const yGap = below >= 0 ? below : above >= 0 ? above : null;
	if (xGap !== null && (yGap === null || xGap <= yGap)) {
		const forward = right >= 0;
		const x1 = forward ? from.x + from.w + 2 : from.x - 2;
		const x2 = forward ? to.x - 4 : to.x + to.w + 4;
		const mx = (x1 + x2) / 2;
		return `M ${x1} ${fcy} C ${mx} ${fcy}, ${mx} ${tcy}, ${x2} ${tcy}`;
	}
	if (yGap !== null) {
		const down = below >= 0;
		const y1 = down ? from.y + from.h + 2 : from.y - 2;
		const y2 = down ? to.y - 4 : to.y + to.h + 4;
		const my = (y1 + y2) / 2;
		return `M ${fcx} ${y1} C ${fcx} ${my}, ${tcx} ${my}, ${tcx} ${y2}`;
	}
	const mx = (fcx + tcx) / 2;
	return `M ${fcx} ${fcy} C ${mx} ${fcy}, ${mx} ${tcy}, ${tcx} ${tcy}`;
}

/**
 * The block around one member's cards, in the same shape `layoutSwarmCanvas`
 * gives a zone: the top-left of its first card, and the height including the
 * label strip over the cards.
 */
export function fitSwarmCanvasZone(cards: ReadonlyArray<Pick<SwarmCanvasNode, "x" | "y" | "w" | "h">>): { x: number; y: number; w: number; h: number } | null {
	if (cards.length === 0) return null;
	let minX = Number.POSITIVE_INFINITY;
	let minY = Number.POSITIVE_INFINITY;
	let maxX = Number.NEGATIVE_INFINITY;
	let maxY = Number.NEGATIVE_INFINITY;
	for (const card of cards) {
		minX = Math.min(minX, card.x);
		minY = Math.min(minY, card.y);
		maxX = Math.max(maxX, card.x + card.w);
		maxY = Math.max(maxY, card.y + card.h);
	}
	return { x: minX, y: minY - ZONE_HEAD, w: maxX - minX, h: maxY - minY + ZONE_HEAD };
}

/**
 * The board after cards have been dragged: every card sits at its laid-out
 * place plus its offset, every line is routed again between the cards' new
 * borders, and each member's block grows, shrinks or moves to keep its cards
 * inside it. The workflow zone keeps its panel and captions as laid out. With
 * no offsets at all the layout comes back unchanged.
 */
export function offsetSwarmCanvasLayout(
	layout: SwarmCanvasLayout,
	model: SwarmCanvasModel,
	offsets: Readonly<Record<string, SwarmCanvasOffset | undefined>>,
): SwarmCanvasLayout {
	const nodes: Record<string, SwarmCanvasNode> = {};
	let moved = false;
	for (const [id, node] of Object.entries(layout.nodes)) {
		const offset = offsets[id];
		if (!offset || (offset.dx === 0 && offset.dy === 0)) {
			nodes[id] = node;
			continue;
		}
		moved = true;
		nodes[id] = { ...node, x: node.x + offset.dx, y: node.y + offset.dy };
	}
	if (!moved) return layout;
	const paths = layout.paths.map((path) => {
		const from = nodes[path.from];
		const to = nodes[path.to];
		if (!from || !to) return path;
		const d = routeSwarmCanvasEdge(from, to);
		return d === path.d ? path : { ...path, d };
	});
	const laneCards = new Map<string, SwarmCanvasNode[]>();
	for (const card of model.cards) {
		if (card.kind !== "member" && card.kind !== "post") continue;
		const node = nodes[card.id];
		if (!node) continue;
		const list = laneCards.get(card.laneId) ?? [];
		list.push(node);
		laneCards.set(card.laneId, list);
	}
	const zones = layout.zones.map((zone) => {
		if (zone.kind !== "lane") return zone;
		const fitted = fitSwarmCanvasZone(laneCards.get(zone.id) ?? []);
		if (!fitted) return zone;
		return { ...zone, ...fitted };
	});
	return { ...layout, nodes, paths, zones };
}

/** The view that shows a whole bounds inside a viewport, never larger than `max`. */
export function fitSwarmCanvas(bounds: { width: number; height: number }, viewport: { w: number; h: number }, max = 1): { x: number; y: number; scale: number } {
	const scale = Math.max(0.2, Math.min(max, viewport.w / bounds.width, viewport.h / bounds.height));
	return {
		scale,
		x: (viewport.w - bounds.width * scale) / 2,
		y: (viewport.h - bounds.height * scale) / 2,
	};
}

/** The view that shows a board as wide as the viewport, from its top: the rest is reached by scrolling down. */
export function fitSwarmCanvasWidth(bounds: { width: number; height: number }, viewport: { w: number; h: number }, max = 1): { x: number; y: number; scale: number } {
	const scale = Math.max(0.2, Math.min(max, viewport.w / bounds.width));
	return { scale, x: (viewport.w - bounds.width * scale) / 2, y: 0 };
}

/** The zoom after a wheel step, kept inside the range the canvas stays readable in. */
export function zoomedSwarmCanvas(scale: number, delta: number, min = 0.3, max = 2): number {
	return Math.min(max, Math.max(min, scale * Math.exp(-delta * 0.0015)));
}
