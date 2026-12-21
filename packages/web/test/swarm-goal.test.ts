import { describe, expect, test } from "vitest";
import {
	advanceTeamGoal,
	blockTeamGoal,
	buildTeamGoalContinuationPrompt,
	completeTeamGoal,
	createTeamGoal,
	formatTeamGoal,
	markTeamGoalAutoPaused,
	normalizeTeamGoal,
	normalizeTeamGoalCriteria,
	normalizeTeamGoalRoundLimit,
	recordTeamGoalProgress,
	recordTeamGoalRound,
	resumeTeamGoal,
	sameTeamGoalCriterion,
	startTeamGoalRound,
	TEAM_GOAL_MAX_CRITERIA,
	TEAM_GOAL_NO_PROGRESS_LIMIT,
	teamGoalPauseLabel,
	teamGoalStatusLabel,
} from "../src/swarm-goal.ts";

function goal() {
	return createTeamGoal({
		id: "goal-1",
		objective: "整理接口文档",
		criteria: ["列出缺失的鉴权说明", "给出证据位置"],
		at: 100,
	});
}

describe("team goal state machine", () => {
	test("criteria are trimmed, deduplicated past numbering and capped", () => {
		expect(
			normalizeTeamGoalCriteria([
				"  1. 列出缺失的鉴权说明 ",
				"2、列出缺失的鉴权说明",
				"",
				"   ",
				"给出证据位置",
				"给出 证据位置",
			]),
		).toEqual(["1. 列出缺失的鉴权说明", "给出证据位置"]);
		const many = Array.from({ length: TEAM_GOAL_MAX_CRITERIA + 5 }, (_, index) => `标准 ${index + 1}`);
		expect(normalizeTeamGoalCriteria(many)).toHaveLength(TEAM_GOAL_MAX_CRITERIA);
		expect(sameTeamGoalCriterion("1. 列出缺失的鉴权说明", "列出缺失的鉴权说明")).toBe(true);
		expect(sameTeamGoalCriterion("列出缺失的鉴权说明", "给出证据位置")).toBe(false);
		expect(normalizeTeamGoalRoundLimit(0)).toBe(1);
		expect(normalizeTeamGoalRoundLimit(3.4)).toBe(3);
		expect(normalizeTeamGoalRoundLimit(Number.NaN)).toBe(1);
	});

	test("a new goal starts active with empty progress", () => {
		const created = goal();
		expect(created).toMatchObject({
			id: "goal-1",
			objective: "整理接口文档",
			criteria: ["列出缺失的鉴权说明", "给出证据位置"],
			status: "active",
			roundsUsed: 0,
			noProgressStreak: 0,
			progress: { done: [], todo: [], blockers: [] },
			createdAt: 100,
			updatedAt: 100,
		});
		expect(created.pauseReason).toBeUndefined();
	});

	test("a persisted goal is validated and corrupt columns become null", () => {
		expect(normalizeTeamGoal(null)).toBeNull();
		expect(normalizeTeamGoal({ id: "x", objective: "o", status: "running" })).toBeNull();
		const restored = normalizeTeamGoal({
			...goal(),
			roundsUsed: -3,
			noProgressStreak: 2,
			pauseReason: "no-progress",
			progress: { done: ["a"], todo: ["b"], blockers: [] },
		});
		expect(restored).toMatchObject({
			roundsUsed: 0,
			noProgressStreak: 2,
			pauseReason: "no-progress",
			progress: { done: ["a"], todo: ["b"], blockers: [] },
		});
		expect(normalizeTeamGoal({ ...goal(), pauseReason: "other" })?.pauseReason).toBeUndefined();
	});

	test("progress updates trim lists and keep the goal active", () => {
		const updated = recordTeamGoalProgress(
			goal(),
			{ done: [" 已完成项 ", " "], todo: ["待办项"], blockers: [" 阻塞项 "] },
			200,
		);
		expect(updated.progress).toEqual({ done: ["已完成项"], todo: ["待办项"], blockers: ["阻塞项"] });
		expect(updated.status).toBe("active");
		expect(updated.updatedAt).toBe(200);
	});

	test("auto rounds count budget and consecutive empty rounds separately", () => {
		expect(advanceTeamGoal(goal(), 2)).toEqual({ action: "continue" });
		const started = startTeamGoalRound(goal(), 110);
		expect(started.roundsUsed).toBe(1);
		expect(startTeamGoalRound(started, 120).roundsUsed).toBe(2);
		expect(advanceTeamGoal(startTeamGoalRound(started, 120), 2)).toEqual({ action: "pause", reason: "limit" });

		let streak = goal();
		for (let index = 0; index < TEAM_GOAL_NO_PROGRESS_LIMIT - 1; index += 1) {
			streak = recordTeamGoalRound(streak, false, 130 + index);
			expect(advanceTeamGoal(streak, 10)).toEqual({ action: "continue" });
		}
		streak = recordTeamGoalRound(streak, false, 140);
		expect(streak.noProgressStreak).toBe(TEAM_GOAL_NO_PROGRESS_LIMIT);
		expect(advanceTeamGoal(streak, 10)).toEqual({ action: "pause", reason: "no-progress" });
		// A round that changes board state resets the fuse.
		expect(recordTeamGoalRound(streak, true, 150).noProgressStreak).toBe(0);

		// The round budget is reported before the fuse when both are exhausted.
		const both = { ...streak, roundsUsed: 3 };
		expect(advanceTeamGoal(both, 3)).toEqual({ action: "pause", reason: "limit" });
		const paused = { ...goal(), status: "completed" as const };
		expect(advanceTeamGoal(paused, 10)).toEqual({ action: "stop" });
		expect(recordTeamGoalRound(paused, false, 160)).toEqual(paused);
	});

	test("an automatic pause keeps its reason and an operator resume decides the new budget", () => {
		const autoLimit = markTeamGoalAutoPaused({ ...goal(), roundsUsed: 5 }, "limit", 200);
		expect(autoLimit.pauseReason).toBe("limit");
		expect(resumeTeamGoal(autoLimit, 210)).toMatchObject({
			roundsUsed: 0,
			noProgressStreak: 0,
			updatedAt: 210,
		});
		expect(resumeTeamGoal(autoLimit, 210).pauseReason).toBeUndefined();

		const autoFuse = markTeamGoalAutoPaused({ ...goal(), roundsUsed: 2, noProgressStreak: 3 }, "no-progress", 220);
		expect(resumeTeamGoal(autoFuse, 230)).toMatchObject({ roundsUsed: 0, noProgressStreak: 0 });

		// A manual pause left no pauseReason, so the rounds already spent stay spent.
		const manual = { ...goal(), roundsUsed: 2, noProgressStreak: 1 };
		expect(resumeTeamGoal(manual, 240)).toMatchObject({ roundsUsed: 2, noProgressStreak: 0 });
		const completed = { ...goal(), status: "completed" as const };
		expect(resumeTeamGoal(completed, 250)).toBe(completed);
	});

	test("completion and blocking close the goal with their evidence", () => {
		const completion = {
			summary: "全部完成",
			evidence: ["/work/docs.md"],
			criteria: [
				{ criterion: "列出缺失的鉴权说明", met: true, evidence: "/work/docs.md#auth" },
				{ criterion: "给出证据位置", met: true, evidence: "/work/docs.md#locations" },
			],
			at: 300,
		};
		const completed = completeTeamGoal(markTeamGoalAutoPaused(goal(), "limit", 290), completion);
		expect(completed).toMatchObject({
			status: "completed",
			completion,
			endedAt: 300,
			updatedAt: 300,
		});
		expect(completed.pauseReason).toBeUndefined();

		const blocked = blockTeamGoal(goal(), "仓库权限不足", [" 403 Forbidden ", " "], 400);
		expect(blocked).toMatchObject({
			status: "blocked",
			blocked: { reason: "仓库权限不足", evidence: ["403 Forbidden"], at: 400 },
			progress: { blockers: ["仓库权限不足"] },
			endedAt: 400,
		});
		expect(blockTeamGoal(blocked, "仓库权限不足", ["x"], 410).progress.blockers).toEqual(["仓库权限不足"]);
	});

	test("formatters expose status, budget, criteria and evidence", () => {
		expect(teamGoalStatusLabel("active")).toBe("进行中");
		expect(teamGoalStatusLabel("completed")).toBe("已完成");
		expect(teamGoalStatusLabel("blocked")).toBe("已阻塞");
		expect(teamGoalPauseLabel("limit")).toBe("轮数上限");
		expect(teamGoalPauseLabel("no-progress")).toBe("空转熔断");
		expect(teamGoalPauseLabel(undefined)).toBe("");

		const active = formatTeamGoal(markTeamGoalAutoPaused({ ...goal(), roundsUsed: 1 }, "no-progress", 120), 5);
		expect(active).toContain("【Goal · 进行中】自动续跑 1/5 轮（上次暂停：空转熔断）");
		expect(active).toContain("Goal ID：goal-1");
		expect(active).toContain("1. 列出缺失的鉴权说明");
		expect(active).toContain("- 待办：（无）");

		const blocked = formatTeamGoal(blockTeamGoal(goal(), "权限不足", ["403"], 400), 5);
		expect(blocked).toContain("【Goal · 已阻塞】");
		expect(blocked).toContain("阻塞原因：权限不足");
		expect(blocked).toContain("阻塞证据：403");

		const completed = formatTeamGoal(
			completeTeamGoal(goal(), {
				summary: "全部完成",
				evidence: ["/work/docs.md"],
				criteria: [{ criterion: "列出缺失的鉴权说明", met: true, evidence: "/work/docs.md#auth" }],
				at: 300,
			}),
			5,
		);
		expect(completed).toContain("【Goal · 已完成】");
		expect(completed).toContain("完成结论：全部完成");
		expect(completed).toContain("1. [满足] 列出缺失的鉴权说明 — /work/docs.md#auth");
	});

	test("the continuation prompt states the round, goal, situation and closing rules", () => {
		const prompt = buildTeamGoalContinuationPrompt({
			goal: startTeamGoalRound(goal(), 500),
			roundLimit: 5,
			situation: "全队当前静默且无未结案分工。",
			finishLabel: "最终结论",
		});
		expect(prompt).toContain("【Goal 自动续跑】第 1/5 轮");
		expect(prompt).toContain("目标：整理接口文档");
		expect(prompt).toContain("全队当前静默且无未结案分工。");
		expect(prompt).toContain("swarm_goal_progress");
		expect(prompt).toContain("swarm_goal_complete");
		expect(prompt).toContain("swarm_goal_blocked");
		expect(prompt).toContain("提交最终结论");
		expect(prompt).toContain(`连续 ${TEAM_GOAL_NO_PROGRESS_LIMIT} 轮没有任何新进展`);
		expect(prompt).toContain("当前已用 1 轮");
		expect(prompt.indexOf("目标：整理接口文档")).toBeLessThan(prompt.indexOf("当前团队情况："));
	});

	test("the continuation prompt carries the conclusion digest and points to it first", () => {
		const digest = "【结论摘要】（自动汇总自成果与复核，供参考）\n已确认（1 项）：\n- a1「排查」：无问题";
		const prompt = buildTeamGoalContinuationPrompt({
			goal: startTeamGoalRound(goal(), 500),
			roundLimit: 5,
			situation: "全队当前静默且无未结案分工。",
			finishLabel: "最终结论",
			digest,
		});
		expect(prompt).toContain(digest);
		expect(prompt).toContain("先看【结论摘要】");
		expect(prompt.indexOf(digest)).toBeLessThan(prompt.indexOf("当前团队情况："));
	});

	test("a hive continuation prompt scopes the round to one hive and requires closing it before finish", () => {
		const prompt = buildTeamGoalContinuationPrompt({
			goal: startTeamGoalRound(goal(), 500),
			roundLimit: 5,
			situation: "全队当前静默且无未结案分工。",
			finishLabel: "总报告",
			scopeLabel: "challenge-3",
			hiveMode: true,
		});
		expect(prompt).toContain("【Goal 自动续跑】[challenge-3] 第 1/5 轮");
		expect(prompt).toContain("当前续跑范围：蜂巢「challenge-3」");
		expect(prompt).toContain("与其他蜂巢隔离");
		expect(prompt).toContain('hive="challenge-3"');
		expect(prompt).toContain('swarm_goal_complete（hive="challenge-3"）');
		expect(prompt).toContain('swarm_hive_close（hive="challenge-3"）');
		expect(prompt).toContain("只有全部蜂巢都已结案后才调用 swarm_finish");
		expect(prompt).not.toContain("再调用 swarm_finish 提交总报告。");
	});
});
