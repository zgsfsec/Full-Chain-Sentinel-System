/**
 * The canvas must be a faithful picture of the board: a card for everything that
 * happened, a lane per member, and no line that no post backs.
 */

import { expect, test } from "vitest";
import {
	buildSwarmCanvas,
	buildSwarmCanvasLanes,
	fitSwarmCanvas,
	fitSwarmCanvasWidth,
	laneOfPost,
	layoutSwarmCanvas,
	memberCardId,
	swarmCanvasColumns,
	swarmCanvasLaneWidth,
	zoomedSwarmCanvas,
} from "./swarm-canvas.ts";
import { artifactTone } from "./swarm-labels.ts";
import { ARTIFACT_V1, ARTIFACT_V2, ASSIGNMENT, AUDIT, BOARD, COORDINATOR, member, post, RECON, REVIEW_V1, REVIEW_V2, TEAM } from "./swarm-fixtures.ts";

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

test("the lines are the assignment's history, and each names the post it appeared in", () => {
	const lines = build()
		.edges.map((edge) => [edge.kind, edge.from, edge.to, edge.seq, edge.postSeq, edge.verdict]);
	expect(lines).toEqual([
		["artifact", "assignment:assign-1", "artifact:art-1", 4, 4, null],
		["review", "artifact:art-1", "review:rev-1", 5, 5, "rework_required"],
		["artifact", "assignment:assign-1", "artifact:art-2", 6, 6, null],
		["review", "artifact:art-2", "review:rev-2", 7, 7, "approved"],
		// The rework line is drawn with the version that answers it.
		["rework", "review:rev-1", "artifact:art-2", 6, 6, "rework_required"],
		// Only posts that are cards draw a mention line; an entity's post is its
		// card, and the line into that card is the mention.
		["mention", "post:1", memberCardId(RECON.id), 1, 1, null],
		["mention", "post:3", memberCardId(COORDINATOR.id), 3, 3, null],
		["mention", "post:9", memberCardId(COORDINATOR.id), 9, 9, null],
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
	expect(approvedOnly.edges.map((edge) => edge.kind)).toEqual(["artifact", "review"]);
});

test("the layout puts each lane under the last, with the assignment, its versions and reviews side by side", () => {
	const model = build();
	const layout = layoutSwarmCanvas(model, {}, LIVE);
	const at = (id: string) => {
		const node = layout.nodes[id];
		return node ? [node.x, node.y, node.w, node.h] : undefined;
	};
	// The operator lane, then a coordinator lane that is only its card.
	expect(at("post:8")).toEqual([272, 38, 276, 148]);
	expect(at(memberCardId(COORDINATOR.id))).toEqual([24, 224, 204, 128]);
	// recon: the brief over the message, the assignment, and to its right each
	// version with the review of that version at the same height.
	expect(at("post:1")).toEqual([272, 390, 276, 148]);
	expect(at("post:3")).toEqual([272, 548, 276, 148]);
	expect(at("assignment:assign-1")).toEqual([612, 390, 276, 124]);
	expect(at("artifact:art-1")).toEqual([944, 390, 258, 116]);
	expect(at("review:rev-1")).toEqual([1248, 390, 258, 116]);
	expect(at("artifact:art-2")).toEqual([944, 516, 258, 116]);
	expect(at("review:rev-2")).toEqual([1248, 516, 258, 116]);
	// The member card is centred in a lane that is taller than it.
	expect(at(memberCardId(RECON.id))).toEqual([24, 479, 204, 128]);
	expect(layout.laneBands.map((band) => [band.id, band.x, band.y, band.h])).toEqual([
		["operator", 24, 24, 176],
		[COORDINATOR.id, 24, 210, 156],
		[RECON.id, 24, 376, 334],
		[AUDIT.id, 24, 720, 156],
		["system", 24, 886, 176],
	]);
	expect([layout.width, layout.height, layout.columns]).toEqual([1530, 1086, 1]);
});

test("the lines follow the cards: forward between the columns, and back into the member card for a mention", () => {
	const paths = layoutSwarmCanvas(build(), {}, LIVE).paths;
	const path = (id: string) => paths.find((item) => item.id === id)?.d;
	// Assignment → v1: from the right edge of one to the left edge of the other.
	expect(path("artifact:art-1")).toBe("M 888 452 C 916 452, 916 448, 944 448");
	// The message #3 names the coordinator, whose card is two lanes above.
	expect(path("mention:post-3:m-coordinator")).toBe("M 272 622 C 246 622, 254 288, 228 288");
	expect(paths.map((item) => item.id)).toEqual([
		"artifact:art-1",
		"review:rev-1",
		"artifact:art-2",
		"review:rev-2",
		"rework:rev-1",
		"mention:post-1:m-recon",
		"mention:post-3:m-coordinator",
		"mention:post-9:m-coordinator",
	]);
});

test("measured heights decide the layout: a long review pushes the next version down", () => {
	const layout = layoutSwarmCanvas(build(), { "review:rev-1": { w: 258, h: 300 } }, LIVE);
	expect(layout.nodes["review:rev-1"]?.h).toBe(300);
	expect(layout.nodes["artifact:art-2"]?.y).toBe(700);
	expect(layout.nodes["review:rev-2"]?.y).toBe(700);
	// The lane grew with it.
	expect(layout.laneBands.find((band) => band.id === RECON.id)?.h).toBe(454);
});

test("over columns the lanes continue to the right once a column is filled, in the same order", () => {
	const layout = layoutSwarmCanvas(build(), {}, LIVE, { columns: 2 });
	// The lanes together are 998 high, so the first column takes lanes until it
	// passes 499: operator, coordinator and recon; the rest go to the second.
	const columnOf = (id: string) => layout.laneBands.find((band) => band.id === id)?.x;
	expect([columnOf("operator"), columnOf(RECON.id), columnOf(AUDIT.id), columnOf("system")]).toEqual([24, 24, 1578, 1578]);
	// Inside a column nothing moved: recon's assignment is where it was in one column.
	expect(layout.nodes["assignment:assign-1"]).toMatchObject({ x: 612, y: 390 });
	// The second column starts again at the top.
	expect(layout.nodes[memberCardId(AUDIT.id)]).toMatchObject({ x: 1578, y: 38 });
	expect(layout.nodes["post:9"]).toMatchObject({ x: 1826, y: 204 });
	// The board is two lanes wide and as tall as its taller column.
	expect([layout.width, layout.height, layout.columns]).toEqual([3084, 734, 2]);
	// A line still follows its cards across the columns: #9 names the coordinator.
	const line = layout.paths.find((path) => path.id === "mention:post-9:m-coordinator")?.d;
	expect(line).toBe("M 1826 278 C 1800 278, 254 288, 228 288");
	// Fewer lanes than columns leaves the spare columns empty rather than stretching the board.
	const pair = layoutSwarmCanvas(buildSwarmCanvas([COORDINATOR, AUDIT], [], [], [], []), {}, LIVE, { columns: 4 });
	expect([pair.width, pair.columns]).toEqual([swarmCanvasLaneWidth() * 2 + 72 + 48, 2]);
});

test("the compact form is the same board in narrower columns, where each card is one line", () => {
	const layout = layoutSwarmCanvas(build(), {}, LIVE, { compact: true });
	const at = (id: string) => {
		const node = layout.nodes[id];
		return node ? [node.x, node.y, node.w, node.h] : undefined;
	};
	// Same order, same neighbours; less room taken.
	expect(at("post:1")).toEqual([228, 180, 224, 50]);
	expect(at(memberCardId(RECON.id))).toEqual([24, 206, 172, 54]);
	expect(at("assignment:assign-1")).toEqual([496, 180, 224, 68]);
	expect(at("artifact:art-2")).toEqual([764, 236, 204, 50]);
	expect(at("review:rev-2")).toEqual([1004, 236, 204, 50]);
	expect(layout.laneBands.map((band) => [band.id, band.y, band.h])).toEqual([
		["operator", 24, 66],
		[COORDINATOR.id, 96, 70],
		[RECON.id, 172, 122],
		[AUDIT.id, 300, 70],
		["system", 376, 66],
	]);
	// A lane 1184 wide instead of 1482, and less than half as tall.
	expect([swarmCanvasLaneWidth(true), swarmCanvasLaneWidth(), layout.width, layout.height]).toEqual([1184, 1482, 1232, 466]);
	expect(layout.paths.find((path) => path.id === "artifact:art-1")?.d).toBe("M 720 214 C 742 214, 742 205, 764 205");
});

test("a column is added only where a wide viewport makes the whole board larger", () => {
	// A lane is 1482 wide: on a viewport that is narrower than two lanes, two
	// columns cannot make this board larger...
	expect(swarmCanvasColumns(1086, { w: 1358, h: 524 })).toBe(1);
	// ...but a board that is tall for the viewport is still better in two.
	expect(swarmCanvasColumns(3000, { w: 1358, h: 524 })).toBe(2);
	// A wall of lanes on a wide screen: two columns nearly double the size.
	expect(swarmCanvasColumns(3000, { w: 2560, h: 1300 })).toBe(2);
	expect(swarmCanvasColumns(9000, { w: 2560, h: 1300 }, false, 6)).toBe(3);
	// A short board is one column whatever the screen.
	expect(swarmCanvasColumns(600, { w: 3840, h: 2000 })).toBe(1);
});

test("a replay cursor hides what came after it: cards first, then the lines that would hang", () => {
	const at = (seq: number) => {
		const layout = layoutSwarmCanvas(build(), {}, (card) => card === null || card <= seq);
		return {
			cards: Object.keys(layout.nodes),
			lines: layout.paths.map((path) => path.id),
		};
	};
	// At #4 the first version is in and not yet reviewed.
	expect(at(4)).toEqual({
		cards: [
			memberCardId(COORDINATOR.id),
			"post:1",
			"post:3",
			"assignment:assign-1",
			"artifact:art-1",
			memberCardId(RECON.id),
			memberCardId(AUDIT.id),
		],
		lines: ["artifact:art-1", "mention:post-1:m-recon", "mention:post-3:m-coordinator"],
	});
	// At #5 the rework is asked; the answer (#6) and its review are not there yet.
	expect(at(5).lines).toEqual(["artifact:art-1", "review:rev-1", "mention:post-1:m-recon", "mention:post-3:m-coordinator"]);
	// Before anything was posted only the team is on the canvas.
	expect(at(0)).toEqual({ cards: [memberCardId(COORDINATOR.id), memberCardId(RECON.id), memberCardId(AUDIT.id)], lines: [] });
});

test("an empty board lays the team out and nothing else", () => {
	const layout = layoutSwarmCanvas(buildSwarmCanvas(TEAM, [], [], [], []), {}, LIVE);
	expect(Object.keys(layout.nodes)).toHaveLength(3);
	expect(layout.paths).toEqual([]);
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
