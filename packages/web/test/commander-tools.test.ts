/**
 * Unit tests for the commander's retry accounting: decomposition is free,
 * only failed dispatches consume the retry budget.
 */

import { expect, test } from "vitest";
import { type CommanderPort, createCommanderTools, retryDecision } from "../src/commander-tools.ts";
import type { SentinelEngineTask } from "../src/protocol.ts";

function task(id: string, status: SentinelEngineTask["status"], summary?: string): SentinelEngineTask {
	return {
		id,
		engineId: "engine-1",
		title: `任务 ${id}`,
		objective: "摸清目标",
		target: null,
		workspace: "test",
		status,
		attempt: 1,
		roundLimit: 1,
		criteria: [],
		presetId: null,
		presetName: null,
		pendingContinue: null,
		sessionId: null,
		startedAt: 1,
		endedAt: null,
		summary: summary ?? null,
		error: null,
		usage: null,
		vulns: 0,
		autoResume: false,
	};
}

function port(overrides: Partial<CommanderPort> = {}): CommanderPort {
	return {
		presetOptional: true,
		dispatch: () => ({}),
		abortTask: () => ({ ok: true }),
		steerTask: () => ({ ok: true }),
		continueTask: () => ({}),
		board: () => [],
		finish: () => ({ ok: true }),
		...overrides,
	};
}

function waitTool(overrides: Partial<CommanderPort> = {}) {
	const tool = createCommanderTools(port(overrides)).find((entry) => entry.name === "wait_for_tasks");
	if (!tool) throw new Error("wait_for_tasks 缺失");
	return tool;
}

async function call(tool: ReturnType<typeof waitTool>, params: { timeout_minutes?: number } = {}) {
	const result = await tool.execute("call-1", params, new AbortController().signal, undefined, {} as never);
	const first = result.content[0];
	return { text: first && "text" in first ? first.text : "", isError: result.isError === true };
}

test("waiting is offered to the commander as a tool, next to the board", () => {
	const names = createCommanderTools(port()).map((tool) => tool.name);
	expect(names).toContain("wait_for_tasks");
	expect(names).toContain("list_tasks");
});

test("a host that cannot wait tells the commander to end its turn", async () => {
	const { text, isError } = await call(waitTool());
	expect(isError).toBe(true);
	expect(text).toContain("结束本轮回复");
});

test("waiting with nothing queued or running answers at once", async () => {
	const { text, isError } = await call(waitTool({ waitForTasks: () => ({ ended: [], pending: [] }) }));
	expect(isError).toBe(false);
	expect(text).toContain("无需等待");
});

test("a task that stopped is reported, and the full conclusion is left to the pushed message", async () => {
	const ended = task("task-1", "done", "发现 3 个高危");
	const pending = task("task-2", "running");
	const { text } = await call(waitTool({ waitForTasks: () => ({ ended: [ended], pending: [pending] }) }));
	expect(text).toContain("有 1 个任务已停止");
	expect(text).toContain("task-1");
	expect(text).toContain("发现 3 个高危");
	expect(text).toContain("其余 1 个任务仍在运行");
	expect(text).toContain("下一条消息");
});

test("an interrupted wait says so instead of looking like a timeout", async () => {
	const { text } = await call(
		waitTool({ waitForTasks: () => ({ ended: [], pending: [task("task-1", "running")], interrupted: true }) }),
	);
	expect(text).toContain("等待被打断");
});

test("waits that keep timing out are refused, so the turn can end", async () => {
	const tool = waitTool({ waitForTasks: () => ({ ended: [], pending: [task("task-1", "running")] }) });
	const first = await call(tool);
	expect(first.isError).toBe(false);
	expect(first.text).toContain("仍有 1 个任务在运行");
	await call(tool);
	await call(tool);
	const fourth = await call(tool);
	expect(fourth.isError).toBe(true);
	expect(fourth.text).toContain("不要继续等待");
});

test("a task that ends resets the idle-wait budget", async () => {
	let ended = false;
	const tool = waitTool({
		waitForTasks: () =>
			ended ? { ended: [task("task-1", "done")], pending: [] } : { ended: [], pending: [task("task-1", "running")] },
	});
	await call(tool);
	await call(tool);
	ended = true;
	expect((await call(tool)).isError).toBe(false);
	ended = false;
	// The budget is whole again: three more timeouts are allowed.
	expect((await call(tool)).isError).toBe(false);
	expect((await call(tool)).isError).toBe(false);
	expect((await call(tool)).isError).toBe(false);
	expect((await call(tool)).isError).toBe(true);
});

test("first dispatch for a target is always allowed", () => {
	const decision = retryDecision([], 0, "10.0.0.1");
	expect(decision.allowed).toBe(true);
	expect(decision.attempt).toBe(1);
	expect(decision.failures).toBe(0);
});

test("successful multi-stage tasks never consume the retry budget", () => {
	const stages = [{ status: "done" }, { status: "done" }, { status: "done" }, { status: "running" }];
	for (const maxRetries of [0, 1]) {
		const decision = retryDecision(stages, maxRetries, "10.0.0.1");
		expect(decision.allowed).toBe(true);
		expect(decision.attempt).toBe(stages.length + 1);
		expect(decision.failures).toBe(0);
	}
});

test("failed dispatches consume the budget and then refuse", () => {
	// maxRetries 0: the first failure already blocks a re-dispatch.
	const one = retryDecision([{ status: "failed" }], 0, "10.0.0.1");
	expect(one.allowed).toBe(false);
	expect(one.failures).toBe(1);
	expect(one.error).toContain("1 次失败派发");

	// maxRetries 1: one failure is still within budget, a second is not.
	const withinBudget = retryDecision([{ status: "failed" }], 1, "10.0.0.1");
	expect(withinBudget.allowed).toBe(true);
	const overBudget = retryDecision([{ status: "failed" }, { status: "blocked" }], 1, "10.0.0.1");
	expect(overBudget.allowed).toBe(false);
	expect(overBudget.failures).toBe(2);
});

test("blocked and aborted count as failures; done does not offset them", () => {
	const mixed = [{ status: "done" }, { status: "blocked" }, { status: "aborted" }, { status: "done" }];
	const decision = retryDecision(mixed, 1, "10.0.0.1");
	expect(decision.allowed).toBe(false);
	expect(decision.failures).toBe(2);
	expect(decision.attempt).toBe(5);
});
