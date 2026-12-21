/**
 * The workspace of one Swarm run.
 *
 * The operator's one channel is the coordinator: the conversation with it has
 * a tab of its own, and the box to write in exists nowhere else.
 */

import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { ARTIFACT_V1, ARTIFACT_V2, ASSIGNMENT, BOARD, COORDINATOR, OBJECT, REVIEW_V1, REVIEW_V2, TEAM } from "../swarm-fixtures.ts";
import type { SentinelEngine, SentinelSubagentEvent, SentinelTeamGoal } from "../types.ts";
import { EnginePage, TeamGoalDetail } from "./EnginePage.tsx";

const noop = (): void => {};

function engine(over: Partial<SentinelEngine> = {}): SentinelEngine {
	return {
		id: "e1",
		architecture: "swarm",
		kind: "engagement",
		brief: null,
		goal: null,
		projectId: "p1",
		projectName: "靶场",
		name: "内网打点",
		status: "running",
		pauseNote: null,
		targets: [],
		doctrines: [],
		presetIds: [],
		presetOptional: true,
		limits: { concurrency: 2, roundLimit: 10, tokenLimit: null, timeLimitMin: null, maxRetries: 1 },
		gateMode: "auto",
		capabilities: { droid: false, ios: false, credentials: false, localBoard: true, hives: false },
		createdAt: 0,
		startedAt: 0,
		endedAt: null,
		schedule: null,
		report: null,
		reportVersions: [],
		reportTemplate: null,
		objects: [OBJECT],
		members: TEAM,
		assignments: [ASSIGNMENT],
		artifacts: [ARTIFACT_V1, ARTIFACT_V2],
		reviews: [REVIEW_V1, REVIEW_V2],
		postCount: BOARD.length,
		tasks: [],
		...over,
	};
}

/** What the operator said, what the coordinator did about it, and what it answered. */
const CONVERSATION: SentinelSubagentEvent[] = [
	{ seq: 1, at: 1, kind: "text", from: "operator", text: "补充越权检查" },
	{ seq: 2, at: 2, kind: "tool_start", toolName: "swarm_assign", args: { title: "越权排查" } },
	{ seq: 3, at: 3, kind: "tool_end", toolName: "swarm_assign", output: "ok" },
	{ seq: 4, at: 4, kind: "text", text: "已把「越权排查」交给 @recon。" },
];

function workspace(run: SentinelEngine, events: SentinelSubagentEvent[] = CONVERSATION, tab?: string): string {
	return renderToStaticMarkup(
		<EnginePage
			initialBoardId={run.id}
			initialWorkspaceTab={tab}
			engines={[run]}
			doctrines={[]}
			presets={[]}
			onSend={noop}
			onError={noop}
			boards={{ [run.id]: { engineId: run.id, posts: BOARD, deliveries: [], locks: [], vulns: [], assets: [] } }}
			commanderEvents={{ [run.id]: events }}
			memberEvents={{}}
			localBoards={{}}
			taskEvents={{}}
			onOpenBoard={noop}
			onOpenLocalBoard={noop}
			onOpenMemberEvents={noop}
			onOpenMemberSession={noop}
			onOpenTaskEvents={noop}
			onOpenTaskSession={noop}
			onOpenCommanderEvents={noop}
			hasProject
			project={null}
			onSaveDoctrine={async () => null}
			judgeAvailable={false}
		/>,
	);
}

/** The buttons of the tab strip: the markup of each label, and its text. */
function tabs(html: string): Array<{ html: string; text: string }> {
	return [...html.matchAll(/<div[^>]*role="tab"[^>]*>(.*?)<\/div><\/div>/g)].map((match) => ({
		html: match[1],
		text: match[1].replace(/<[^>]*>/g, ""),
	}));
}

const BOX = 'aria-label="给协调者的指令"';

test("the workspace has four tabs, and the box to write to the coordinator is only in the tab named for it", () => {
	const canvas = workspace(engine());
	expect(tabs(canvas).map((tab) => tab.text)).toEqual(["协作画板", "消息 (9)", "成员 (3)", "协调者"]);
	// Unopened tabs are not mounted: the canvas has no box, and no other pane is in the markup.
	expect(canvas).not.toContain(BOX);
	expect([...canvas.matchAll(/role="tabpanel"/g)]).toHaveLength(1);
	const coordinator = workspace(engine(), CONVERSATION, "coordinator");
	expect(coordinator.match(new RegExp(BOX, "g"))).toHaveLength(1);
	const box = coordinator.indexOf(BOX);
	const panes = [...coordinator.matchAll(/role="tabpanel"/g)].map((match) => match.index ?? -1);
	expect(panes).toHaveLength(1);
	expect(panes[0]).toBeLessThan(box);
});

test("the tab shows what the operator said, what the coordinator did about it, and what it answered", () => {
	const html = workspace(engine(), CONVERSATION, "coordinator");
	const pane = html.slice(html.lastIndexOf('role="tabpanel"'));
	// The operator's words come first, the answer is above the box.
	expect(pane.indexOf("补充越权检查")).toBeLessThan(pane.indexOf("已把「越权排查」交给 @recon。"));
	expect(pane.indexOf("已把「越权排查」交给 @recon。")).toBeLessThan(pane.indexOf(BOX));
	// The step it took in between is named.
	expect(pane).toContain("swarm_assign");
});

test("the tab carries a dot while the coordinator works, and none while it waits", () => {
	const working = workspace(
		engine({ members: [{ ...COORDINATOR, status: "working", stateReason: "working" }, ...TEAM.slice(1)] }),
	);
	expect(tabs(working)[3].html).toContain("ant-badge");
	expect(tabs(workspace(engine()))[3].html).not.toContain("ant-badge");
});

test("a paused run keeps the conversation readable and the box closed", () => {
	const html = workspace(engine({ status: "paused" }), CONVERSATION, "coordinator");
	expect(html).toContain("工程未运行，暂时不能对话");
	expect(html).toMatch(/<textarea[^>]*disabled=""[^>]*>/);
});

test("a team shows its final conclusion and has no add-targets control", () => {
	const html = workspace(
		engine({
			kind: "team",
			brief: "整理接口文档",
			report: "# 最终结论\n\n接口文档缺少鉴权说明。",
			reportVersions: [{ version: 1, createdAt: 1 }],
		}),
	);
	expect(html).toContain("查看最终结论");
	expect(html).not.toContain("查看总报告");
	expect(html).not.toContain("追加目标");
	expect(html).toContain("蜂群");
});

test("a team Goal lives in the coordinator tab, with a header pill that opens a details drawer", () => {
	const goal: SentinelTeamGoal = {
		id: "goal-1",
		objective: "整理仓库接口文档并补齐鉴权说明",
		criteria: ["列出缺失的鉴权说明", "给出每一条的证据位置"],
		status: "active",
		roundsUsed: 1,
		noProgressStreak: 0,
		progress: { done: ["整理完接口目录"], todo: ["补充鉴权说明"], blockers: [] },
		createdAt: 1,
		updatedAt: 2,
	};
	const team = engine({ kind: "team", brief: "整理接口文档", goal });
	// The Goal no longer sits above the tabs: other tabs do not show it at all.
	const canvas = workspace(team, CONVERSATION, "canvas");
	expect(canvas).not.toContain("Goal · 进行中");
	expect(canvas).not.toContain("整理仓库接口文档并补齐鉴权说明");
	expect(canvas).not.toContain("engine-team-goal__pill");
	// The coordinator tab puts the pill in its panel header and the drawer in the panel.
	const html = workspace(team, CONVERSATION, "coordinator");
	const pane = html.slice(html.lastIndexOf('role="tabpanel"'));
	expect(pane).toContain("Goal · 进行中");
	expect(pane).toContain("整理仓库接口文档并补齐鉴权说明");
	expect(pane).toContain("自动续跑 1/10 轮");
	expect(pane).toContain("验收标准 2");
	expect(pane).toContain("engine-team-goal__pill");
	expect(pane).toContain('aria-expanded="false"');
	expect(pane).toContain('aria-controls="');
	expect(pane).toContain('aria-haspopup="dialog"');
	expect(pane).toContain('role="dialog"');
	expect(pane).toContain('aria-hidden="true"');
	expect(pane).toContain('inert=""');
	expect(pane).toContain("已完成 1");
	expect(pane).toContain("待办 1");
	expect(pane).toContain("列出缺失的鉴权说明");
	// The Goal pill and drawer content come after the tab panel starts.
	expect(pane.indexOf("engine-team-goal__pill")).toBeGreaterThan(pane.indexOf("协调者"));

	// An engagement and a team without a Goal show no pill, even on the coordinator tab.
	const engagement = workspace(engine(), CONVERSATION, "coordinator");
	expect(engagement).not.toContain("engine-team-goal__pill");
	expect(engagement).not.toContain("role=\"dialog\"");
	expect(engagement).not.toContain("Goal · ");
	const teamWithoutGoal = workspace(
		engine({ kind: "team", brief: "整理接口文档", goal: null }),
		CONVERSATION,
		"coordinator",
	);
	expect(teamWithoutGoal).not.toContain("engine-team-goal__pill");
	expect(teamWithoutGoal).not.toContain("role=\"dialog\"");
});

test("the Goal detail renders criteria, progress, completion evidence and blockers", () => {
	const completed: SentinelTeamGoal = {
		id: "goal-1",
		objective: "整理接口文档",
		criteria: ["列出缺失的鉴权说明"],
		status: "completed",
		roundsUsed: 2,
		noProgressStreak: 0,
		progress: { done: ["已整理"], todo: [], blockers: [] },
		completion: {
			summary: "全部整理完成",
			evidence: ["/work/evidence/docs.md"],
			criteria: [{ criterion: "列出缺失的鉴权说明", met: true, evidence: "/work/evidence/docs.md#auth" }],
			at: 10,
		},
		createdAt: 1,
		updatedAt: 10,
	};
	const completedHtml = renderToStaticMarkup(<TeamGoalDetail goal={completed} roundLimit={5} />);
	expect(completedHtml).toContain("整理接口文档");
	expect(completedHtml).toContain("自动续跑 2/5 轮");
	expect(completedHtml).toContain("列出缺失的鉴权说明");
	expect(completedHtml).toContain("完成结论");
	expect(completedHtml).toContain("全部整理完成");
	expect(completedHtml).toContain("满足：列出缺失的鉴权说明 —— /work/evidence/docs.md#auth");
	expect(completedHtml).toContain("/work/evidence/docs.md");

	const blocked: SentinelTeamGoal = {
		...completed,
		status: "blocked",
		pauseReason: "limit",
		completion: undefined,
		blocked: { reason: "缺少仓库访问权限", evidence: ["403 Forbidden"], at: 20 },
	};
	const blockedHtml = renderToStaticMarkup(<TeamGoalDetail goal={blocked} roundLimit={5} />);
	expect(blockedHtml).toContain("上次暂停：轮数上限");
	expect(blockedHtml).toContain("阻塞原因：缺少仓库访问权限");
	expect(blockedHtml).toContain("403 Forbidden");
});

test("the Goal pill reflects completed and blocked states, with their evidence inside the drawer", () => {
	const completed: SentinelTeamGoal = {
		id: "goal-2",
		objective: "整理接口文档",
		criteria: ["列出缺失的鉴权说明"],
		status: "completed",
		roundsUsed: 2,
		noProgressStreak: 0,
		progress: { done: ["已整理"], todo: [], blockers: [] },
		completion: {
			summary: "全部整理完成",
			evidence: ["/work/evidence/docs.md"],
			criteria: [{ criterion: "列出缺失的鉴权说明", met: true, evidence: "/work/evidence/docs.md#auth" }],
			at: 10,
		},
		createdAt: 1,
		updatedAt: 10,
	};
	const completedHtml = workspace(
		engine({ kind: "team", brief: "整理接口文档", goal: completed }),
		CONVERSATION,
		"coordinator",
	);
	expect(completedHtml).toContain("Goal · 已完成");
	expect(completedHtml).toContain("engine-team-goal__pill is-completed");
	expect(completedHtml).toContain("完成结论");
	expect(completedHtml).toContain("全部整理完成");

	const blocked: SentinelTeamGoal = {
		...completed,
		id: "goal-3",
		status: "blocked",
		pauseReason: "no-progress",
		completion: undefined,
		blocked: { reason: "缺少仓库访问权限", evidence: ["403 Forbidden"], at: 20 },
	};
	const blockedHtml = workspace(
		engine({ kind: "team", brief: "整理接口文档", goal: blocked }),
		CONVERSATION,
		"coordinator",
	);
	expect(blockedHtml).toContain("Goal · 已阻塞");
	expect(blockedHtml).toContain("engine-team-goal__pill is-blocked");
	expect(blockedHtml).toContain("上次暂停：空转熔断");
	expect(blockedHtml).toContain("阻塞原因：缺少仓库访问权限");
	expect(blockedHtml).toContain("403 Forbidden");
});

test("a stopped team offers continue while a stopped engagement stays final", () => {
	const stoppedTeam = workspace(
		engine({ kind: "team", brief: "整理接口文档", status: "stopped", startedAt: 1, endedAt: 2, reportTemplate: null }),
	);
	expect(stoppedTeam).toMatch(/继\s*续/);
	const stoppedEngagement = workspace(engine({ status: "stopped", startedAt: 1, endedAt: 2 }));
	expect(stoppedEngagement).not.toMatch(/继\s*续/);
});

test("a legacy run is read-only history, with nothing to write in", () => {
	const html = workspace(engine({ architecture: "legacy", members: [], assignments: [], artifacts: [], reviews: [] }));
	expect(tabs(html).map((tab) => tab.text)).toEqual(["历史指挥官记录", "历史任务 (0)"]);
	expect(html).not.toContain(BOX);
});
