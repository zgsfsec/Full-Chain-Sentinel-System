import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { ARTIFACT_V1, ARTIFACT_V2, ASSIGNMENT, AUDIT, BOARD, COORDINATOR, member, RECON, REVIEW_V1, REVIEW_V2, TEAM } from "../swarm-fixtures.ts";
import { SwarmCanvas } from "./SwarmCanvas.tsx";

const noop = (): void => {};

function render(options: { members?: typeof TEAM; posts?: typeof BOARD; assignments?: typeof ASSIGNMENT[]; artifacts?: typeof ARTIFACT_V1[]; reviews?: typeof REVIEW_V1[] } = {}): string {
	return renderToStaticMarkup(
		<SwarmCanvas
			members={options.members ?? TEAM}
			posts={options.posts ?? BOARD}
			assignments={options.assignments ?? [ASSIGNMENT]}
			artifacts={options.artifacts ?? [ARTIFACT_V1, ARTIFACT_V2]}
			reviews={options.reviews ?? [REVIEW_V1, REVIEW_V2]}
			onJumpToPost={noop}
			onOpenAssignment={noop}
			onInspectEvents={noop}
			onOpenSession={noop}
			onTalkToCoordinator={noop}
		/>,
	);
}

/** Where a card sits, read from the opening tag of the server-rendered card (a line carries the same id). */
function position(html: string, id: string): { left: number; top: number } {
	let tag = "";
	for (let from = 0; ; from += 1) {
		const at = html.indexOf(`data-id="${id}"`, from);
		if (at < 0) break;
		const candidate = html.slice(html.lastIndexOf("<", at), html.indexOf(">", at));
		if (candidate.startsWith("<article")) {
			tag = candidate;
			break;
		}
	}
	const left = /left:(-?[\d.]+)px/.exec(tag)?.[1];
	const top = /top:(-?[\d.]+)px/.exec(tag)?.[1];
	if (left === undefined || top === undefined) throw new Error(`card ${id} has no position`);
	return { left: Number(left), top: Number(top) };
}

/** The text of the elements of one class, tags stripped. */
function texts(html: string, className: string): string[] {
	return [...html.matchAll(new RegExp(`class="${className}[^"]*"[^>]*>(.*?)</(?:div|article|button|span)>`, "gs"))].map((match) =>
		match[1].replace(/<[^>]*>/g, ""),
	);
}

test("every member, post, assignment, artifact and review is a card, and every relation between them a line", () => {
	const html = render();
	// Three members, four posts (the brief, a message, the operator's request, the system notice),
	// an assignment, two versions and two reviews.
	expect(html.match(/class="swarm-cc /g)).toHaveLength(12);
	// Two submissions, two reviews, the rework line and three mention lines: see the canvas model tests.
	expect(html.match(/class="swarm-edge swarm-edge--/g)).toHaveLength(8);
	// A lane each, named for who it belongs to, in role order.
	expect(texts(html, "swarm-canvas__lane-label")).toEqual(["操作员", "@coordinator", "执行者 · @recon", "验证者 · @audit", "系统"]);
});

test("an assignment reads left to right: the assignment, its versions, and the review of each version beside it", () => {
	const html = render();
	const assignment = position(html, "assignment:assign-1");
	const v1 = position(html, "artifact:art-1");
	const v2 = position(html, "artifact:art-2");
	const review1 = position(html, "review:rev-1");
	const review2 = position(html, "review:rev-2");
	expect(assignment.left).toBeLessThan(v1.left);
	expect(review1.left - v1.left).toBe(304);
	expect(v1.top).toBe(review1.top);
	expect(v2.top).toBe(review2.top);
	expect(v2.top).toBeGreaterThan(v1.top);
	// All of it in the owner's lane, to the right of the member card. The card is
	// centred in the lane, so the work starts above it.
	const recon = position(html, "member:m-recon");
	expect(v1.left).toBeGreaterThan(recon.left);
	expect(v1.top).toBeLessThan(recon.top);
});

test("a card says what it is: who wrote it, what state it is in and what it is about", () => {
	const html = render();
	for (const expected of [
		"#3",
		"@recon",
		"协作消息",
		"登录接口已定位",
		"已通过",
		"负责人",
		"验证",
		"@audit",
		"成果 v1",
		"已被新版本取代",
		"成果 v2",
		"需返工",
		"复核通过",
		"缺少服务端响应",
	])
		expect(html, expected).toContain(expected);
	// The Markdown of a post is not shown as markup on a card.
	expect(html).not.toContain("**");
});

test("the team panel lists each member with its state and its last post in words, not identifiers", () => {
	const html = render();
	const panel = html.slice(html.indexOf("swarm-canvas__team"), html.indexOf("</aside>"));
	expect(panel.match(/class="swarm-canvas__member /g)).toHaveLength(3);
	for (const expected of ["成员状态", "工作中 0 / 共 3", "提交成果 v2：「登录面排查」", "复核 复核通过：「登录面排查」"])
		expect(panel, expected).toContain(expected);
	expect(panel).not.toContain("assign-1");
});

test("a member held back by a model or quota error says so, on its card and in the panel", () => {
	const html = render({ members: [{ ...RECON, status: "waiting", stateReason: "quota_error", stateDetail: "HTTP 429 Too Many Requests" }, AUDIT, COORDINATOR] });
	expect(html.match(/额度\/限流/g)).toHaveLength(2);
	expect(html).toContain("HTTP 429 Too Many Requests");
});

test("a member that was removed keeps its lane and its history, marked as removed", () => {
	const html = render({ members: [{ ...RECON, status: "removed", stateReason: "removed", removedAt: 9 }, AUDIT, COORDINATOR] });
	expect(html).toContain("swarm-cc--member role-executor is-removed");
	expect(html).toContain("成果 v2");
});

test("with no team and no board there is nothing to draw; a team that has not posted is the members and nothing else", () => {
	expect(render({ members: [], posts: [], assignments: [], artifacts: [], reviews: [] })).toContain("黑板暂无消息");
	const quiet = render({ posts: [], assignments: [], artifacts: [], reviews: [] });
	expect(quiet.match(/class="swarm-cc /g)).toHaveLength(3);
	expect(quiet.match(/class="swarm-edge swarm-edge--/g)).toBeNull();
});

test("the controls are there: zoom and fit, tidy, search, filters by kind and role, the replay bar and the team panel", () => {
	const html = render();
	// Zoom out, the percentage, zoom in, fit and tidy up.
	const zoom = html.slice(html.indexOf("swarm-canvas__zoom"), html.indexOf("swarm-canvas__tools"));
	expect(zoom.match(/<button/g)).toHaveLength(5);
	expect(zoom).toContain('title="适应画布"');
	for (const expected of ["搜索成员、消息、分工…", "全部", "复核", "全部角色", "实时", "成员状态"])
		expect(html, expected).toContain(expected);
	// The board's figures count what is on it.
	expect(html).toContain("成员 3");
	expect(html).toContain("复核 2");
});

test("a post that stands for an entity nobody lists any more is still a card", () => {
	const orphan = member({ id: "m-old", name: "old", handle: "old", status: "removed", stateReason: "removed" });
	const html = render({ members: [orphan], posts: [{ ...BOARD[3], authorMemberId: "m-old", authorName: "old", artifactId: "art-gone" }] });
	expect(html.match(/class="swarm-cc swarm-cc--post/g)).toHaveLength(1);
});

test("a post is signed with its member's handle, or with the role when the operator or the system wrote it", () => {
	const html = render();
	// Post cards in board order: #1 by the coordinator, #3 by @recon, #8 the operator, #9 the system.
	expect(texts(html, "swarm-cc__author")).toEqual(["@coordinator", "@recon", "操作员", "系统"]);
});

test("the minimap's window stops at the edge of the board; with no viewport there is none", () => {
	const html = render();
	const rect = /<rect class="swarm-canvas__minimap-view" x="([\d.-]+)" y="([\d.-]+)" width="([\d.-]+)" height="([\d.-]+)"><\/rect>/.exec(
		html,
	);
	if (!rect) throw new Error("the minimap has no window");
	// Before the first measurement the view sits above and left of the board: nothing of the board is shown.
	expect(rect.slice(1).map(Number)).toEqual([0, 0, 0, 0]);
});
