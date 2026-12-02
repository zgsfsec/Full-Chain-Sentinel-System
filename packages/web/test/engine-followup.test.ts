import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultSessionDir, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test, vi } from "vitest";
import type { CommanderPort } from "../src/commander-tools.ts";
import { type EngineHooks, EngineManager } from "../src/engine.ts";
import { EngineStore } from "../src/engine-store.ts";
import type { SentinelEngine } from "../src/protocol.ts";
import { openSqliteDatabase } from "../src/sqlite.ts";
import { writeTestModel } from "./model-fixtures.ts";
import { modelStream } from "./model-stream-fixtures.ts";

interface Entry {
	engine: SentinelEngine;
}
interface Internals {
	store: EngineStore;
	live: Map<string, Entry>;
	commanderPort(entry: Entry): CommanderPort;
	tick(): void;
}
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
});

function setup(hooks: Partial<EngineHooks> = {}) {
	const dir = mkdtempSync(join(tmpdir(), "engine-followup-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(
		join(dir, "projects.json"),
		JSON.stringify({ projects: [{ id: "p1", name: "P", workDir: dir, createdAt: "" }] }),
	);
	const store = new EngineStore(join(dir, "engines.db"));
	const engine = store.createEngine({
		projectId: "p1",
		projectName: "P",
		name: "Followup",
		targets: [{ target: "example.test" }],
		doctrines: [],
		gateMode: "auto",
		status: "completed",
		reportTemplate: { id: "test", name: "Test", markdown: "## Result", revision: "1" },
		limits: { concurrency: 1, roundLimit: 2, maxRetries: 1, tokenLimit: 1000, timeLimitMin: null },
	});
	store.setEngineReport(engine.id, "# First report");
	store.setEngineStatus(engine.id, "completed", null, 123);
	store.close();
	const beforeStart = vi.fn(async () => ({ ok: true }));
	const archiveReport = vi.fn<NonNullable<EngineHooks["archiveReport"]>>().mockResolvedValue();
	const open = () => {
		const instance = new EngineManager(
			dir,
			{ onChange: vi.fn(), onCommanderEvent: vi.fn(), onTaskEvent: vi.fn(), beforeStart, archiveReport, ...hooks },
			async () => {
				throw new Error("Unexpected worker");
			},
		);
		cleanups.push(() => instance.dispose());
		return instance;
	};
	const manager = open();
	const internals = manager as unknown as Internals;
	vi.spyOn(internals, "tick").mockImplementation(() => {});
	const entry = internals.live.get(engine.id)!;
	const port = internals.commanderPort(entry);
	const dispatch = () =>
		port.dispatch({
			title: "Additional check",
			objective: "Verify result",
			target: null,
			criteria: [],
			roundLimit: null,
			presetId: null,
		});
	return { dir, engine, manager, internals, entry, port, beforeStart, archiveReport, dispatch, open };
}

test("dispatch reopens the same completed engine and each subsequent completion preserves a version", async () => {
	const env = setup();
	const schedule = {
		timezone: "UTC",
		startAt: 1,
		pauseAt: null,
		resumeAt: null,
		deadlineAt: null,
		repeatDaily: true,
		phase: "finished" as const,
		applied: ["start" as const],
		finishedReason: "completed" as const,
		finishedAt: 123,
	};
	env.internals.store.setEngineSchedule(env.engine.id, schedule);
	env.entry.engine = env.internals.store.getEngine(env.engine.id)!;
	const dispatched = await env.dispatch();
	expect(dispatched.error).toBeUndefined();
	expect(env.beforeStart).toHaveBeenCalledOnce();
	expect(env.manager.getEngine(env.engine.id)).toMatchObject({
		status: "running",
		endedAt: null,
		report: "# First report",
		schedule,
		reportVersions: [{ version: 1 }],
	});
	env.internals.store.updateTask(dispatched.task!.id, { status: "done" });
	expect(await env.port.finish("# First report")).toEqual({ ok: true });
	expect(env.archiveReport.mock.calls[0]?.[4]).toBe(2);
	expect(env.manager.getEngine(env.engine.id)?.reportVersions.map((v) => v.version)).toEqual([1, 2]);
	expect(env.manager.listEngines()).toHaveLength(1);
	expect(env.manager.reportSnapshot(env.engine.id, 1).markdown).toBe("# First report");
	expect(env.manager.reportSnapshot(env.engine.id, 2).markdown).toBe("# First report");
	expect(() => env.manager.reportSnapshot(env.engine.id, 99)).toThrow("报告版本不存在");
});

test("environment rejection leaves the completed engine and its reports unchanged", async () => {
	const env = setup({ beforeStart: async () => ({ ok: false, error: "Container unavailable" }) });
	expect(await env.dispatch()).toMatchObject({ error: "Container unavailable" });
	expect(env.manager.getEngine(env.engine.id)).toMatchObject({
		status: "completed",
		endedAt: 123,
		tasks: [],
		reportVersions: [{ version: 1 }],
	});
	expect(env.archiveReport).not.toHaveBeenCalled();
});

test("parallel scheduling after completion assigns distinct attempts to the same target", async () => {
	const env = setup();
	const input = {
		title: "Check",
		objective: "Verify",
		target: "example.test",
		criteria: [],
		roundLimit: null,
		presetId: null,
	};
	const results = await Promise.all([env.port.dispatch(input), env.port.dispatch(input)]);
	expect(results.map((result) => result.task?.attempt)).toEqual([1, 2]);
	expect(env.manager.getEngine(env.engine.id)?.tasks).toHaveLength(2);
});

test("deletion during the environment check prevents a late dispatch", async () => {
	let release: (result: { ok: boolean }) => void = () => {};
	const env = setup({
		beforeStart: () =>
			new Promise((resolve) => {
				release = resolve;
			}),
	});
	const pending = env.dispatch();
	await env.manager.deleteEngine(env.engine.id);
	release({ ok: true });
	expect(await pending).toHaveProperty("error");
	expect(env.manager.getEngine(env.engine.id)).toBeUndefined();
	expect(env.internals.store.reportVersions(env.engine.id)).toEqual([]);
});

test("abort during a completed engine's environment check cancels the pending work", async () => {
	let release: (result: { ok: boolean }) => void = () => {};
	const env = setup({
		beforeStart: () =>
			new Promise((resolve) => {
				release = resolve;
			}),
	});
	const pending = env.dispatch();
	await env.manager.abortEngine(env.engine.id);
	release({ ok: true });
	expect(await pending).toHaveProperty("error");
	expect(env.manager.getEngine(env.engine.id)).toMatchObject({
		status: "completed",
		tasks: [],
		reportVersions: [{ version: 1 }],
	});
});

test("continue_task reopens only a valid task from this engine and preserves its conversation", async () => {
	const env = setup();
	const conversation = SessionManager.create(env.dir, getDefaultSessionDir(env.dir, env.dir));
	conversation.appendMessage({ role: "user", content: "Existing findings", timestamp: 1 });
	const task = env.internals.store.createTask({
		engineId: env.engine.id,
		title: "Old task",
		objective: "Original",
		target: null,
		workspace: "old",
		roundLimit: 2,
		attempt: 1,
	});
	expect(
		await env.port.continueTask(task.id, { instruction: "Follow up", criteria: [], roundLimit: 2 }),
	).toHaveProperty("error");
	expect(env.beforeStart).not.toHaveBeenCalled();
	env.internals.store.updateTask(task.id, {
		status: "done",
		sessionId: conversation.getSessionId(),
		usage: { input: 10, output: 20, total: 30, cost: null },
	});
	const result = await env.port.continueTask(task.id, { instruction: "Verify the fix", criteria: [], roundLimit: 2 });
	expect(result.task).toMatchObject({
		id: task.id,
		sessionId: conversation.getSessionId(),
		status: "queued",
		pendingContinue: { instruction: "Verify the fix" },
		usage: { total: 30 },
	});
	expect(env.manager.getEngine(env.engine.id)?.tasks).toHaveLength(1);
	expect(env.manager.getEngine(env.engine.id)?.status).toBe("running");
});

test("legacy report migration is idempotent and history survives reopening the store", () => {
	const env = setup();
	const db = openSqliteDatabase(join(env.dir, "engines.db"));
	db.prepare("DELETE FROM engine_reports WHERE engine_id = ?").run(env.engine.id);
	db.close();
	for (let i = 0; i < 2; i++) {
		const store = new EngineStore(join(env.dir, "engines.db"));
		expect(store.reportVersions(env.engine.id)).toEqual([{ version: 1, createdAt: 123 }]);
		store.close();
	}
});

test("real SDK questions preserve completed state and the same transcript across a service restart", async () => {
	const env = setup();
	const requests: Record<string, unknown>[] = [];
	const server: Server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(Buffer.from(chunk));
		requests.push(JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>);
		const reply = modelStream("openai-completions", "The previous report found no verified issue.");
		response.writeHead(reply.status, Object.fromEntries(reply.headers));
		response.end(await reply.text());
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanups.push(
		() =>
			new Promise<void>((resolve, reject) => {
				server.closeAllConnections();
				server.close((error) => (error ? reject(error) : resolve()));
			}),
	);
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No server address");
	writeTestModel(env.dir, { baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "fake", modelId: "fake" });
	await env.manager.steerCommander(env.engine.id, "Explain UNIQUE_FIRST_QUESTION");
	expect(requests).toHaveLength(1);
	expect(env.beforeStart).not.toHaveBeenCalled();
	expect(env.manager.getEngine(env.engine.id)).toMatchObject({
		status: "completed",
		tasks: [],
		reportVersions: [{ version: 1 }],
	});
	const sessionDir = join(env.dir, "engine-commanders", env.engine.id);
	const original = SessionManager.continueRecent(env.dir, sessionDir);
	expect(existsSync(original.getSessionFile()!)).toBe(true);
	env.manager.dispose();
	const reopened = env.open();
	await reopened.steerCommander(env.engine.id, "Explain the previous answer");
	expect(requests).toHaveLength(2);
	expect(JSON.stringify(requests[1].messages)).toContain("UNIQUE_FIRST_QUESTION");
	expect(JSON.stringify(requests[1].messages)).toContain("The previous report found no verified issue.");
	expect(SessionManager.continueRecent(env.dir, sessionDir).getSessionId()).toBe(original.getSessionId());
	expect(reopened.getEngine(env.engine.id)).toMatchObject({
		status: "completed",
		tasks: [],
		reportVersions: [{ version: 1 }],
	});
	await reopened.deleteEngine(env.engine.id);
	expect(existsSync(sessionDir)).toBe(false);
});
