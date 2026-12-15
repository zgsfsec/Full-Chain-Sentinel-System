/**
 * The collaboration canvas: which cards the board becomes, in which lane and
 * column, and which lines join them. Everything here is a pure function of the
 * board, so the same board always lays out the same way and the layout is
 * tested without a browser.
 *
 * Reading left to right, a lane is one member: its card, what it said, the
 * assignments it owns, each assignment's artifacts by version, and the review
 * of each version. A line is always backed by a board post, so clicking it
 * can jump to that post in the feed.
 */

import type {
	SentinelSwarmArtifact,
	SentinelSwarmAssignment,
	SentinelSwarmMember,
	SentinelSwarmPost,
	SentinelSwarmReview,
	SentinelSwarmReviewVerdict,
} from "./types.ts";

/** The operator and the system post without being members; each gets its own lane. */
export const OPERATOR_LANE = "operator";
export const SYSTEM_LANE = "system";

export type SwarmCanvasCard =
	| { id: string; kind: "member"; laneId: string; seq: null; member: SentinelSwarmMember; text: string }
	| { id: string; kind: "post"; laneId: string; seq: number; post: SentinelSwarmPost; text: string }
	| { id: string; kind: "assignment"; laneId: string; seq: number; assignment: SentinelSwarmAssignment; text: string }
	| { id: string; kind: "artifact"; laneId: string; seq: number; artifact: SentinelSwarmArtifact; text: string }
	| { id: string; kind: "review"; laneId: string; seq: number; review: SentinelSwarmReview; text: string };

export type SwarmCanvasCardKind = SwarmCanvasCard["kind"];

/**
 * `artifact`: an assignment produced it. `review`: a version was reviewed.
 * `rework`: a failed review led to the next version. `mention`: a post names a
 * member.
 */
export type SwarmCanvasEdgeKind = "artifact" | "review" | "rework" | "mention";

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
): SwarmCanvasModel {
	const lanes = buildSwarmCanvasLanes(members, posts);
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
		cards.push({
			id: `assignment:${assignment.id}`,
			kind: "assignment",
			laneId: assignment.ownerMemberId,
			seq: seqOf((post) => post.kind === "assignment" && post.assignmentId === assignment.id) || assignment.seq,
			assignment,
			text: canvasSearchText(assignment.title, assignment.target ?? undefined, assignment.verifierName ?? undefined),
		});
	}
	// An artifact and a review sit in the lane of the assignment they belong to,
	// whoever wrote them: the lane reads as that assignment's history.
	const ownerOf = (assignmentId: string, fallback: string): string =>
		assignments.find((item) => item.id === assignmentId)?.ownerMemberId ?? fallback;
	for (const artifact of artifacts) {
		cards.push({
			id: `artifact:${artifact.id}`,
			kind: "artifact",
			laneId: ownerOf(artifact.assignmentId, artifact.authorMemberId),
			seq: seqOf((post) => post.artifactId === artifact.id),
			artifact,
			text: canvasSearchText(artifact.summary, artifact.authorName),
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
	const add = (edge: SwarmCanvasEdge): void => {
		if (cardIds.has(edge.from) && cardIds.has(edge.to)) edges.push(edge);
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

/**
 * The geometry of a lane: the width of each column of cards, where each column
 * starts, and how far cards and lanes stay apart. A card's real height comes
 * from the browser; the defaults stand in until then.
 */
interface Geometry {
	width: Record<SwarmCanvasCardKind, number>;
	x: Record<SwarmCanvasCardKind, number>;
	/** How far a line bends out of a card on its way to the next one. */
	bend: number;
	forward: number;
	defaultHeight: Record<SwarmCanvasCardKind, number>;
	lanePadding: number;
	laneGap: number;
	cardGap: number;
	columnGap: number;
}

const FULL: Geometry = {
	width: { member: 204, post: 276, assignment: 276, artifact: 258, review: 258 },
	x: { member: 0, post: 248, assignment: 588, artifact: 920, review: 1224 },
	bend: 26,
	forward: 28,
	defaultHeight: { member: 128, post: 148, assignment: 124, artifact: 116, review: 116 },
	lanePadding: 14,
	laneGap: 10,
	cardGap: 10,
	columnGap: 72,
};

/** The compact form shows one line per card, so its columns are narrower and closer. */
const COMPACT: Geometry = {
	width: { member: 172, post: 224, assignment: 224, artifact: 204, review: 204 },
	x: { member: 0, post: 204, assignment: 472, artifact: 740, review: 980 },
	bend: 18,
	forward: 22,
	defaultHeight: { member: 54, post: 50, assignment: 68, artifact: 50, review: 50 },
	lanePadding: 8,
	laneGap: 6,
	cardGap: 6,
	columnGap: 48,
};

const MARGIN = 24;

/** A lane from its left edge to its right edge. */
export function swarmCanvasLaneWidth(compact = false): number {
	const geometry = compact ? COMPACT : FULL;
	return geometry.x.review + geometry.width.review;
}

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

export interface SwarmCanvasLaneBand {
	id: string;
	x: number;
	y: number;
	w: number;
	h: number;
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
	d: string;
}

export interface SwarmCanvasLayout {
	nodes: Record<string, SwarmCanvasNode>;
	paths: SwarmCanvasPath[];
	laneBands: SwarmCanvasLaneBand[];
	width: number;
	height: number;
	columns: number;
}

export interface SwarmCanvasLayoutOptions {
	/** Over this many columns the lanes continue to the right once a column is filled. */
	columns?: number;
	/** The compact form: one line per card, in narrower columns. */
	compact?: boolean;
}

type HeightOf = (card: SwarmCanvasCard) => number;

/**
 * Places the cards of one lane: the member card on the left, its posts in a
 * column, then each assignment with its versions and the reviews of each
 * version. Returns the height of the lane's content.
 */
function placeLane(
	cards: SwarmCanvasCard[],
	x: number,
	contentTop: number,
	geometry: Geometry,
	heightOf: HeightOf,
	nodes: Record<string, SwarmCanvasNode>,
): number {
	const place = (card: SwarmCanvasCard, column: number, y: number): number => {
		const h = heightOf(card);
		nodes[card.id] = { id: card.id, x: x + column, y, w: geometry.width[card.kind], h };
		return h;
	};
	const { cardGap } = geometry;
	let postsHeight = 0;
	for (const card of cards.filter((item) => item.kind === "post").sort((a, b) => a.seq - b.seq)) {
		postsHeight += place(card, geometry.x.post, contentTop + postsHeight) + cardGap;
	}
	const related = cards.filter((card) => card.kind === "artifact" || card.kind === "review");
	let assignmentsHeight = 0;
	for (const assignment of cards.filter((card) => card.kind === "assignment").sort((a, b) => a.seq - b.seq)) {
		const assignmentTop = contentTop + assignmentsHeight;
		let blockHeight = place(assignment, geometry.x.assignment, assignmentTop);
		const versions = related
			.filter((card): card is Extract<SwarmCanvasCard, { kind: "artifact" }> => card.kind === "artifact")
			.filter((card) => card.artifact.assignmentId === assignment.assignment.id)
			.sort((a, b) => a.artifact.version - b.artifact.version);
		let versionTop = assignmentTop;
		for (const artifact of versions) {
			const artifactHeight = place(artifact, geometry.x.artifact, versionTop);
			let reviewsHeight = 0;
			for (const review of related
				.filter((card): card is Extract<SwarmCanvasCard, { kind: "review" }> => card.kind === "review")
				.filter((card) => card.review.artifactId === artifact.artifact.id)
				.sort((a, b) => a.review.createdAt - b.review.createdAt)) {
				reviewsHeight += place(review, geometry.x.review, versionTop + reviewsHeight) + cardGap;
			}
			const versionHeight = Math.max(artifactHeight, reviewsHeight - cardGap);
			versionTop += versionHeight + cardGap;
			blockHeight = Math.max(blockHeight, versionTop - assignmentTop - cardGap);
		}
		assignmentsHeight += blockHeight + cardGap;
	}
	const member = cards.find((card) => card.kind === "member");
	const memberHeight = member ? heightOf(member) : 0;
	const contentHeight = Math.max(memberHeight, postsHeight - cardGap, assignmentsHeight - cardGap);
	if (member) place(member, geometry.x.member, contentTop + (contentHeight - memberHeight) / 2);
	return contentHeight;
}

/**
 * Places every visible card. `visible` decides by board sequence whether a card
 * is on the canvas (the replay cursor); member cards are always shown. `sizes`
 * are the measured cards; a card not measured yet gets its default height.
 *
 * Lanes follow each other top to bottom. Over `columns` columns they continue
 * in the next column to the right, each column getting about the same height,
 * so a long board stays closer to the shape of a screen.
 */
export function layoutSwarmCanvas(
	model: SwarmCanvasModel,
	sizes: Record<string, SwarmCanvasSize | undefined>,
	visible: (seq: number | null) => boolean,
	options: SwarmCanvasLayoutOptions = {},
): SwarmCanvasLayout {
	const geometry = options.compact ? COMPACT : FULL;
	const heightOf: HeightOf = (card) => sizes[card.id]?.h ?? geometry.defaultHeight[card.kind];
	const nodes: Record<string, SwarmCanvasNode> = {};
	const byLane = new Map<string, SwarmCanvasCard[]>();
	for (const card of model.cards) {
		if (visible(card.seq)) byLane.set(card.laneId, [...(byLane.get(card.laneId) ?? []), card]);
	}
	// A card whose lane is not on the canvas still gets a place, in a lane of its own at the end.
	const lanes = [
		...model.lanes.map((lane) => lane.id),
		...[...byLane.keys()].filter((id) => !model.lanes.some((lane) => lane.id === id)),
	]
		.map((id) => byLane.get(id) ?? [])
		.filter((cards) => cards.length > 0);
	// Each lane is measured on its own first, to know where the columns break.
	const heights = lanes.map((cards) => placeLane(cards, 0, 0, geometry, heightOf, {}) + 2 * geometry.lanePadding);
	const columns = Math.max(1, options.columns ?? 1);
	const target = heights.reduce((sum, height) => sum + height, 0) / columns;
	const groups: number[][] = [];
	let column: number[] = [];
	let columnHeight = 0;
	for (const [index, height] of heights.entries()) {
		// A new column once this one is filled, or once the lanes left are only
		// enough to give each remaining column one.
		const columnsLeft = columns - groups.length;
		if (column.length > 0 && (columnHeight >= target || lanes.length - index <= columnsLeft - 1)) {
			groups.push(column);
			column = [];
			columnHeight = 0;
		}
		column.push(index);
		columnHeight += height + geometry.laneGap;
	}
	if (column.length > 0) groups.push(column);

	const laneWidth = swarmCanvasLaneWidth(options.compact);
	const laneBands: SwarmCanvasLaneBand[] = [];
	let bottom = MARGIN;
	for (const [index, group] of groups.entries()) {
		const x = MARGIN + index * (laneWidth + geometry.columnGap);
		let laneTop = MARGIN;
		for (const laneIndex of group) {
			const contentHeight = placeLane(lanes[laneIndex], x, laneTop + geometry.lanePadding, geometry, heightOf, nodes);
			laneBands.push({
				id: lanes[laneIndex][0].laneId,
				x,
				y: laneTop,
				w: laneWidth,
				h: contentHeight + 2 * geometry.lanePadding,
			});
			laneTop += contentHeight + 2 * geometry.lanePadding + geometry.laneGap;
		}
		bottom = Math.max(bottom, laneTop - geometry.laneGap);
	}
	const paths: SwarmCanvasPath[] = [];
	for (const edge of model.edges) {
		if (!visible(edge.seq)) continue;
		const from = nodes[edge.from];
		const to = nodes[edge.to];
		if (!from || !to) continue;
		const d =
			edge.kind === "mention"
				? // Back and left, into the member card: the gap between the two columns is all it needs.
					`M ${from.x} ${from.y + from.h / 2} C ${from.x - geometry.bend} ${from.y + from.h / 2}, ${to.x + to.w + geometry.bend} ${
						to.y + to.h / 2
					}, ${to.x + to.w} ${to.y + to.h / 2}`
				: `M ${from.x + from.w} ${from.y + from.h / 2} C ${from.x + from.w + geometry.forward} ${from.y + from.h / 2}, ${
						to.x - geometry.forward
					} ${to.y + to.h / 2}, ${to.x} ${to.y + to.h / 2}`;
		paths.push({ ...edge, d });
	}
	const used = groups.length;
	return {
		nodes,
		paths,
		laneBands,
		columns: used,
		width: MARGIN + used * laneWidth + Math.max(0, used - 1) * geometry.columnGap + MARGIN,
		height: bottom + MARGIN,
	};
}

/**
 * How many columns make the whole board largest in a viewport: a column is a
 * fixed width, so another one only helps a viewport that is wide for its height.
 */
export function swarmCanvasColumns(boardHeight: number, viewport: { w: number; h: number }, compact = false, max = 4): number {
	const laneWidth = swarmCanvasLaneWidth(compact);
	const columnGap = compact ? COMPACT.columnGap : FULL.columnGap;
	let best = { columns: 1, scale: 0 };
	for (let columns = 1; columns <= max; columns++) {
		const scale = Math.min(viewport.w / (columns * laneWidth + (columns - 1) * columnGap), (viewport.h / boardHeight) * columns);
		// A new column costs the eye a jump: it must clearly pay off.
		if (scale > best.scale * 1.1) best = { columns, scale };
	}
	return best.columns;
}

/** The view that shows a whole bounds inside a viewport, never larger than `max`. */
export function fitSwarmCanvas(
	bounds: { width: number; height: number },
	viewport: { w: number; h: number },
	max = 1,
): { x: number; y: number; scale: number } {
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
