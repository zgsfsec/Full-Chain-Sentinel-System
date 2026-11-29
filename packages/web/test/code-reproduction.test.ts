import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { type CodeReproductionResult, parseCodeReproductionResult } from "../src/code-reproduction.ts";
import type { CommanderPort } from "../src/commander-tools.ts";
import { type EngineHooks, EngineManager } from "../src/engine.ts";
import { EngineStore } from "../src/engine-store.ts";
import type { SentinelEngine } from "../src/protocol.ts";
import type { HtmlReportTemplateSnapshot } from "../src/report-types.ts";
import { openSqliteDatabase } from "../src/sqlite.ts";

const confirmed: CodeReproductionResult = {
	outcome: "confirmed",
	summary: "Vulnerable version triggers; fixed version rejects the same input.",
	pocPath: "/work/repro/poc.py",
	vulnerableEvidence: "v1: exit 1, ASan heap-buffer-overflow",
	fixedEvidence: "v2: exit 0, invalid input rejected",
};
const limits = { concurrency: 1, roundLimit: 2, tokenLimit: null, timeLimitMin: null, maxRetries: 1 };
const dirs: string[] = [];
const disposers: (() => void)[] = [];

function directory(): string {
	const dir = mkdtempSync(join(tmpdir(), "sentinel-reproduction-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dispose of disposers.splice(0).reverse()) dispose();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("confirmed conclusions require all comparison evidence; no string coercion", () => {
	expect(parseCodeReproductionResult(confirmed)).toEqual(confirmed);
	for (const field of ["pocPath", "vulnerableEvidence", "fixedEvidence"] as const) {
		expect(parseCodeReproductionResult({ ...confirmed, [field]: undefined })).toBeNull();
		expect(parseCodeReproductionResult({ ...confirmed, [field]: "  " })).toBeNull();
	}
	for (const raw of [
		null,
		[],
		{},
		{ ...confirmed, outcome: ["confirmed"] },
		{ ...confirmed, outcome: "success" },
		{ ...confirmed, summary: " " },
		{ ...confirmed, summary: "x".repeat(4001) },
		{ ...confirmed, vulnerableEvidence: "x".repeat(8001) },
	]) {
		expect(parseCodeReproductionResult(raw)).toBeNull();
	}
});

test.each(["not_reproduced", "inconclusive", "failed"] as const)(
	"%s preserves a concrete reason without claiming confirmation",
	(outcome) => {
		expect(parseCodeReproductionResult({ outcome, summary: "  concrete reason  " })).toEqual({
			outcome,
			summary: "concrete reason",
		});
	},
);

test("report and conclusion survive reopen; corrupt conclusions never become confirmation", () => {
	const path = join(directory(), "engines.db");
	const store = new EngineStore(path);
	const engine = store.createEngine({
		projectId: "p",
		projectName: "P",
		name: "repro",
		targets: [],
		doctrines: ["oss-1day-repro"],
		limits,
		gateMode: "auto",
	});
	store.setEngineReport(engine.id, "# Report", confirmed);
	store.close();
	const reopened = new EngineStore(path);
	expect(reopened.getEngine(engine.id)?.report).toBe("# Report");
	expect(reopened.getEngine(engine.id)?.reproduction).toEqual(confirmed);
	reopened.close();
	const db = openSqliteDatabase(path);
	db.prepare("UPDATE engines SET reproduction = ? WHERE id = ?").run('{"outcome":"confirmed"}', engine.id);
	db.close();
	const corrupted = new EngineStore(path);
	disposers.push(() => corrupted.close());
	expect(corrupted.getEngine(engine.id)?.reproduction).toBeNull();
	expect(corrupted.getEngine(engine.id)?.report).toBe("# Report");
});

test("migrating an old completed report leaves its reproduction conclusion unknown", () => {
	const path = join(directory(), "engines.db");
	const db = openSqliteDatabase(path);
	db.exec(`CREATE TABLE engines (
		id TEXT PRIMARY KEY, project_id TEXT NOT NULL, project_name TEXT NOT NULL,
		name TEXT NOT NULL, status TEXT NOT NULL, pause_note TEXT, targets TEXT NOT NULL,
		doctrines TEXT NOT NULL, limits TEXT NOT NULL, created_at INTEGER NOT NULL,
		ended_at INTEGER, report TEXT
	)`);
	db.prepare("INSERT INTO engines VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
		"old",
		"p",
		"P",
		"old",
		"completed",
		null,
		"[]",
		'["oss-1day-repro"]',
		JSON.stringify(limits),
		1,
		2,
		"复现成功",
	);
	db.close();
	const store = new EngineStore(path);
	disposers.push(() => store.close());
	expect(store.getEngine("old")?.report).toBe("复现成功");
	expect(store.getEngine("old")?.reproduction).toBeNull();
});

/** An engine with a live commander but no model session, its template frozen as `template` says; null is a run from before templates were required. */
function finishHarness(
	doctrines = ["oss-1day-repro"],
	archiveReport?: EngineHooks["archiveReport"],
	template: SentinelEngine["reportTemplate"] = {
		id: "fixture",
		name: "复现模板",
		revision: "r1",
		markdown: "## 复现结论",
	},
) {
	const dir = directory();
	const manager = new EngineManager(
		dir,
		{ onChange: () => {}, onCommanderEvent: () => {}, onTaskEvent: () => {}, archiveReport },
		async () => {
			throw new Error("No provider session expected");
		},
	);
	disposers.push(() => manager.dispose());
	const store = new EngineStore(join(dir, "engines.db"));
	disposers.push(() => store.close());
	const engine = store.createEngine({
		projectId: "p",
		projectName: "P",
		name: "repro",
		targets: [],
		doctrines,
		limits,
		gateMode: "auto",
		// Every engine carries the template its final report follows.
		reportTemplate: template,
	});
	// Exercise the real commander finish boundary without opening a model session.
	type Entry = { engine: SentinelEngine; reportSettled: boolean };
	const internals = manager as unknown as {
		emptyLive(engine: SentinelEngine): Entry;
		live: Map<string, Entry>;
		commanderPort(entry: Entry): CommanderPort;
	};
	const entry = internals.emptyLive(engine);
	internals.live.set(engine.id, entry);
	const port = internals.commanderPort(entry);
	return { port, store, engine, manager, entry };
}

test("OSS finish refuses absent conclusions and unexecuted confirmation without mutating the report", async () => {
	const { port, store, engine } = finishHarness();
	expect((await port.finish("report")).ok).toBe(false);
	expect((await port.finish("report", confirmed)).ok).toBe(false);
	expect((await port.finish("report", { outcome: "not_reproduced", summary: "no trigger" })).ok).toBe(false);
	expect(store.getEngine(engine.id)?.status).toBe("running");
	expect(store.getEngine(engine.id)?.report).toBeNull();
	expect((await port.finish("build blocked", { outcome: "failed", summary: "Compiler missing" })).ok).toBe(true);
	expect(store.getEngine(engine.id)?.reproduction?.outcome).toBe("failed");
});

test("OSS finish still waits for outstanding work and persists an explicit conclusion after completion", async () => {
	const { port, store, engine } = finishHarness();
	const task = store.createTask({
		engineId: engine.id,
		title: "version comparison",
		objective: "run PoC",
		target: null,
		workspace: "repro",
		roundLimit: 2,
		attempt: 1,
	});
	expect((await port.finish("report", confirmed)).ok).toBe(false);
	store.updateTask(task.id, { status: "done" });
	expect((await port.finish("report", confirmed)).ok).toBe(true);
	expect(store.getEngine(engine.id)?.status).toBe("completed");
	expect(store.getEngine(engine.id)?.reproduction).toEqual(confirmed);
});

test("ordinary engineering can finish without a reproduction conclusion", async () => {
	const { port, store, engine } = finishHarness(["standard"]);
	expect((await port.finish("ordinary report")).ok).toBe(true);
	expect(store.getEngine(engine.id)?.reproduction).toBeNull();
});

test("archiving must succeed before an engine is completed, and failures can be retried", async () => {
	let fail = true;
	const harness = finishHarness(["standard"], async (engine, report, reportTemplate, fields) => {
		expect(engine.status).toBe("running");
		expect(report).toBe("final");
		// The archive gets the run's frozen template, whichever kind, and the fields the commander reported.
		expect(reportTemplate).toEqual({ id: "fixture", name: "复现模板", revision: "r1", markdown: "## 复现结论" });
		expect(fields).toBeUndefined();
		if (fail) throw new Error("missing.png");
	});
	expect(await harness.port.finish("final")).toMatchObject({
		ok: false,
		error: expect.stringContaining("missing.png"),
	});
	expect(harness.store.getEngine(harness.engine.id)?.report).toBeNull();
	expect(harness.store.getEngine(harness.engine.id)?.status).toBe("running");
	fail = false;
	expect(await harness.port.finish("final")).toEqual({ ok: true });
	expect(harness.store.getEngine(harness.engine.id)?.report).toBe("final");
});

test("an HTML template's run hands the archive the fields its commander reported", async () => {
	const template: HtmlReportTemplateSnapshot = {
		id: "fixture-html",
		name: "交付版",
		revision: "r1",
		html: "<main>{{body}}</main>",
		sections: [],
		fields: [
			{ name: "client", label: "委托方", description: "委托单位", source: "agent", required: true, format: "text" },
		],
	};
	const seen: unknown[] = [];
	const harness = finishHarness(
		["standard"],
		async (_engine, _report, reportTemplate, fields) => {
			seen.push(reportTemplate, fields);
		},
		template,
	);
	expect(await harness.port.finish("final", undefined, { client: "甲公司" })).toEqual({ ok: true });
	expect(seen).toEqual([template, { client: "甲公司" }]);
});

test("a run that somehow has no template cannot finish: nothing is archived, and the run stays as it was", async () => {
	const harness = finishHarness(["standard"], undefined, null);
	expect(await harness.port.finish("final")).toMatchObject({
		ok: false,
		error: expect.stringContaining("工程缺少报告模板"),
	});
	expect(harness.store.getEngine(harness.engine.id)?.report).toBeNull();
	expect(harness.store.getEngine(harness.engine.id)?.status).toBe("running");
});

test("a pause during asynchronous archiving cannot be overwritten by completion", async () => {
	let release = () => {};
	const harness = finishHarness(
		["standard"],
		() =>
			new Promise<void>((resolve) => {
				release = resolve;
			}),
	);
	const finish = harness.port.finish("final");
	await harness.manager.pauseEngine(harness.engine.id);
	release();
	expect((await finish).ok).toBe(false);
	expect(harness.store.getEngine(harness.engine.id)?.status).toBe("paused");
});

test("an earlier finish cannot complete a replaced running engine while archiving", async () => {
	let release = () => {};
	const harness = finishHarness(
		["standard"],
		() =>
			new Promise<void>((resolve) => {
				release = resolve;
			}),
	);
	const finish = harness.port.finish("final");
	// Pause/resume and task updates replace this snapshot while keeping the live entry.
	harness.entry.engine = { ...harness.entry.engine, status: "running" };
	release();
	expect((await finish).ok).toBe(false);
	expect(harness.store.getEngine(harness.engine.id)?.report).toBeNull();
	expect(harness.store.getEngine(harness.engine.id)?.status).toBe("running");
});
