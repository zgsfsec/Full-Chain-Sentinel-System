import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { ARTIFACT_V1, ARTIFACT_V2, ASSETS, ASSIGNMENT, AUDIT, BOARD, COORDINATOR, member, OBJECTS, post, RECON, REVIEW_V1, REVIEW_V2, TEAM, VULN, VULNS } from "../swarm-fixtures.ts";
import type { SentinelSwarmHive, SentinelTeamGoal } from "../types.ts";
import { SwarmCanvas } from "./SwarmCanvas.tsx";

const noop = (): void => {};

function render(
	options: {
		members?: typeof TEAM;
		objects?: typeof OBJECTS;
		posts?: typeof BOARD;
		assignments?: typeof ASSIGNMENT[];
		artifacts?: typeof ARTIFACT_V1[];
		reviews?: typeof REVIEW_V1[];
		locks?: Parameters<typeof SwarmCanvas>[0]["locks"];
		deliveries?: Parameters<typeof SwarmCanvas>[0]["deliveries"];
		goal?: Parameters<typeof SwarmCanvas>[0]["goal"];
		hives?: readonly SentinelSwarmHive[];
		roundLimit?: number;
		vulns?: typeof VULNS;
		assets?: typeof ASSETS;
	} = {},
): string {
	return renderToStaticMarkup(
		<SwarmCanvas
			members={options.members ?? TEAM}
			objects={options.objects ?? OBJECTS}
			posts={options.posts ?? BOARD}
			assignments={options.assignments ?? [ASSIGNMENT]}
			artifacts={options.artifacts ?? [ARTIFACT_V1, ARTIFACT_V2]}
			reviews={options.reviews ?? [REVIEW_V1, REVIEW_V2]}
			locks={options.locks}
			deliveries={options.deliveries}
			goal={options.goal}
			hives={options.hives}
			roundLimit={options.roundLimit}
			vulns={options.vulns}
			assets={options.assets}
			onJumpToPost={noop}
			onOpenAssignment={noop}
			onInspectEvents={noop}
			onOpenLocalBoard={noop}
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
	// Two submissions, two reviews, the rework line, six ownership lines and three mention lines.
	expect(html.match(/class="swarm-edge swarm-edge--/g)).toHaveLength(14);
	// A member's own cards wear the member's role colour; a small board shows its mention lines.
	expect(html.match(/class="swarm-edge swarm-edge--author tone-role-/g)).toHaveLength(6);
	expect(html.match(/class="swarm-edge-group is-mention is-shown"/g)).toHaveLength(3);
	// Each member block is a tinted frame in its member's role colour, with the role and handle as its label.
	expect(html).toContain("swarm-canvas__zone is-lane role-executor");
	expect(texts(html, "swarm-canvas__lane-label")).toEqual([
		"操作员",
		"协调者 · @coordinator",
		"执行者 · @recon",
		"验证者 · @audit",
		"系统",
	]);
});

test("mention lines show on a small board and wait for a selection on a busy one", () => {
	const mentions = [{ raw: "@recon", kind: "member" as const, target: "recon", memberIds: [RECON.id] }];
	const busy = Array.from({ length: 41 }, (_, index) => post(index + 1, { mentions }));
	const html = render({ posts: busy, assignments: [], artifacts: [], reviews: [] });
	expect(html.match(/class="swarm-edge-group is-mention"/g)).toHaveLength(41);
	expect(html).not.toContain("is-mention is-shown");
});

test("an assignment reads left to right in the workflow, and the member's own card sits in its message block below", () => {
	const html = render();
	const assignment = position(html, "assignment:assign-1");
	const v1 = position(html, "artifact:art-1");
	const v2 = position(html, "artifact:art-2");
	const review1 = position(html, "review:rev-1");
	const review2 = position(html, "review:rev-2");
	expect(assignment.left).toBeLessThan(v1.left);
	expect(review1.left - v1.left).toBe(248);
	expect(v2.left - review1.left).toBe(248);
	expect(v1.top).toBe(review1.top);
	expect(v2.top).toBe(review2.top);
	expect(v2.top).toBe(v1.top);
	// The member's card is in its own message block, under the workflow zone.
	const recon = position(html, "member:m-recon");
	expect(recon.top).toBeGreaterThan(assignment.top);
	expect(html).toContain("任务流");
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

test("a derived assignment shows its object, kinds, and a derive line from its source", () => {
	const derived = {
		...ASSIGNMENT,
		id: "assign-2",
		seq: 2,
		title: "派生排查",
		sourceArtifactId: ARTIFACT_V1.id,
		sourceReviewId: null,
	};
	const html = render({ assignments: [ASSIGNMENT, derived] });
	expect(html).toContain("swarm-edge--derive tone-derive");
	expect(html).toContain("派生自：成果 art-1");
	expect(html).toContain("对象：10.0.0.5");
	expect(html).toContain("测试");
	expect(html).toContain("发现");
	// With no object list the cards still render, just without an object label.
	expect(render({ objects: [] })).not.toContain("对象：10.0.0.5");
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

test("a hive-partitioned run shows one status pill per hive", () => {
	const hive = (over: Partial<SentinelSwarmHive>): SentinelSwarmHive => ({
		id: "hive-1",
		engineId: "e1",
		seq: 1,
		name: "Web",
		handle: "web",
		description: null,
		status: "open",
		goal: null,
		closedAt: null,
		closeNote: null,
		createdAt: 1,
		updatedAt: 1,
		...over,
	});
	const goal = (over: Partial<SentinelTeamGoal>): SentinelTeamGoal => ({
		id: "goal-1",
		objective: "把 Web 打进后台",
		criteria: [],
		status: "active",
		roundsUsed: 2,
		noProgressStreak: 0,
		progress: { done: [], todo: [], blockers: [] },
		createdAt: 1,
		updatedAt: 1,
		...over,
	});
	const html = render({
		roundLimit: 5,
		hives: [
			hive({ id: "h1", seq: 1, name: "Web", goal: goal({ roundsUsed: 2 }) }),
			hive({ id: "h2", seq: 2, name: "PWN", handle: "pwn" }),
			hive({ id: "h3", seq: 3, name: "CTF", handle: "ctf", status: "closed", goal: goal({ status: "completed" }), closeNote: "已交付" }),
		],
	});
	expect(html).toContain("蜂巢 Web · Goal 2/5");
	expect(html).toContain("蜂巢 PWN · 待设 Goal");
	expect(html).toContain("蜂巢 CTF · 已结案");
	expect(render()).not.toContain("swarm-canvas__hives");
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

test("a run's findings and assets are cards in the outputs zone, with member, evidence and asset lines", () => {
	const cited = {
		...ARTIFACT_V2,
		evidenceRefs: [
			{ kind: "vuln" as const, ref: VULN.id, label: VULN.label },
			{ kind: "asset" as const, ref: ASSETS[0].asset.label, label: "登录页资产" },
		],
	};
	const html = render({ artifacts: [ARTIFACT_V1, cited], vulns: VULNS, assets: ASSETS });
	expect(html.match(/class="swarm-cc /g)).toHaveLength(14);
	expect(html).toContain("swarm-cc swarm-cc--vuln sev-high");
	expect(html).toContain("swarm-cc swarm-cc--asset tone-success");
	expect(html).toContain("协作产出");
	expect(html).toContain("登录接口路径穿越");
	expect(html).toContain("登录页");
	expect(html).toContain("swarm-canvas__zone is-outputs");
	expect(html).toContain("swarm-edge--evidence tone-flow");
	expect(html).toContain("swarm-edge--asset tone-derive");
	// The run's output counts are part of the board figures.
	expect(html).toContain("漏洞 1");
	expect(html).toContain("资产 1");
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

test("renders resource locks, delivery badges, member workspace/usage, object filter, and Goal pill on the canvas", () => {
	const html = render({
		members: [
			{ ...RECON, workspace: "recon-ws", usage: { input: 1200, output: 300, total: 1500, cost: 0.01 } },
			AUDIT,
			COORDINATOR,
		],
		locks: [
			{
				engineId: "e1",
				resourceKey: "account:admin",
				ownerMemberId: RECON.id,
				ownerName: RECON.name,
				assignmentId: ASSIGNMENT.id,
				acquiredAt: 10,
			},
		],
		deliveries: [
			{
				id: "d1",
				engineId: "e1",
				postId: BOARD[0].id,
				postSeq: BOARD[0].seq,
				recipientMemberId: RECON.id,
				status: "pending",
				createdAt: 10,
				deliveredAt: null,
				ackedAt: null,
			},
		],
		goal: {
			id: "g1",
			objective: "完成全部接口验证",
			criteria: ["c1"],
			status: "active",
			roundsUsed: 1,
			noProgressStreak: 0,
			progress: { done: [], todo: ["c1"], blockers: [] },
			createdAt: 1,
			updatedAt: 1,
		},
		roundLimit: 3,
	});
	expect(html).toContain("recon-ws");
	expect(html).toContain("1.5k tok");
	expect(html).toContain("锁 1");
	expect(html).toContain("待读 1");
	expect(html).toContain("全部对象");
	expect(html).toContain("Goal");
});
