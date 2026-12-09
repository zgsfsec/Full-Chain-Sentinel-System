import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { CommanderPort } from "../src/commander-tools.ts";
import { EngineManager } from "../src/engine.ts";
import type { SentinelEngine, SentinelEngineCreateInput, SentinelEngineTask } from "../src/protocol.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

interface LiveEntry {
	engine: SentinelEngine;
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
	commanderPort(entry: LiveEntry): CommanderPort;
}

async function harness() {
	const dir = mkdtempSync(join(tmpdir(), "commander-wait-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const manager = new EngineManager(
		dir,
		{ onChange: () => {}, onCommanderEvent: () => {}, onTaskEvent: () => {} },
		async () => {
			throw new Error("No worker expected");
		},
	);
	cleanups.push(() => manager.dispose());
	const internals = manager as unknown as Internals;
	const input: SentinelEngineCreateInput = {
		name: "等待测试",
		targets: "https://example.test",
		reportTemplateId: "builtin-pentest",
		doctrines: ["attack-defense-web"],
		limits: { concurrency: 1, roundLimit: 1, maxRetries: 0, tokenLimit: null, timeLimitMin: null },
		schedule: { timezone: "UTC", startAt: Date.now() + 3600_000 },
	};
	const engine = await manager.createEngine({ id: "p1", name: "项目", cwd: dir }, input);
	internals.store.setEngineStatus(engine.id, "running", null, null);
	const entry = internals.live.get(engine.id);
	if (!entry) throw new Error("Missing live engine");
	entry.engine = internals.store.getEngine(engine.id) ?? engine;
	const addTask = (status: SentinelEngineTask["status"]) => {
		const task = internals.store.createTask({
			engineId: engine.id,
			title: `任务 ${status}`,
			objective: "摸清目标",
			target: null,
			workspace: "test",
			roundLimit: 1,
			attempt: 1,
		});
		internals.store.updateTask(task.id, { status });
		return task.id;
	};
	const wait = (options: { timeoutMs: number; signal?: AbortSignal }) =>
		internals.commanderPort(entry).waitForTasks!(options);
	return { manager, internals, entry, engine, addTask, wait };
}

test("with nothing queued or running there is nothing to wait for", async () => {
	const { wait } = await harness();
	const started = Date.now();
	expect(await wait({ timeoutMs: 60_000 })).toEqual({ ended: [], pending: [] });
	expect(Date.now() - started).toBeLessThan(500);
});

test("the wait ends as soon as a task leaves the running state", async () => {
	const { internals, addTask, wait } = await harness();
	const running = addTask("running");
	const queued = addTask("queued");
	const waiting = wait({ timeoutMs: 10_000 });
	setTimeout(() => internals.store.updateTask(running, { status: "done", summary: "完成" }), 300);
	const result = await waiting;
	expect(result.interrupted).toBeUndefined();
	expect(result.ended.map((task) => task.id)).toEqual([running]);
	expect(result.ended[0].summary).toBe("完成");
	// The task that is still queued is reported as pending, not as ended.
	expect(result.pending.map((task) => task.id)).toEqual([queued]);
});

test("a task dispatched while waiting does not count as ended", async () => {
	const { internals, addTask, wait } = await harness();
	const first = addTask("running");
	const waiting = wait({ timeoutMs: 10_000 });
	setTimeout(() => {
		internals.store.updateTask(first, { status: "done" });
		addTask("running");
	}, 200);
	const result = await waiting;
	expect(result.ended.map((task) => task.id)).toEqual([first]);
	expect(result.pending).toHaveLength(1);
});

test("the wait gives up at its deadline and says what is still running", async () => {
	const { addTask, wait } = await harness();
	const running = addTask("running");
	const result = await wait({ timeoutMs: 1200 });
	expect(result.ended).toEqual([]);
	expect(result.pending.map((task) => task.id)).toEqual([running]);
	expect(result.interrupted).toBeUndefined();
});

test("aborting the commander's turn cuts the wait short", async () => {
	const { addTask, wait } = await harness();
	addTask("running");
	const controller = new AbortController();
	const waiting = wait({ timeoutMs: 60_000, signal: controller.signal });
	setTimeout(() => controller.abort(), 200);
	const started = Date.now();
	expect((await waiting).interrupted).toBe(true);
	// An abort must not be held for the rest of the wait.
	expect(Date.now() - started).toBeLessThan(3000);
});

test("a paused or finished run cuts the wait short", async () => {
	const { internals, engine, addTask, wait } = await harness();
	addTask("running");
	const waiting = wait({ timeoutMs: 60_000 });
	setTimeout(() => internals.store.setEngineStatus(engine.id, "paused", "操作员暂停", null), 200);
	expect((await waiting).interrupted).toBe(true);
});

test("a disposed manager cuts the wait short instead of reading a closed store", async () => {
	const { manager, addTask, wait } = await harness();
	addTask("running");
	const waiting = wait({ timeoutMs: 60_000 });
	setTimeout(() => manager.dispose(), 200);
	expect((await waiting).interrupted).toBe(true);
});
