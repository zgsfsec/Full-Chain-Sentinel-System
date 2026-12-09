import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { type EngineHooks, EngineManager } from "../src/engine.ts";
import type { SentinelEngine, SentinelEngineCreateInput, SentinelEngineTask } from "../src/protocol.ts";
import type { WorkLinkTaskDigest } from "../src/work-link-digest.ts";
import type { WorkerOutcome } from "../src/worker.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	vi.restoreAllMocks();
});

interface LiveEntry {
	engine: SentinelEngine;
	pendingCommanderPrompts: string[];
}

interface Internals {
	live: Map<string, LiveEntry>;
	store: {
		setEngineStatus(id: string, status: string, note: string | null, endedAt: number | null): void;
		getEngine(id: string): SentinelEngine | undefined;
		createTask(input: {
			engineId: string;
			title: string;
			objective: string;
			target: string | null;
			workspace: string;
			roundLimit: number;
			attempt: number;
		}): SentinelEngineTask;
		updateTask(id: string, patch: Partial<SentinelEngineTask>): void;
	};
	promptCommander(entry: LiveEntry, text: string): Promise<void>;
	onTaskTerminal(entry: LiveEntry, taskId: string, outcome: WorkerOutcome): Promise<void>;
	afterCommanderSettled(entry: LiveEntry): Promise<void>;
}

const outcome: WorkerOutcome = {
	status: "done",
	summary: "端口已确认",
	usage: { input: 1, output: 2, total: 3, cost: null },
};

function digestFor(taskId: string, overrides: Partial<WorkLinkTaskDigest> = {}): WorkLinkTaskDigest {
	return {
		text: `【工作链路·反推参考】任务 ${taskId}「链路」`,
		complete: true,
		pending: 0,
		reason: "settled",
		error: null,
		waitedMs: 12,
		...overrides,
	};
}

function harness(hooks: Partial<EngineHooks> = {}) {
	const dir = mkdtempSync(join(tmpdir(), "engine-work-link-sync-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const manager = new EngineManager(
		dir,
		{ onChange: () => {}, onCommanderEvent: () => {}, onTaskEvent: () => {}, ...hooks },
		async () => {
			throw new Error("No worker expected");
		},
	);
	cleanups.push(() => manager.dispose());
	const internals = manager as unknown as Internals;
	const prompts: string[] = [];
	vi.spyOn(internals, "promptCommander").mockImplementation(async (_entry, text) => {
		prompts.push(text);
	});
	const input: SentinelEngineCreateInput = {
		name: "同步测试",
		targets: "https://example.test",
		reportTemplateId: "builtin-pentest",
		doctrines: ["attack-defense-web"],
		limits: { concurrency: 1, roundLimit: 1, maxRetries: 0, tokenLimit: null, timeLimitMin: null },
		schedule: { timezone: "UTC", startAt: Date.now() + 3600_000 },
	};
	const project = { id: "p1", name: "项目", cwd: dir };

	/** A running engine with one task per status, and no live commander. */
	async function running(options: { syncWorkLinks: boolean }, statuses: string[]) {
		const engine = await manager.createEngine(project, {
			...input,
			recordWorkLinks: options.syncWorkLinks,
			syncWorkLinks: options.syncWorkLinks,
		});
		internals.store.setEngineStatus(engine.id, "running", null, null);
		const entry = internals.live.get(engine.id);
		if (!entry) throw new Error("Missing live engine");
		entry.engine = internals.store.getEngine(engine.id) ?? engine;
		const tasks = statuses.map((status, index) => {
			const task = internals.store.createTask({
				engineId: engine.id,
				title: `任务 ${index}`,
				objective: "摸清目标",
				target: null,
				workspace: "test",
				roundLimit: 1,
				attempt: 1,
			});
			internals.store.updateTask(task.id, { status: status as SentinelEngineTask["status"] });
			return task.id;
		});
		entry.engine = internals.store.getEngine(engine.id) ?? entry.engine;
		return { engine: entry.engine, entry, tasks };
	}

	return { manager, internals, prompts, input, project, dir, running };
}

test("handing links back requires recording them, and both switches must be booleans", async () => {
	const { manager, input, project } = harness();
	await expect(manager.createEngine(project, { ...input, syncWorkLinks: true })).rejects.toThrow(
		"需要先开启「记录工作链路」",
	);
	await expect(
		manager.createEngine(project, { ...input, recordWorkLinks: true, syncWorkLinks: "true" as unknown as boolean }),
	).rejects.toThrow("布尔值");
	expect(manager.listEngines()).toEqual([]);
});

test("the switch survives a restart instead of living only in the running process", async () => {
	const { manager, input, project, dir } = harness();
	const engine = await manager.createEngine(project, {
		...input,
		recordWorkLinks: true,
		syncWorkLinks: true,
	});
	expect(engine.syncWorkLinks).toBe(true);
	manager.dispose();
	const reopened = new EngineManager(
		dir,
		{ onChange: () => {}, onCommanderEvent: () => {}, onTaskEvent: () => {} },
		async () => {
			throw new Error("No worker expected");
		},
	);
	cleanups.push(() => reopened.dispose());
	expect(reopened.getEngine(engine.id)?.syncWorkLinks).toBe(true);
	// An engine from before the switch keeps the old behaviour.
	const off = await reopened.createEngine(project, { ...input, name: "旧行为", recordWorkLinks: true });
	expect(off.syncWorkLinks).toBe(false);
});

test("a finished task's links travel with its conclusion", async () => {
	const workLinkTaskDigest = vi.fn<NonNullable<EngineHooks["workLinkTaskDigest"]>>(async (_engine, taskId) =>
		digestFor(taskId),
	);
	const { internals, prompts, running } = harness({ workLinkTaskDigest });
	const { engine, entry, tasks } = await running({ syncWorkLinks: true }, ["done"]);
	await internals.onTaskTerminal(entry, tasks[0], outcome);
	expect(workLinkTaskDigest).toHaveBeenCalledWith(engine, tasks[0], { deadlineAt: expect.any(Number) });
	expect(prompts).toHaveLength(1);
	expect(prompts[0]).toContain(`任务 ${tasks[0]}「任务 0」结束（已完成）`);
	expect(prompts[0]).toContain("结论：端口已确认");
	expect(prompts[0]).toContain(`【工作链路·反推参考】任务 ${tasks[0]}「链路」`);
});

test("nothing is waited for or delivered when the run did not ask for it", async () => {
	const workLinkTaskDigest = vi.fn<NonNullable<EngineHooks["workLinkTaskDigest"]>>(async (_engine, taskId) =>
		digestFor(taskId),
	);
	const { internals, prompts, running } = harness({ workLinkTaskDigest });
	const { entry, tasks } = await running({ syncWorkLinks: false }, ["done"]);
	await internals.onTaskTerminal(entry, tasks[0], outcome);
	await internals.afterCommanderSettled(entry);
	expect(workLinkTaskDigest).not.toHaveBeenCalled();
	expect(prompts.join("\n")).not.toContain("【工作链路·反推参考】");
});

test("the commander's turn ends with everything that finished, once, and without running tasks", async () => {
	const workLinkTaskDigest = vi.fn<NonNullable<EngineHooks["workLinkTaskDigest"]>>(async (_engine, taskId) =>
		digestFor(taskId),
	);
	const { internals, prompts, running } = harness({ workLinkTaskDigest });
	const { entry, tasks } = await running({ syncWorkLinks: true }, ["done", "failed", "running"]);
	await internals.afterCommanderSettled(entry);
	const delivered = prompts.filter((text) => text.includes("【工作链路·反推参考】"));
	expect(delivered).toHaveLength(1);
	expect(delivered[0]).toContain(tasks[0]);
	expect(delivered[0]).toContain(tasks[1]);
	expect(delivered[0]).not.toContain(tasks[2]);
	// The round message says out loud that this is a reconstruction, for reference only.
	expect(delivered[0]).toContain("反推结果，不是任务真实执行过程的原样记录");
	expect(delivered[0]).toContain("不管任务有没有完成，都只供编排参考");
	// A running task is a moving target; waiting for it would time out every turn.
	expect(workLinkTaskDigest).not.toHaveBeenCalledWith(expect.anything(), tasks[2], expect.anything());

	// The next turn has nothing new to hand over, so it must not loop.
	prompts.length = 0;
	await internals.afterCommanderSettled(entry);
	expect(prompts.filter((text) => text.includes("【工作链路·反推参考】"))).toEqual([]);
});

test("what rule 1 already delivered is not delivered again by rule 2", async () => {
	const workLinkTaskDigest = vi.fn<NonNullable<EngineHooks["workLinkTaskDigest"]>>(async (_engine, taskId) =>
		digestFor(taskId),
	);
	const { internals, prompts, running } = harness({ workLinkTaskDigest });
	const { entry, tasks } = await running({ syncWorkLinks: true }, ["done"]);
	await internals.onTaskTerminal(entry, tasks[0], outcome);
	prompts.length = 0;
	await internals.afterCommanderSettled(entry);
	expect(prompts.filter((text) => text.includes("【工作链路·反推参考】"))).toEqual([]);
});

test("an unfinished hand-over is delivered, marked, and logged", async () => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const workLinkTaskDigest = vi.fn<NonNullable<EngineHooks["workLinkTaskDigest"]>>(async (_engine, taskId) =>
		digestFor(taskId, {
			complete: false,
			reason: "timeout",
			pending: 4,
			waitedMs: 120_000,
			error: "模型不可用",
			text: `【工作链路·反推参考】任务 ${taskId}「链路」\n- 未完成：还有 4 条记录没有反推`,
		}),
	);
	const { internals, prompts, running } = harness({ workLinkTaskDigest });
	const { entry, tasks } = await running({ syncWorkLinks: true }, ["done"]);
	await internals.onTaskTerminal(entry, tasks[0], outcome);
	expect(prompts[0]).toContain("未完成：还有 4 条记录没有反推");
	expect(warn).toHaveBeenCalledWith(expect.stringContaining("工作链路同步"));
	expect(warn).toHaveBeenCalledWith(expect.stringContaining("timeout"));
	expect(warn).toHaveBeenCalledWith(expect.stringContaining("剩余 4 条"));
	expect(warn).toHaveBeenCalledWith(expect.stringContaining("模型不可用"));
});

test("a work-link service that fails does not take the task conclusion down with it", async () => {
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const workLinkTaskDigest = vi.fn<NonNullable<EngineHooks["workLinkTaskDigest"]>>(async () => {
		throw new Error("工作链路服务已关闭");
	});
	const { internals, prompts, running } = harness({ workLinkTaskDigest });
	const { entry, tasks } = await running({ syncWorkLinks: true }, ["done"]);
	await internals.onTaskTerminal(entry, tasks[0], outcome);
	expect(prompts[0]).toContain("结论：端口已确认");
	expect(prompts[0]).not.toContain("【工作链路·反推参考】");
	expect(error).toHaveBeenCalledWith(expect.stringContaining("工作链路同步失败"), expect.any(Error));
});
