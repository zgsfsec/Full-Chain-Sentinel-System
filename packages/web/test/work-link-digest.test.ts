import { expect, test, vi } from "vitest";
import { renderTaskWorkLinkDigest, taskWorkLinkDigest, taskWorkLinkOwnerIds } from "../src/work-link-digest.ts";
import type { WorkProcesses } from "../src/work-process.ts";
import type { WorkNode, WorkProcessRef } from "../src/work-process-types.ts";

const ref: WorkProcessRef = { projectId: "p1", kind: "engine", id: "e1" };

function node(input: Partial<WorkNode> & Pick<WorkNode, "id" | "ownerId" | "parentId" | "kind">): WorkNode {
	return {
		title: input.id,
		intent: "",
		intentBasis: "unknown",
		status: "unknown",
		actions: [],
		outcomes: [],
		evidenceIds: [],
		confidence: null,
		startedAt: 0,
		updatedAt: 0,
		revision: 1,
		...input,
	};
}

function graph(): WorkNode[] {
	return [
		node({ id: "root", ownerId: "e1", parentId: null, kind: "root", title: "工程" }),
		node({ id: "commander:e1", ownerId: "e1", parentId: "root", kind: "agent", title: "指挥 Agent" }),
		node({
			id: "task:task-1",
			ownerId: "task-1",
			parentId: "commander:e1",
			kind: "task",
			title: "侦察目标",
			intent: "摸清开放端口",
			status: "done",
		}),
		node({
			id: "node:a",
			ownerId: "task-1",
			parentId: "task:task-1",
			kind: "step",
			title: "端口扫描",
			intent: "确认对外暴露面",
			intentBasis: "inferred",
			status: "done",
			actions: ["扫描 1-1024", "记录结果"],
			outcomes: ["发现 80/443 开放"],
			startedAt: 1,
		}),
		node({
			id: "subagent:run-1",
			ownerId: "subagent:run-1",
			parentId: "task:task-1",
			kind: "agent",
			title: "子 Agent：核对证书",
			intent: "确认证书有效期",
			status: "failed",
			outcomes: ["连接被拒绝"],
			startedAt: 2,
		}),
		node({
			id: "node:b",
			ownerId: "subagent:run-1",
			parentId: "subagent:run-1",
			kind: "step",
			title: "握手",
			status: "failed",
			outcomes: ["超时"],
			startedAt: 3,
		}),
		node({
			id: "task:task-2",
			ownerId: "task-2",
			parentId: "commander:e1",
			kind: "task",
			title: "另一个任务",
		}),
	];
}

test("a task's lanes are its own plus every sub-agent spawned inside it", () => {
	expect(taskWorkLinkOwnerIds(graph(), "task-1").sort()).toEqual(["subagent:run-1", "task-1"]);
	// A task with no recorded links is not the same as a task that did nothing.
	expect(taskWorkLinkOwnerIds(graph(), "task-404")).toEqual([]);
});

test("the summary carries intent, actions, outcomes and status, and says what is missing", () => {
	const text = renderTaskWorkLinkDigest({
		taskId: "task-1",
		nodes: graph(),
		incomplete: { pending: 3, reason: "timeout", waitedMs: 120_000 },
	});
	expect(text).toContain("【工作链路·反推参考】任务 task-1「侦察目标」");
	// Said on every hand-over, finished or not: it is a reconstruction, not the run.
	expect(text).toContain("不是任务真实执行过程的原样记录");
	expect(text).toContain("不管任务有没有完成");
	expect(text).toContain("只起参考作用");
	expect(text).toContain("- 状态：完成");
	expect(text).toContain("- 意图：摸清开放端口");
	expect(text).toContain("「端口扫描」（完成）");
	expect(text).toContain("意图：确认对外暴露面（模型推断）");
	expect(text).toContain("动作：扫描 1-1024；记录结果");
	expect(text).toContain("结果：发现 80/443 开放");
	expect(text).toContain("子 Agent（1）");
	expect(text).toContain("「子 Agent：核对证书」（失败）");
	expect(text).toContain("结果：超时");
	expect(text).toContain("未完成：还有 3 条记录没有反推（已等待 120 秒，原因：等待超时）");
	// Another task's steps must never leak into this task's summary.
	expect(text).not.toContain("另一个任务");
});

test("a complete summary carries no unfinished note", () => {
	const text = renderTaskWorkLinkDigest({ taskId: "task-1", nodes: graph(), incomplete: null });
	expect(text).not.toContain("未完成");
	// A finished task is still a reconstruction: the caveat does not depend on completeness.
	expect(text).toContain("反推参考");
	expect(text).toContain("只起参考作用");
});

test("an unfinished wait says why it stopped, not only how much is missing", () => {
	const text = renderTaskWorkLinkDigest({
		taskId: "task-1",
		nodes: graph(),
		incomplete: {
			pending: 3,
			reason: "error",
			waitedMs: 4000,
			error: "工作链路分析遗漏了本批记录，请重试",
		},
	});
	expect(text).toContain("原因：分析出错且不再重试，最近一次失败：工作链路分析遗漏了本批记录，请重试");
});

test("a task without a recorded graph renders nothing at all", () => {
	expect(renderTaskWorkLinkDigest({ taskId: "task-404", nodes: graph() })).toBe("");
});

test("no recorded links means nothing to hand over", async () => {
	const processes = { detail: async () => ({ nodes: graph() }) } as unknown as Pick<
		WorkProcesses,
		"detail" | "waitForLanes"
	>;
	expect(await taskWorkLinkDigest(processes, ref, "task-404", { deadlineAt: Date.now() })).toBeNull();
});

test("an unfinished wait is reported, not presented as a finished graph", async () => {
	const waitForLanes = vi.fn(async () => ({
		complete: false,
		reason: "timeout" as const,
		pending: [
			{ ownerId: "task-1", pending: 2 },
			{ ownerId: "subagent:run-1", pending: 1 },
		],
		running: false,
		error: null,
		retry: null,
		waitedMs: 120_000,
	}));
	const processes = { detail: async () => ({ nodes: graph() }), waitForLanes } as unknown as Pick<
		WorkProcesses,
		"detail" | "waitForLanes"
	>;
	const deadlineAt = Date.now() + 1000;
	const digest = await taskWorkLinkDigest(processes, ref, "task-1", { deadlineAt });
	expect(waitForLanes).toHaveBeenCalledWith(ref, ["task-1", "subagent:run-1"], { deadlineAt });
	expect(digest?.complete).toBe(false);
	expect(digest?.reason).toBe("timeout");
	expect(digest?.pending).toBe(3);
	expect(digest?.text).toContain("未完成：还有 3 条记录没有反推");
});

test("a work-link service that cannot answer is reported, not thrown", async () => {
	const processes = {
		detail: async () => ({ nodes: graph() }),
		waitForLanes: async () => {
			throw new Error("工程不存在");
		},
	} as unknown as Pick<WorkProcesses, "detail" | "waitForLanes">;
	const digest = await taskWorkLinkDigest(processes, ref, "task-1", { deadlineAt: Date.now() });
	expect(digest).toMatchObject({ complete: false, reason: "unavailable", error: "工程不存在", text: "" });
});
