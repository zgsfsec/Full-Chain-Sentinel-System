import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { buildCommanderBrief, EngineManager } from "../src/engine.ts";
import { EngineStore } from "../src/engine-store.ts";
import type { SentinelEngineCreateInput } from "../src/protocol.ts";
import { handleReportApi } from "../src/report-api.ts";
import {
	BUILTIN_REPORT_TEMPLATES,
	builtinTemplateRevision,
	GLOBAL_DEFAULT_TEMPLATE_ID,
} from "../src/report-template-builtins.ts";
import { REPORT_TEMPLATE_MAX_BYTES, ReportTemplateStore } from "../src/report-templates.ts";
import type { ReportTemplate, ReportTemplateList } from "../src/report-types.ts";
import { ReportStore } from "../src/reports.ts";
import { openSqliteDatabase } from "../src/sqlite.ts";
import { writeTestModel } from "./model-fixtures.ts";

const builtinIds = BUILTIN_REPORT_TEMPLATES.map((template) => template.id);
const engineHooks = () => ({ onChange: () => {}, onCommanderEvent: () => {}, onTaskEvent: () => {} });
const acquire = async (): Promise<never> => {
	throw new Error("No model or worker expected");
};
const limits: SentinelEngineCreateInput["limits"] = {
	concurrency: 1,
	roundLimit: 1,
	maxRetries: 0,
	tokenLimit: null,
	timeLimitMin: null,
};
const input: SentinelEngineCreateInput = {
	name: "工程",
	targets: "https://fixture.invalid",
	doctrines: ["attack-defense-web"],
	limits,
	schedule: { timezone: "UTC", startAt: Date.now() + 3600000 },
};
const project = (id = "p1", name = "项目") => ({ id, name, cwd: root });

let root: string;
let store: ReportTemplateStore;
let server: Server | undefined;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sentinel-report-templates-"));
	store = new ReportTemplateStore(root);
});

afterEach(async () => {
	if (server) {
		const closing = server;
		server = undefined;
		await new Promise<void>((resolve) => closing.close(() => resolve()));
	}
	store.close();
	rmSync(root, { recursive: true, force: true });
});

test("built-in templates come first and are the fallback; custom templates persist with independent project defaults", () => {
	const first = store.create(" 完整报告 ", "# 结论\n\n## 证据");
	const second = store.create("简报", "# 摘要");
	const listed = store.list();
	expect(listed.slice(0, builtinIds.length).map((item) => [item.id, item.builtin])).toEqual(
		builtinIds.map((id) => [id, true]),
	);
	expect(new Set(listed.slice(builtinIds.length).map((item) => [item.id, item.builtin]))).toEqual(
		new Set([
			[first.id, false],
			[second.id, false],
		]),
	);
	expect(listed[0]).not.toHaveProperty("markdown");
	store.setDefault("p1", first.id);
	// A project with a default follows it; one without follows the global default. No answer is "none".
	expect(store.resolve("p1")).toMatchObject({ name: "完整报告", markdown: first.markdown });
	expect(store.resolve("p3")).toMatchObject({
		id: GLOBAL_DEFAULT_TEMPLATE_ID,
		markdown: store.get(GLOBAL_DEFAULT_TEMPLATE_ID)?.markdown,
	});
	expect(store.resolve("p1", second.id)?.id).toBe(second.id);
	expect(() => store.resolve("p3", "missing")).toThrow("不存在");
	store.close();
	store = new ReportTemplateStore(root);
	expect(
		store
			.list()
			.map((item) => item.id)
			.slice(0, builtinIds.length),
	).toEqual(builtinIds);
	expect(store.defaultId("p1")).toBe(first.id);
	expect(store.defaultId("p3")).toBeNull();
});

test("every built-in template is valid and names the sections a report of its kind needs", () => {
	expect(builtinIds[0]).toBe(GLOBAL_DEFAULT_TEMPLATE_ID);
	for (const template of BUILTIN_REPORT_TEMPLATES) {
		const stored = store.get(template.id);
		expect(stored, template.id).toMatchObject({ builtin: true, markdown: template.markdown });
		expect(Buffer.byteLength(template.markdown)).toBeLessThan(REPORT_TEMPLATE_MAX_BYTES);
		expect(template.markdown).toMatch(/^# \S[^\n]*报告\n/);
		expect(template.markdown).not.toMatch(/\{\{|\$\{/);
		expect(template.markdown).toContain("证据与文件清单");
	}
});

test("stored built-ins follow the shipped text", () => {
	// What an older console version left behind: same id, different text.
	const db = openSqliteDatabase(join(root, "report-templates.db"));
	db.prepare("UPDATE report_templates SET markdown = 'stale', revision = 'old' WHERE id = ?").run(
		GLOBAL_DEFAULT_TEMPLATE_ID,
	);
	db.close();
	store.close();
	store = new ReportTemplateStore(root);
	expect(store.get(GLOBAL_DEFAULT_TEMPLATE_ID)).toMatchObject({
		builtin: true,
		markdown: BUILTIN_REPORT_TEMPLATES[0].markdown,
		revision: builtinTemplateRevision(BUILTIN_REPORT_TEMPLATES[0]),
	});
});

test("optimistic edits prevent lost updates and deletion clears defaults while captured snapshots survive", () => {
	const original = store.create("模板", "## 原始章节");
	store.setDefault("p1", original.id);
	store.setDefault("p2", original.id);
	const snapshot = store.resolve("p1");
	const updated = store.update(original.id, original.revision, "修改", "## 新章节")!;
	expect(updated.revision).not.toBe(original.revision);
	expect(store.update(original.id, original.revision, "过时修改", "## 过时")).toBeUndefined();
	expect(store.get(original.id)?.markdown).toBe("## 新章节");
	expect(snapshot?.markdown).toBe("## 原始章节");
	expect(store.delete(original.id)).toBe(true);
	expect(store.defaultId("p1")).toBeNull();
	expect(store.defaultId("p2")).toBeNull();
	expect(snapshot?.markdown).toBe("## 原始章节");
	expect(() => store.resolve("p1", original.id)).toThrow("不存在");
	expect(() => store.setDefault("p1", original.id)).toThrow("不存在");
	// The project that lost its default follows the global default again.
	expect(store.resolve("p1").id).toBe(GLOBAL_DEFAULT_TEMPLATE_ID);
});

test("empty templates and oversized UTF-8 content are refused without storing a row", () => {
	for (const name of ["", " ", "a\nb", "a".repeat(121)]) expect(() => store.create(name, "# 正文")).toThrow();
	expect(() => store.create("标题", " \n ")).toThrow();
	expect(() => store.create("标题", "中".repeat(Math.ceil(REPORT_TEMPLATE_MAX_BYTES / 3)))).toThrow("64 KB");
	expect(store.list().filter((item) => !item.builtin)).toEqual([]);
});

test("template API supports global CRUD and project defaults, rejecting conflicts, malformed bodies and expired authorization", async () => {
	const reports = new ReportStore(join(root, "reports.db"));
	let authorized = true;
	server = createServer((request, response) => {
		void handleReportApi(
			request,
			response,
			reports,
			(id) => ["p1", "p2"].includes(id),
			() => authorized,
		);
	});
	await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No HTTP address");
	const base = `http://127.0.0.1:${address.port}/api/reports/templates`;
	const request = (suffix: string, method: string, body: unknown) =>
		fetch(`${base}${suffix}`, {
			method,
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	try {
		const initial = (await (await fetch(base)).json()) as ReportTemplateList;
		expect(initial.defaultTemplateId).toBeNull();
		expect(initial.globalDefaultId).toBe(GLOBAL_DEFAULT_TEMPLATE_ID);
		expect(initial.items.map((item) => item.id)).toEqual(builtinIds);
		const shipped = (await (await fetch(`${base}/${GLOBAL_DEFAULT_TEMPLATE_ID}`)).json()) as ReportTemplate;
		expect(shipped.builtin).toBe(true);
		expect(shipped.markdown).toBe(store.get(GLOBAL_DEFAULT_TEMPLATE_ID)?.markdown);
		// Built-in templates can be a project default, but never change or disappear.
		expect((await request("/default?projectId=p2", "PUT", { templateId: GLOBAL_DEFAULT_TEMPLATE_ID })).status).toBe(
			200,
		);
		expect((await request(`/${shipped.id}`, "PUT", { ...shipped, name: "改名" })).status).toBe(400);
		expect((await request(`/${shipped.id}`, "DELETE", {})).status).toBe(400);
		expect(store.get(shipped.id)?.name).toBe(shipped.name);
		const created = await request("", "POST", { name: "全局模板", markdown: "## 总结" });
		expect(created.status).toBe(201);
		const template = (await created.json()) as ReportTemplate;
		expect(template.builtin).toBe(false);
		expect((await request("/default?projectId=p1", "PUT", { templateId: template.id })).status).toBe(200);
		const list = (await (await fetch(`${base}?projectId=p1`)).json()) as ReportTemplateList;
		expect(list.defaultTemplateId).toBe(template.id);
		expect(list.items.filter((item) => !item.builtin)[0]).not.toHaveProperty("markdown");
		const otherProject = (await (await fetch(`${base}?projectId=p2`)).json()) as ReportTemplateList;
		expect(otherProject.items).toHaveLength(builtinIds.length + 1);
		expect(otherProject.defaultTemplateId).toBe(GLOBAL_DEFAULT_TEMPLATE_ID);
		expect(
			(await request(`/${template.id}`, "PUT", { name: "更新", markdown: "## 更新", revision: template.revision }))
				.status,
		).toBe(200);
		expect((await request(`/${template.id}`, "PUT", { ...template, markdown: "## 过时" })).status).toBe(409);
		expect((await request("/default?projectId=missing", "PUT", { templateId: template.id })).status).toBe(409);
		expect((await request("", "POST", { name: "坏模板", markdown: 42 })).status).toBe(400);
		expect(
			(await request("", "POST", { name: "过大模板", markdown: "a".repeat(REPORT_TEMPLATE_MAX_BYTES + 1) })).status,
		).toBe(400);
		expect(
			(await fetch(base, { method: "POST", headers: { "content-type": "application/json" }, body: "{" })).status,
		).toBe(400);
		expect((await fetch(base, { method: "POST", body: "{}" })).status).toBe(415);
		authorized = false;
		expect((await request("", "POST", { name: "禁止", markdown: "# 禁止" })).status).toBe(401);
		expect((await fetch(base)).status).toBe(401);
		authorized = true;
		// null clears a project default; the project then follows the global default.
		expect((await request("/default?projectId=p1", "PUT", { templateId: null })).status).toBe(200);
		expect((await request(`/${template.id}`, "DELETE", {})).status).toBe(200);
		expect((await fetch(`${base}/${template.id}`)).status).toBe(404);
		expect(store.defaultId("p1")).toBeNull();
	} finally {
		reports.close();
	}
});

test("engineering creation freezes the selected or default template and restores it without applying later template changes", async () => {
	const template = store.create("工程报告", "## 工程结论\n\n## 原始证据");
	store.setDefault("p1", template.id);
	let manager = new EngineManager(root, engineHooks(), acquire);
	try {
		const engine = await manager.createEngine(project(), input);
		expect(engine.reportTemplate?.markdown).toBe(template.markdown);
		// No selection follows the project default, then the global default; a selection overrides both.
		const fallback = await manager.createEngine(project("p2", "无默认"), input);
		expect(fallback.reportTemplate?.id).toBe(GLOBAL_DEFAULT_TEMPLATE_ID);
		const chosen = await manager.createEngine(project(), { ...input, reportTemplateId: GLOBAL_DEFAULT_TEMPLATE_ID });
		expect(chosen.reportTemplate?.id).toBe(GLOBAL_DEFAULT_TEMPLATE_ID);
		store.update(template.id, template.revision, "新版", "## 新结构");
		store.delete(template.id);
		manager.dispose();
		manager = new EngineManager(root, engineHooks(), acquire);
		const restored = manager.getEngine(engine.id)!;
		expect(restored.reportTemplate?.markdown).toBe(template.markdown);
		const brief = buildCommanderBrief(restored, [], [], "resume", { bash: false, read: false });
		expect(brief).toContain(template.markdown);
		expect(brief).toContain("保留章节标题及顺序");
		expect(
			buildCommanderBrief(manager.getEngine(fallback.id)!, [], [], "resume", { bash: false, read: false }),
		).toContain("<report-template>");
		await expect(manager.createEngine(project(), { ...input, reportTemplateId: template.id })).rejects.toThrow(
			"不存在",
		);
	} finally {
		manager.dispose();
	}
});

test("an engine changes its report template only before it starts or while it is paused", async () => {
	const one = store.create("甲模板", "## 甲");
	const two = store.create("乙模板", "## 乙");
	const seed = new EngineStore(`${root}/engines.db`);
	const seeded = (name: string, status: "paused" | "completed") =>
		seed.createEngine({
			projectId: "p1",
			projectName: "项目",
			name,
			targets: [{ target: "https://fixture.invalid" }],
			doctrines: ["attack-defense-web"],
			limits,
			gateMode: "auto",
			status,
		});
	// Rows from before templates were required carry none.
	const paused = seeded("旧工程-暂停", "paused");
	const finished = seeded("旧工程-完成", "completed");
	seed.close();
	let changes = 0;
	const hooks = {
		...engineHooks(),
		onChange: () => {
			changes += 1;
		},
	};
	let manager = new EngineManager(root, hooks, acquire);
	try {
		// One that can still run takes the default; a finished run keeps the record of having had none.
		expect(manager.getEngine(paused.id)?.reportTemplate?.id).toBe(GLOBAL_DEFAULT_TEMPLATE_ID);
		expect(manager.getEngine(finished.id)?.reportTemplate).toBeNull();
		const scheduled = await manager.createEngine(project(), input);
		const before = changes;
		manager.setReportTemplate(scheduled.id, one.id);
		manager.setReportTemplate(paused.id, two.id);
		expect(manager.getEngine(scheduled.id)?.reportTemplate?.id).toBe(one.id);
		expect(manager.getEngine(paused.id)?.reportTemplate?.id).toBe(two.id);
		// Each change is what refreshes the consoles.
		expect(changes - before).toBe(2);
		// An unknown template changes nothing.
		expect(() => manager.setReportTemplate(scheduled.id, "missing")).toThrow("不存在");
		expect(manager.getEngine(scheduled.id)?.reportTemplate?.id).toBe(one.id);
		expect(() => manager.setReportTemplate(finished.id, one.id)).toThrow("不能更换");
		expect(() => manager.setReportTemplate("engine-missing", one.id)).toThrow("不存在");
	} finally {
		manager.dispose();
	}
	// A running commander already holds its template: the one it started with is the one the report uses.
	writeTestModel(root, { baseUrl: "http://127.0.0.1:9/v1", apiKey: "fixture", modelId: "fixture" });
	manager = new EngineManager(root, engineHooks(), acquire);
	try {
		const pending = manager.createEngine(project(), { ...input, schedule: undefined });
		const running = manager.listEngines("p1").find((engine) => engine.status === "running")!;
		expect(running.reportTemplate?.id).toBe(GLOBAL_DEFAULT_TEMPLATE_ID);
		expect(() => manager.setReportTemplate(running.id, one.id)).toThrow("不能更换");
		if (manager.getEngine(running.id)?.status === "running") await manager.pauseEngine(running.id);
		await pending.catch(() => {});
	} finally {
		manager.dispose();
	}
});
