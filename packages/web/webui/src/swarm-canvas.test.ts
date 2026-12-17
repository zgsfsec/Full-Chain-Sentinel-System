/**
 * The canvas must be a faithful picture of the board: a card for everything that
 * happened, a lane per member, and no line that no post backs.
 */

import { expect, test } from "vitest";
import {
	assetCardId,
	buildSwarmCanvas,
	buildSwarmCanvasLanes,
	fitSwarmCanvas,
	fitSwarmCanvasWidth,
	fitSwarmCanvasZone,
	laneOfPost,
	layoutSwarmCanvas,
	memberCardId,
	offsetSwarmCanvasLayout,
	OUTPUT_ZONE,
	WORK_ZONE,
	zoomedSwarmCanvas,
} from "./swarm-canvas.ts";
import { artifactTone } from "./swarm-labels.ts";
import {
	ARTIFACT_V1,
	ARTIFACT_V2,
	ASSET,
	ASSETS,
	ASSIGNMENT,
	AUDIT,
	BOARD,
	COORDINATOR,
	member,
	OBJECTS,
	post,
	RECON,
	REVIEW_V1,
	REVIEW_V2,
	TEAM,
	VULN,
	VULNS,
} from "./swarm-fixtures.ts";

const build = (board = BOARD) => buildSwarmCanvas(TEAM, board, [ASSIGNMENT], [ARTIFACT_V1, ARTIFACT_V2], [REVIEW_V1, REVIEW_V2]);
const LIVE = (): boolean => true;

test("a lane per member in role order, plus the operator and the system when they have posted", () => {
	expect(buildSwarmCanvasLanes(TEAM, BOARD).map((lane) => [lane.id, lane.role, lane.name])).toEqual([
		["operator", "operator", "operator"],
		[COORDINATOR.id, "coordinator", "coordinator"],
		[RECON.id, "executor", "recon"],
		[AUDIT.id, "verifier", "audit"],
		["system", "system", "system"],
	]);
	// Nobody outside the team posted: only the three members.
	expect(buildSwarmCanvasLanes(TEAM, []).map((lane) => lane.id)).toEqual([COORDINATOR.id, RECON.id, AUDIT.id]);
	// A removed member keeps its lane: what it wrote is still on the board.
	const gone = member({ id: "m-old", name: "old", status: "removed", stateReason: "removed", createdAt: 0 });
	expect(buildSwarmCanvasLanes([...TEAM, gone], []).map((lane) => lane.id)).toEqual([COORDINATOR.id, "m-old", RECON.id, AUDIT.id]);
});

test("a brief is shown in the lane of the member it describes, every other post in its author's", () => {
	expect(laneOfPost(BOARD[0])).toBe(RECON.id);
	expect(laneOfPost(BOARD[2])).toBe(RECON.id);
	expect(laneOfPost(BOARD[7])).toBe("operator");
	expect(laneOfPost(BOARD[8])).toBe("system");
	expect(laneOfPost(post(1, { kind: "brief", body: "no names" }))).toBe(COORDINATOR.id);
});

test("everything on the board becomes exactly one card: an entity's posts are its card, the rest are post cards", () => {
	const model = build();
	const summary = (kind: string) => model.cards.filter((card) => card.kind === kind).map((card) => [card.laneId, card.seq]);
	expect(summary("member")).toEqual([
		[COORDINATOR.id, null],
		[RECON.id, null],
		[AUDIT.id, null],
	]);
	expect(summary("post")).toEqual([
		[RECON.id, 1],
		[RECON.id, 3],
		["operator", 8],
		["system", 9],
	]);
	// The assignment, its two versions and the two reviews: in the owner's lane,
	// at the sequence of the post that announced each.
	expect(summary("assignment")).toEqual([[RECON.id, 2]]);
	expect(summary("artifact")).toEqual([
		[RECON.id, 4],
		[RECON.id, 6],
	]);
	expect(summary("review")).toEqual([
		[RECON.id, 5],
		[RECON.id, 7],
	]);
	expect(model.maxSeq).toBe(9);
});

test("a post about an entity the engine no longer lists is still drawn, as a post card", () => {
	const orphan = post(4, { kind: "artifact", artifactId: "art-gone", body: "【候选成果 v1】" });
	const model = buildSwarmCanvas(TEAM, [orphan], [], [], []);
	expect(model.cards.map((card) => card.id)).toEqual([
		memberCardId(COORDINATOR.id),
		memberCardId(RECON.id),
		memberCardId(AUDIT.id),
		"post:4",
	]);
});

test("the lines are the assignment's history and who owns each card, and each names the post it appeared in", () => {
	const lines = build()
		.edges.map((edge) => [edge.kind, edge.from, edge.to, edge.seq, edge.postSeq, edge.verdict]);
	expect(lines).toEqual([
		["artifact", "assignment:assign-1", "artifact:art-1", 4, 4, null],
		["review", "artifact:art-1", "review:rev-1", 5, 5, "rework_required"],
		["artifact", "assignment:assign-1", "artifact:art-2", 6, 6, null],
		["review", "artifact:art-2", "review:rev-2", 7, 7, "approved"],
		// The rework line is drawn with the version that answers it.
		["rework", "review:rev-1", "artifact:art-2", 6, 6, "rework_required"],
		// A member's cards: the assignment they own, the versions they wrote, the
		// reviews verifiers gave, and a post written in someone else's block (the brief).
		["author", memberCardId(RECON.id), "assignment:assign-1", 2, 2, null],
		["author", memberCardId(RECON.id), "artifact:art-1", 4, 4, null],
		["author", memberCardId(RECON.id), "artifact:art-2", 6, 6, null],
		["author", memberCardId(AUDIT.id), "review:rev-1", 5, 5, null],
		["author", memberCardId(AUDIT.id), "review:rev-2", 7, 7, null],
		["author", memberCardId(COORDINATOR.id), "post:1", 1, 1, null],
		// Only posts that are cards draw a mention line; an entity's post is its
		// card, and the line into that card is the mention.
		["mention", "post:1", memberCardId(RECON.id), 1, 1, null],
		["mention", "post:3", memberCardId(COORDINATOR.id), 3, 3, null],
		["mention", "post:9", memberCardId(COORDINATOR.id), 9, 9, null],
	]);
	// A member's cards are drawn in the member's role colour; a member's own block
	// keeps the same-lane posts together, so only the cross-block post draws a line.
	expect(build().edges.filter((edge) => edge.kind === "author").map((edge) => [edge.from, edge.to, edge.role])).toEqual([
		[memberCardId(RECON.id), "assignment:assign-1", "executor"],
		[memberCardId(RECON.id), "artifact:art-1", "executor"],
		[memberCardId(RECON.id), "artifact:art-2", "executor"],
		[memberCardId(AUDIT.id), "review:rev-1", "verifier"],
		[memberCardId(AUDIT.id), "review:rev-2", "verifier"],
		[memberCardId(COORDINATOR.id), "post:1", "coordinator"],
	]);
});

test("a line to a member that is not on the canvas is left out, and an approved version draws no rework line", () => {
	const outsider = post(5, { mentions: [{ raw: "@left", kind: "member", target: "left", memberIds: ["m-left"] }] });
	const approvedOnly = buildSwarmCanvas(
		TEAM,
		[outsider],
		[ASSIGNMENT],
		[ARTIFACT_V2],
		[REVIEW_V2],
	);
	expect(approvedOnly.edges.map((edge) => edge.kind)).toEqual(["artifact", "review", "author", "author", "author"]);
});

test("the layout puts the workflow at the top left, reading 分工 → 成果 → 复核 along each assignment row", () => {
	const layout = layoutSwarmCanvas(build(), {}, LIVE);
	const at = (id: string) => {
		const node = layout.nodes[id];
		return node ? [node.x, node.y, node.w, node.h] : undefined;
	};
	expect(at("assignment:assign-1")).toEqual([30, 78, 208, 114]);
	expect(at("artifact:art-1")).toEqual([278, 78, 208, 112]);
	expect(at("review:rev-1")).toEqual([526, 78, 208, 112]);
	expect(at("artifact:art-2")).toEqual([774, 78, 208, 112]);
	expect(at("review:rev-2")).toEqual([1022, 78, 208, 112]);
	const work = layout.zones.find((zone) => zone.id === WORK_ZONE);
	expect(work).toMatchObject({ kind: "work", x: 30, y: 30, w: 1200, h: 162 });
	expect(work?.columns.map((column) => column.label)).toEqual(["分工", "成果 v1", "复核", "成果 v2", "复核"]);
	// Each member's messages are a block of their own below, the member card first.
	expect(layout.zones.find((zone) => zone.id === RECON.id)).toMatchObject({ kind: "lane", x: 526, y: 222, w: 456, h: 292 });
	expect(at(memberCardId(RECON.id))).toEqual([526, 248, 208, 128]);
	expect(at("post:1")).toEqual([774, 248, 208, 118]);
	expect(at("post:3")).toEqual([526, 396, 208, 118]);
	expect(at("post:8")).toEqual([30, 248, 208, 118]);
	expect(at(memberCardId(COORDINATOR.id))).toEqual([278, 248, 208, 128]);
	expect(layout.zones.map((zone) => zone.id)).toEqual([WORK_ZONE, "operator", COORDINATOR.id, RECON.id, AUDIT.id, "system"]);
	// Blocks are laid out in tidy shelves: the first row of member blocks shares one top edge,
	// and only the system block starts the next row.
	expect(layout.zones.find((zone) => zone.id === COORDINATOR.id)?.y).toBe(222);
	expect(layout.zones.find((zone) => zone.id === AUDIT.id)?.y).toBe(222);
	expect(layout.zones.find((zone) => zone.id === "system")?.y).toBe(544);
	expect(layout.zones.find((zone) => zone.id === RECON.id)?.role).toBe("executor");
	expect([layout.width, layout.height]).toEqual([1260, 718]);
});

test("lines run from card edge to card edge with a head; a member's line wears the member's role colour", () => {
	const paths = layoutSwarmCanvas(build(), {}, LIVE).paths;
	const path = (id: string) => paths.find((item) => item.id === id);
	// Assignment → v1: the two cards are one column apart.
	expect(path("artifact:art-1")?.d).toBe("M 240 135 C 257 135, 257 134, 274 134");
	expect(path("review:rev-1")?.d).toBe("M 488 134 C 505 134, 505 134, 522 134");
	expect(path("rework:rev-1")?.d).toBe("M 736 134 C 753 134, 753 134, 770 134");
	// A member below the workflow zone reaches the card they own from its bottom edge.
	expect(path("author:assignment:assign-1")?.d).toBe("M 630 246 C 630 221, 134 221, 134 196");
	expect(path("author:assignment:assign-1")?.role).toBe("executor");
	// The coordinator's brief sits in @recon's block, one block to the right.
	expect(path("author:post:1")?.d).toBe("M 488 312 C 629 312, 629 307, 770 307");
	// A mention crosses blocks: bottom of one card to the side of the member below.
	expect(path("mention:post-3:m-coordinator")?.d).toBe("M 630 394 C 630 387, 382 387, 382 380");
	expect(paths.map((item) => item.id)).toEqual([
		"artifact:art-1",
		"review:rev-1",
		"artifact:art-2",
		"review:rev-2",
		"rework:rev-1",
		"author:assignment:assign-1",
		"author:artifact:art-1",
		"author:artifact:art-2",
		"author:review:rev-1",
		"author:review:rev-2",
		"author:post:1",
		"mention:post-1:m-recon",
		"mention:post-3:m-coordinator",
		"mention:post-9:m-coordinator",
	]);
});

test("measured heights decide the layout: a long review makes its row taller and pushes the blocks below down", () => {
	const layout = layoutSwarmCanvas(build(), { "review:rev-1": { w: 208, h: 300 } }, LIVE);
	expect(layout.nodes["review:rev-1"]?.h).toBe(300);
	expect(layout.zones.find((zone) => zone.id === WORK_ZONE)?.h).toBe(348);
	// The member blocks start under the taller workflow zone.
	expect(layout.nodes[memberCardId(RECON.id)]?.y).toBe(434);
	expect(layout.nodes["post:8"]?.y).toBe(434);
	expect([layout.width, layout.height]).toEqual([1260, 904]);
});

test("dragging a card moves its lines with it and refits its member block around the cards", () => {
	const model = build();
	const layout = layoutSwarmCanvas(model, {}, LIVE);
	// With nothing dragged the board is the layout itself.
	expect(offsetSwarmCanvasLayout(layout, model, {})).toBe(layout);
	const moved = offsetSwarmCanvasLayout(layout, model, { "post:1": { dx: 100, dy: -40 } });
	expect(moved.nodes["post:1"]).toEqual({ id: "post:1", x: 874, y: 208, w: 208, h: 118 });
	// Its two lines now end and start on the card's new borders.
	expect(moved.paths.find((path) => path.id === "author:post:1")?.d).toBe("M 488 312 C 679 312, 679 267, 870 267");
	expect(moved.paths.find((path) => path.id === "mention:post-1:m-recon")?.d).toBe("M 872 267 C 805 267, 805 312, 738 312");
	// The member's block grows to keep all three cards inside it, label included.
	expect(moved.zones.find((zone) => zone.id === RECON.id)).toMatchObject({ x: 526, y: 182, w: 556, h: 332 });
	// A line that touches no moved card is left exactly as it was.
	expect(moved.paths.find((path) => path.id === "artifact:art-1")?.d).toBe(layout.paths.find((path) => path.id === "artifact:art-1")?.d);
	// The live drag handler fits the same block from the cards' current places.
	expect(fitSwarmCanvasZone([])).toBeNull();
	expect(fitSwarmCanvasZone([{ x: 10, y: 20, w: 208, h: 100 }])).toEqual({ x: 10, y: -6, w: 208, h: 126 });
});

test("a member with many messages wraps into a grid block instead of one tall strip", () => {
	const byRecon = { authorMemberId: RECON.id, authorName: RECON.name, authorRole: "executor" as const };
	const chatter = Array.from({ length: 24 }, (_, index) => post(index + 1, { ...byRecon, body: `第 ${index + 1} 条进度` }));
	const layout = layoutSwarmCanvas(buildSwarmCanvas(TEAM, chatter, [], [], []), {}, LIVE);
	const recon = layout.zones.find((zone) => zone.id === RECON.id);
	if (!recon) throw new Error("no block for recon");
	const cols = (recon.w + 40) / 248;
	expect(cols).toBeGreaterThanOrEqual(3);
	// The member card heads the block and the messages fill its columns left to right.
	expect(layout.nodes[memberCardId(RECON.id)]?.x).toBe(recon.x);
	expect(layout.nodes["post:1"]?.x).toBe(recon.x + 248);
	expect(layout.nodes["post:2"]?.x).toBeGreaterThan(layout.nodes["post:1"]?.x ?? 0);
	// The board is a block, not one long column.
	const aspect = layout.width / layout.height;
	expect(aspect).toBeGreaterThan(0.8);
	expect(aspect).toBeLessThan(2.5);
});

test("cards stay inside the board and never overlap", () => {
	const layout = layoutSwarmCanvas(build(), {}, LIVE);
	const nodes = Object.values(layout.nodes);
	for (const node of nodes) {
		expect(node.x).toBeGreaterThanOrEqual(0);
		expect(node.y).toBeGreaterThanOrEqual(0);
		expect(node.x + node.w).toBeLessThanOrEqual(layout.width);
		expect(node.y + node.h).toBeLessThanOrEqual(layout.height);
	}
	for (const [index, card] of nodes.entries()) {
		for (const other of nodes.slice(index + 1)) {
			const apart =
				card.x + card.w <= other.x ||
				other.x + other.w <= card.x ||
				card.y + card.h <= other.y ||
				other.y + other.h <= card.y;
			expect(apart, `${card.id} overlaps ${other.id}`).toBe(true);
		}
	}
});

test("a replay cursor hides what came after it: cards first, then the lines that would hang", () => {
	const at = (seq: number) => {
		const layout = layoutSwarmCanvas(build(), {}, (card) => card === null || card <= seq);
		return {
			cards: Object.keys(layout.nodes).sort(),
			lines: layout.paths.map((path) => path.id),
		};
	};
	// At #4 the first version is in and not yet reviewed.
	expect(at(4)).toEqual({
		cards: [
			"artifact:art-1",
			"assignment:assign-1",
			"member:m-audit",
			"member:m-coordinator",
			"member:m-recon",
			"post:1",
			"post:3",
		],
		lines: [
			"artifact:art-1",
			"author:assignment:assign-1",
			"author:artifact:art-1",
			"author:post:1",
			"mention:post-1:m-recon",
			"mention:post-3:m-coordinator",
		],
	});
	// At #5 the rework is asked; the answer (#6) and its review are not there yet.
	expect(at(5).lines).toEqual([
		"artifact:art-1",
		"review:rev-1",
		"author:assignment:assign-1",
		"author:artifact:art-1",
		"author:review:rev-1",
		"author:post:1",
		"mention:post-1:m-recon",
		"mention:post-3:m-coordinator",
	]);
	// Before anything was posted only the team is on the canvas.
	expect(at(0)).toEqual({
		cards: ["member:m-audit", "member:m-coordinator", "member:m-recon"],
		lines: [],
	});
});

test("an empty board lays the team out and nothing else", () => {
	const layout = layoutSwarmCanvas(buildSwarmCanvas(TEAM, [], [], [], []), {}, LIVE);
	expect(Object.keys(layout.nodes)).toHaveLength(3);
	expect(layout.paths).toEqual([]);
	expect(layout.zones.every((zone) => zone.kind === "lane")).toBe(true);
});

test("fit shows the whole board inside the viewport, centred, and never zooms in past 1", () => {
	expect(fitSwarmCanvas({ width: 1000, height: 500 }, { w: 2000, h: 1000 })).toEqual({ scale: 1, x: 500, y: 250 });
	expect(fitSwarmCanvas({ width: 1530, height: 1144 }, { w: 800, h: 600 })).toEqual({ scale: 800 / 1530, x: 0, y: (600 - 1144 * (800 / 1530)) / 2 });
	expect(fitSwarmCanvas({ width: 100, height: 100 }, { w: 800, h: 600 }, 0.5).scale).toBe(0.5);
});

test("a board too tall to fit whole is shown as wide as the viewport, from its top", () => {
	expect(fitSwarmCanvasWidth({ width: 1530, height: 1086 }, { w: 1358, h: 622 }, 0.85)).toEqual({ scale: 0.85, x: (1358 - 1530 * 0.85) / 2, y: 0 });
	// A narrow board is not stretched past the cap either.
	expect(fitSwarmCanvasWidth({ width: 400, height: 3000 }, { w: 1358, h: 622 }, 0.85)).toEqual({
		scale: 0.85,
		x: (1358 - 400 * 0.85) / 2,
		y: 0,
	});
});

test("zoom steps multiply, and stay inside the readable range", () => {
	expect(zoomedSwarmCanvas(1, -100)).toBeCloseTo(1.1618, 3);
	expect(zoomedSwarmCanvas(1, 100)).toBeCloseTo(0.8607, 3);
	expect(zoomedSwarmCanvas(0.3, 1000)).toBe(0.3);
	expect(zoomedSwarmCanvas(2, -1000)).toBe(2);
});

test("the tone of an artifact follows its status", () => {
	expect([ARTIFACT_V1.status, ARTIFACT_V2.status].map((status) => artifactTone(status))).toEqual(["default", "success"]);
	expect(artifactTone("submitted")).toBe("warning");
	expect(artifactTone("rework_required")).toBe("error");
	expect(artifactTone("insufficient_evidence")).toBe("error");
});

test("the search text of a card is its words only", () => {
	expect(build().cards.find((card) => card.id === "review:rev-1")?.text).toBe("缺少服务端响应\naudit");
});

test("a derived assignment draws a derive line from its source artifact or review", () => {
	const fromArtifact = {
		...ASSIGNMENT,
		id: "assign-2",
		seq: 2,
		title: "派生自成果",
		sourceArtifactId: ARTIFACT_V1.id,
		sourceReviewId: null,
	};
	const fromReview = {
		...ASSIGNMENT,
		id: "assign-3",
		seq: 3,
		title: "派生自复核",
		sourceArtifactId: null,
		sourceReviewId: REVIEW_V1.id,
	};
	const missing = {
		...ASSIGNMENT,
		id: "assign-4",
		seq: 4,
		title: "来源缺失",
		sourceArtifactId: "art-missing",
		sourceReviewId: null,
	};
	const model = buildSwarmCanvas(
		TEAM,
		BOARD,
		[ASSIGNMENT, fromArtifact, fromReview, missing],
		[ARTIFACT_V1, ARTIFACT_V2],
		[REVIEW_V1, REVIEW_V2],
		OBJECTS,
	);
	expect(model.edges.filter((edge) => edge.kind === "derive")).toEqual([
		{
			id: "derive:assign-2",
			kind: "derive",
			from: "artifact:art-1",
			to: "assignment:assign-2",
			seq: 2,
			postSeq: null,
			verdict: null,
		},
		{
			id: "derive:assign-3",
			kind: "derive",
			from: "review:rev-1",
			to: "assignment:assign-3",
			seq: 3,
			postSeq: null,
			verdict: null,
		},
	]);
	// Object labels and kinds are searchable on both the assignment and its artifacts.
	expect(model.cards.find((card) => card.id === "assignment:assign-1")?.text).toContain("10.0.0.5");
	expect(model.cards.find((card) => card.id === "assignment:assign-1")?.text).toContain("test");
	expect(model.cards.find((card) => card.id === "artifact:art-1")?.text).toContain("finding");
	expect(model.cards.find((card) => card.id === "artifact:art-1")?.text).toContain("10.0.0.5");
});

test("a finding and an asset become cards joined to their member, the citing artifact and each other", () => {
	const cited = {
		...ARTIFACT_V2,
		evidenceRefs: [
			{ kind: "vuln" as const, ref: VULN.id, label: VULN.label },
			{ kind: "asset" as const, ref: ASSET.label, label: "登录页资产" },
		],
	};
	const model = buildSwarmCanvas(
		TEAM,
		BOARD,
		[ASSIGNMENT],
		[ARTIFACT_V1, cited],
		[REVIEW_V1, REVIEW_V2],
		OBJECTS,
		VULNS,
		ASSETS,
	);
	const vuln = model.cards.find((card) => card.id === `vuln:${VULN.id}`);
	const asset = model.cards.find((card) => card.id === `asset:${ASSET.id}`);
	// The board sequence comes from the record's timestamp: the five-second asset
	// sits at post #5, the six-second finding at post #6; both belong to @recon.
	expect(vuln).toMatchObject({ kind: "vuln", laneId: RECON.id, seq: 6, memberIds: [RECON.id] });
	expect(asset).toMatchObject({ kind: "asset", laneId: RECON.id, seq: 5, memberIds: [RECON.id] });
	expect(model.edges.filter((edge) => edge.kind === "author" && (edge.to.startsWith("vuln:") || edge.to.startsWith("asset:")))).toEqual([
		{
			id: `author:vuln:${VULN.id}:${RECON.id}`,
			kind: "author",
			from: memberCardId(RECON.id),
			to: `vuln:${VULN.id}`,
			seq: 6,
			postSeq: null,
			verdict: null,
			role: "executor",
		},
		{
			id: `author:asset:${ASSET.id}:${RECON.id}`,
			kind: "author",
			from: memberCardId(RECON.id),
			to: `asset:${ASSET.id}`,
			seq: 5,
			postSeq: null,
			verdict: null,
			role: "executor",
		},
	]);
	// The artifact's evidence references draw lines to the matching records by id or label.
	expect(model.edges.filter((edge) => edge.kind === "evidence")).toEqual([
		{
			id: `evidence:artifact:art-2:vuln:${VULN.id}`,
			kind: "evidence",
			from: "artifact:art-2",
			to: `vuln:${VULN.id}`,
			seq: 6,
			postSeq: 6,
			verdict: null,
		},
		{
			id: `evidence:artifact:art-2:asset:${ASSET.id}`,
			kind: "evidence",
			from: "artifact:art-2",
			to: `asset:${ASSET.id}`,
			seq: 6,
			postSeq: 6,
			verdict: null,
		},
	]);
	// The finding's assetId links its card to the asset card.
	expect(model.edges.filter((edge) => edge.kind === "asset")).toEqual([
		{
			id: `link:vuln:${VULN.id}:asset:${ASSET.id}`,
			kind: "asset",
			from: `vuln:${VULN.id}`,
			to: `asset:${ASSET.id}`,
			seq: 6,
			postSeq: null,
			verdict: null,
		},
	]);
	// A finding or asset that names nothing on the canvas stays a card without edges.
	const solitary = buildSwarmCanvas(TEAM, BOARD, [], [], [], [], [{ ...VULN, taskId: "m-gone", assetId: undefined }], []);
	expect(solitary.cards.find((card) => card.id === `vuln:${VULN.id}`)).toMatchObject({ laneId: "", memberIds: [] });
	expect(solitary.edges.some((edge) => edge.to === `vuln:${VULN.id}` || edge.from === `vuln:${VULN.id}`)).toBe(false);
});

test("the outputs zone sits after the workflow and hides findings and assets behind the replay cursor", () => {
	const model = buildSwarmCanvas(
		TEAM,
		BOARD,
		[ASSIGNMENT],
		[ARTIFACT_V1, ARTIFACT_V2],
		[REVIEW_V1, REVIEW_V2],
		OBJECTS,
		VULNS,
		ASSETS,
	);
	const layout = layoutSwarmCanvas(model, {}, LIVE);
	const zone = layout.zones.find((item) => item.id === OUTPUT_ZONE);
	expect(zone).toMatchObject({ kind: "outputs" });
	expect(layout.zones.map((item) => item.id).slice(0, 2)).toEqual([WORK_ZONE, OUTPUT_ZONE]);
	expect(layout.nodes[`vuln:${VULN.id}`]).toBeDefined();
	expect(layout.nodes[assetCardId(ASSET.id)]).toBeDefined();
	// Cards never overlap with the outputs block on the board.
	const nodes = Object.values(layout.nodes);
	for (const [index, card] of nodes.entries()) {
		for (const other of nodes.slice(index + 1)) {
			const apart =
				card.x + card.w <= other.x ||
				other.x + other.w <= card.x ||
				card.y + card.h <= other.y ||
				other.y + other.h <= card.y;
			expect(apart, `${card.id} overlaps ${other.id}`).toBe(true);
		}
	}
	// Replay hides the outputs zone until the first record is on the board.
	const earlier = layoutSwarmCanvas(model, {}, (card) => card === null || card <= 4);
	expect(earlier.zones.some((item) => item.id === OUTPUT_ZONE)).toBe(false);
	expect(earlier.nodes[`vuln:${VULN.id}`]).toBeUndefined();
	const at5 = layoutSwarmCanvas(model, {}, (card) => card === null || card <= 5);
	expect(at5.nodes[assetCardId(ASSET.id)]).toBeDefined();
	expect(at5.nodes[`vuln:${VULN.id}`]).toBeUndefined();
	expect(at5.paths.map((path) => path.id)).toContain(`author:asset:${ASSET.id}:${RECON.id}`);
});
