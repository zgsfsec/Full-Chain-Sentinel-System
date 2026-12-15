import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { buildCoordinatorBrief, EngineManager } from "../src/engine.ts";
import { normalizeSchedule } from "../src/engine-schedule.ts";
import { EngineStore } from "../src/engine-store.ts";
import type { SentinelEngineCreateInput } from "../src/protocol.ts";
import { handleReportApi } from "../src/report-api.ts";
import {
	BUILTIN_HTML_DOC_TEMPLATE_ID,
	BUILTIN_HTML_REPORT_TEMPLATES,
	builtinHtmlTemplateRevision,
} from "../src/report-html-builtins.ts";
import { BUILTIN_HTML_REDTEAM_TEMPLATE_ID } from "../src/report-html-redteam.ts";
import {
	findReportSection,
	HTML_TEMPLATE_MAX_BYTES,
	HTML_TEMPLATE_MAX_FIELDS,
	HTML_TEMPLATE_MAX_SECTIONS,
	HTML_TEMPLATE_STARTER,
	htmlTemplateFieldError,
	htmlTemplateSectionError,
	missingReportSections,
	normalizeSectionTitle,
	parseHtmlPlaceholders,
	reportTemplateKind,
	splitReportSections,
	validateHtmlTemplate,
	validateHtmlTemplateFields,
	validateHtmlTemplateSections,
} from "../src/report-html-template.ts";
import {
	BUILTIN_PENTEST_TEMPLATE_ID,
	BUILTIN_REPORT_TEMPLATES,
	builtinTemplateRevision,
} from "../src/report-template-builtins.ts";
import {
	REPORT_TEMPLATE_MAX_BYTES,
	ReportTemplateStore,
	reportTemplatePrompt,
	resolveReportTemplate,
} from "../src/report-templates.ts";
import type {
	HtmlReportTemplate,
	HtmlReportTemplateSnapshot,
	HtmlTemplateField,
	HtmlTemplateSection,
	ReportTemplate,
	ReportTemplateList,
	ReportTemplateSnapshot,
} from "../src/report-types.ts";
import { ReportStore } from "../src/reports.ts";
import { openSqliteDatabase } from "../src/sqlite.ts";
import { writeTestModel } from "./model-fixtures.ts";

const builtinIds = BUILTIN_REPORT_TEMPLATES.map((template) => template.id);
const htmlBuiltinIds = BUILTIN_HTML_REPORT_TEMPLATES.map((template) => template.id);
const engineHooks = () => ({
	onChange: () => {},
	onCoordinatorEvent: () => {},
	onMemberEvent: () => {},
	onPost: () => {},
});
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
	reportTemplateId: BUILTIN_PENTEST_TEMPLATE_ID,
	limits,
	schedule: { timezone: "UTC", startAt: Date.now() + 3600000 },
};
const project = (id = "p1", name = "项目") => ({ id, name, cwd: root });

/** An HTML template's fields: what the agent reports, what the operator fills in. */
const coverFields: HtmlTemplateField[] = [
	{ name: "reportNo", label: "报告编号", description: "编号", source: "operator", required: false, format: "text" },
	{ name: "client", label: "委托方", description: "委托单位", source: "agent", required: true, format: "text" },
];
/** The chapters an HTML template declares: each one must be placed, and written. */
const chapters: HtmlTemplateSection[] = [
	{ name: "概述", description: "目标与范围" },
	{ name: "结论", description: "结论与建议" },
];
const page = (inner: string) =>
	`<html><head><title>{{title}}</title></head><body><h1>{{field:client}}</h1>{{toc}}<main>${inner}</main></body></html>`;
const cover = () => page("{{body}}");
const chaptered = () => page("{{section:概述}}<hr>{{section:结论}}");

let root: string;
let store: ReportTemplateStore;
let server: Server | undefined;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sentinel-report-templates-"));
	store = new ReportTemplateStore(root);
});

afterEach(async () => {
	vi.useRealTimers();
	if (server) {
		const closing = server;
		server = undefined;
		await new Promise<void>((resolve) => closing.close(() => resolve()));
	}
	store.close();
	rmSync(root, { recursive: true, force: true });
});

/** A report server on a loopback port, its template and report routes wired as the console wires them. */
async function listen(): Promise<{ reports: ReportStore; base: string; authorize: (value: boolean) => void }> {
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
	const authorize = (value: boolean): void => {
		authorized = value;
	};
	return { reports, base: `http://127.0.0.1:${address.port}/api/reports`, authorize };
}
const request = (url: string, method: string, body: unknown) =>
	fetch(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("built-in Markdown templates come first, and custom templates persist", () => {
	const first = store.create(" 完整报告 ", "# 结论\n\n## 证据");
	const second = store.create("简报", "# 摘要");
	const listed = store.list("markdown");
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
	expect(
		store
			.list("html")
			.filter((item) => item.builtin)
			.map((item) => item.id),
	).toEqual(htmlBuiltinIds);
	store.close();
	store = new ReportTemplateStore(root);
	expect(
		store
			.list("markdown")
			.map((item) => item.id)
			.slice(0, builtinIds.length),
	).toEqual(builtinIds);
	// A template is found by the id that was chosen, never by a default.
	expect(resolveReportTemplate(root, first.id)).toMatchObject({ name: "完整报告", markdown: first.markdown });
	expect(() => resolveReportTemplate(root, "missing")).toThrow("不存在");
});

test("every built-in Markdown template is valid and names the sections a report of its kind needs", () => {
	expect(builtinIds[0]).toBe(BUILTIN_PENTEST_TEMPLATE_ID);
	for (const template of BUILTIN_REPORT_TEMPLATES) {
		const stored = store.get(template.id);
		expect(stored, template.id).toMatchObject({ builtin: true, kind: "markdown", markdown: template.markdown });
		expect(Buffer.byteLength(template.markdown)).toBeLessThan(REPORT_TEMPLATE_MAX_BYTES);
		expect(template.markdown).toMatch(/^# \S[^\n]*报告\n/);
		expect(template.markdown).not.toMatch(/\{\{|\$\{/);
		expect(template.markdown).toContain("证据与文件清单");
	}
});

test("every built-in HTML template validates, and places every chapter it declares", () => {
	expect(htmlBuiltinIds[0]).toBe(BUILTIN_HTML_DOC_TEMPLATE_ID);
	for (const template of BUILTIN_HTML_REPORT_TEMPLATES) {
		expect(() => validateHtmlTemplate(template.html, template.fields, template.sections), template.id).not.toThrow();
		expect(store.getHtml(template.id), template.id).toMatchObject({
			builtin: true,
			kind: "html",
			html: template.html,
			sections: template.sections,
			fields: template.fields,
		});
		const used = parseHtmlPlaceholders(template.html).flatMap((item) => (item.kind === "field" ? [item.name] : []));
		for (const name of used)
			expect(
				template.fields.some((item) => item.name === name),
				name,
			).toBe(true);
	}
	// The plain document takes the whole report and asks nobody for anything; the formal one adds cover fields.
	const [plain, formal, split] = BUILTIN_HTML_REPORT_TEMPLATES;
	expect(plain).toMatchObject({ sections: [], fields: [] });
	expect(plain.html).toContain("{{body}}");
	expect(formal.fields.map((field) => field.source).sort()).toEqual(["agent", "agent", "operator", "operator"]);
	expect(formal.sections).toEqual([]);
	// The chaptered one states its chapters, and the agent has to write each of them.
	expect(split.sections.length).toBeGreaterThan(1);
	expect(split.html).not.toContain("{{body}}");
	for (const section of split.sections) expect(split.html).toContain(`{{section:${section.name}}}`);
	// What a new HTML template starts from in the editor is a valid template too.
	expect(() => validateHtmlTemplate(HTML_TEMPLATE_STARTER, [], [])).not.toThrow();
});

test("the built-in red team report opens with the statistics and draws two charts from what the agent reports", () => {
	const redteam = BUILTIN_HTML_REPORT_TEMPLATES.find((template) => template.id === BUILTIN_HTML_REDTEAM_TEMPLATE_ID)!;
	expect(redteam.name).toBe("渗透红队");
	// The statistics come first, and in the order the page shows them, so what the agent writes matches the contents and the numbering.
	expect(redteam.sections.map((section) => section.name)).toEqual(["统计信息", "范围", "资产", "漏洞"]);
	// Both charts read a table the agent reports, and the one the page cannot do without is required.
	const charts = parseHtmlPlaceholders(redteam.html).flatMap((item) =>
		item.kind === "chart" ? [`${item.chart}:${item.name}`] : [],
	);
	expect(charts).toEqual(["pie:severityStats", "bars:typeStats"]);
	// The vulnerabilities are folded: one item per third-level subsection, opened by the reader.
	expect(redteam.html).toContain("{{details:漏洞}}");
	expect(redteam.html).not.toContain("{{section:漏洞}}");
	for (const name of ["severityStats", "typeStats"])
		expect(redteam.fields.find((field) => field.name === name)).toMatchObject({
			source: "agent",
			format: "markdown",
		});
	expect(redteam.fields.find((field) => field.name === "severityStats")?.required).toBe(true);
	// The agent is told what each chapter holds, and to report the counts as fields rather than in a chapter.
	const prompt = reportTemplatePrompt({
		id: redteam.id,
		name: redteam.name,
		revision: "r",
		html: redteam.html,
		sections: redteam.sections,
		fields: redteam.fields,
	});
	expect(prompt).toContain("报告模板：渗透红队（HTML 报告）");
	expect(prompt).toContain("- 统计信息：");
	// The agent is told that each vulnerability is folded, so its headings are worth writing well.
	expect(prompt).toContain("每个小节在页面上是一项，默认收起，点标题展开");
	// Every vulnerability has to say how it was reproduced: steps, the raw request and response, what was seen, evidence.
	expect(prompt).toContain("四级标题「复现过程」，必须有");
	// The overview table stays in view: a heading of its own would have it folded away like a vulnerability.
	expect(prompt).toContain("不要给表格另起三级标题");
	expect(prompt).toContain("- severityStats（漏洞等级分布，必填）：");
	expect(prompt).not.toContain("- reportNo");
});

test("stored built-ins follow the shipped text", () => {
	// What an older console version left behind: same id, different text.
	const db = openSqliteDatabase(join(root, "report-templates.db"));
	db.prepare("UPDATE report_templates SET markdown = 'stale', revision = 'old' WHERE id = ?").run(
		BUILTIN_PENTEST_TEMPLATE_ID,
	);
	db.prepare("UPDATE report_templates SET html = 'stale', revision = 'old' WHERE id = ?").run(
		BUILTIN_HTML_DOC_TEMPLATE_ID,
	);
	db.close();
	store.close();
	store = new ReportTemplateStore(root);
	expect(store.get(BUILTIN_PENTEST_TEMPLATE_ID)).toMatchObject({
		builtin: true,
		markdown: BUILTIN_REPORT_TEMPLATES[0].markdown,
		revision: builtinTemplateRevision(BUILTIN_REPORT_TEMPLATES[0]),
	});
	expect(store.getHtml(BUILTIN_HTML_DOC_TEMPLATE_ID)).toMatchObject({
		builtin: true,
		html: BUILTIN_HTML_REPORT_TEMPLATES[0].html,
		revision: builtinHtmlTemplateRevision(BUILTIN_HTML_REPORT_TEMPLATES[0]),
	});
});

test("HTML templates are listed apart from Markdown ones, and an id answers to its own kind", () => {
	const markdown = store.create("工程报告", "## 结论");
	const html = store.createHtml(" 交付版 ", cover(), [], coverFields);
	expect(
		store
			.list("html")
			.slice(0, htmlBuiltinIds.length)
			.map((item) => [item.id, item.builtin]),
	).toEqual(htmlBuiltinIds.map((id) => [id, true]));
	expect(store.list("html").at(-1)).toMatchObject({ id: html.id, name: "交付版", kind: "html", builtin: false });
	expect(store.list("html").at(-1)).not.toHaveProperty("html");
	// A template answers only to its own kind.
	expect(store.get(html.id)).toBeUndefined();
	expect(store.getHtml(markdown.id)).toBeUndefined();
	expect(store.getHtml(html.id)).toMatchObject({ html: html.html, sections: [], fields: coverFields });
	expect(store.snapshotOf(markdown.id)).toEqual({
		id: markdown.id,
		name: "工程报告",
		revision: markdown.revision,
		markdown: "## 结论",
	});
	expect(store.snapshotOf(html.id)).toMatchObject({ html: html.html, sections: [], fields: coverFields });
	expect(() => store.snapshotOf("missing")).toThrow("报告模板不存在或已删除，请重新选择。");
	// The snapshot is a copy: what the template becomes afterwards is not what was frozen.
	const frozen = store.snapshotOf(html.id);
	const updated = store.updateHtml(html.id, html.revision, "交付版", chaptered(), chapters, coverFields);
	expect(updated).toMatchObject({ revision: expect.any(String), html: chaptered(), sections: chapters });
	expect(updated?.revision).not.toBe(html.revision);
	// A save against a revision that is no longer current changes nothing.
	expect(store.updateHtml(html.id, html.revision, "过时", cover(), [], coverFields)).toBeUndefined();
	expect(frozen).toMatchObject({ html: cover(), sections: [] });
	expect(store.getHtml(html.id)?.html).toBe(chaptered());
	expect(store.delete(html.id)).toBe(true);
	expect(store.delete(html.id)).toBe(false);
});

test("a database from before HTML templates keeps its templates and loses its project defaults", () => {
	store.close();
	for (const suffix of ["", "-wal", "-shm"]) rmSync(join(root, `report-templates.db${suffix}`), { force: true });
	const db = openSqliteDatabase(join(root, "report-templates.db"));
	db.exec(`
		CREATE TABLE report_templates (
			id TEXT PRIMARY KEY, name TEXT NOT NULL, markdown TEXT NOT NULL,
			revision TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, builtin INTEGER NOT NULL DEFAULT 0
		);
		CREATE TABLE report_template_defaults (
			project_id TEXT PRIMARY KEY, template_id TEXT REFERENCES report_templates(id) ON DELETE SET NULL
		);
	`);
	db.prepare("INSERT INTO report_templates VALUES ('legacy', '旧模板', '## 旧', 'r1', 'c', 'u', 0)").run();
	db.prepare("INSERT INTO report_template_defaults VALUES ('p1', 'legacy')").run();
	db.close();
	store = new ReportTemplateStore(root);
	expect(store.get("legacy")).toMatchObject({ markdown: "## 旧", kind: "markdown", builtin: false });
	expect(store.list("html").filter((item) => item.builtin)).toHaveLength(htmlBuiltinIds.length);
	// A default would pick a template nobody chose, so the table that held them is gone.
	const after = openSqliteDatabase(join(root, "report-templates.db"));
	expect(
		after.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'report_template_defaults'").get(),
	).toBeUndefined();
	after.close();
});

test("an HTML template that could not serve every report, or that runs code, is refused", () => {
	expect(() => validateHtmlTemplate(cover(), coverFields)).not.toThrow();
	expect(() => validateHtmlTemplate(chaptered(), coverFields, chapters)).not.toThrow();
	for (const [html, message] of [
		["", "正文"],
		["<p>{{body}}</p><script>alert(1)</script>", "脚本"],
		['<p onclick="x()">{{body}}</p>', "事件处理"],
		['<a href="javascript:alert(1)">{{body}}</a>', "javascript:"],
		["<iframe>{{body}}</iframe>", "iframe"],
		["<p>{{summary}}</p>{{body}}", "不认识的占位符"],
		["{{field:client}}{{field:nobody}}", "不在字段表里"],
		["<p>{{title}}</p>", "至少要用"],
		// A chapter the section table does not know has nothing to be written for it.
		["{{section:概述}}", "不在章节表里"],
		[`<p>{{body}}</p>${"中".repeat(HTML_TEMPLATE_MAX_BYTES / 3)}`, "256 KB"],
	] as const)
		expect(() => validateHtmlTemplate(html, coverFields), html).toThrow(message);
	// The report would be placed twice over: whole, and again chapter by chapter.
	expect(() => validateHtmlTemplate(page("{{body}}{{section:概述}}"), coverFields, chapters)).toThrow("不能同时用");
	// A declared chapter the page never places would never be written.
	expect(() => validateHtmlTemplate(cover(), coverFields, chapters)).toThrow("章节「概述」没有放进模板");
	expect(() => validateHtmlTemplate("{{section:概述}}", coverFields, chapters)).toThrow("章节「结论」没有放进模板");
	// The editor's preview lets a placed-but-undeclared chapter through while its row is being filled in.
	expect(() => validateHtmlTemplate("{{section:概述}}", coverFields, [], true)).not.toThrow();
	expect(() => validateHtmlTemplate("{{section:概述}}", coverFields, [])).toThrow();
	// A chart is drawn from the table its field holds: there must be a field, and it must hold Markdown.
	const table: HtmlTemplateField = {
		name: "stats",
		label: "统计",
		description: "",
		source: "agent",
		required: true,
		format: "markdown",
	};
	expect(() => validateHtmlTemplate("<main>{{body}}{{pie:stats}}</main>", [table])).not.toThrow();
	expect(() => validateHtmlTemplate("<main>{{body}}{{pie:stats}}</main>", coverFields)).toThrow(
		"{{pie:stats}} 对应的字段不在字段表里",
	);
	expect(() => validateHtmlTemplate("<main>{{body}}{{bars:client}}</main>", coverFields)).toThrow(
		"{{bars:client}} 要画成图表，字段 client 的格式必须是 markdown",
	);
	expect(() => validateHtmlTemplate("<main>{{body}}{{pie:stats}}</main>", [table], [], true)).not.toThrow();
	// A chapter placed folded is still a placed chapter: declared, and not next to the whole body.
	expect(() =>
		validateHtmlTemplate("<main>{{details:概述}}{{section:结论}}</main>", coverFields, chapters),
	).not.toThrow();
	expect(() => validateHtmlTemplate("<main>{{details:概述}}</main>", coverFields, chapters)).toThrow(
		"章节「结论」没有放进模板",
	);
	expect(() => validateHtmlTemplate("<main>{{details:Nobody}}</main>", coverFields, chapters)).toThrow(
		"{{details:Nobody}} 对应的章节不在章节表里",
	);
	expect(() => validateHtmlTemplate("<main>{{body}}{{details:概述}}</main>", coverFields, chapters)).toThrow(
		"不能同时用",
	);
	for (const fields of [
		[coverFields[0], coverFields[0]],
		[{ ...coverFields[0], name: "报告编号" }],
		[{ ...coverFields[0], label: "" }],
		[{ ...coverFields[0], source: "system" }],
		[{ ...coverFields[0], required: "yes" }],
		[{ ...coverFields[0], format: "html" }],
	]) {
		const invalid = fields as unknown as HtmlTemplateField[];
		expect(() => validateHtmlTemplateFields(invalid)).toThrow();
	}
	for (const sections of [[chapters[0], chapters[0]], [{ ...chapters[0], name: "" }], "not a list"]) {
		const invalid = sections as unknown as HtmlTemplateSection[];
		expect(() => validateHtmlTemplateSections(invalid)).toThrow();
	}
	expect(
		validateHtmlTemplateFields(
			Array.from({ length: HTML_TEMPLATE_MAX_FIELDS }, (_, index) => ({ ...coverFields[0], name: `f${index}` })),
		),
	).toHaveLength(HTML_TEMPLATE_MAX_FIELDS);
	expect(
		validateHtmlTemplateSections(
			Array.from({ length: HTML_TEMPLATE_MAX_SECTIONS }, (_, index) => ({ name: `章节${index}`, description: "" })),
		),
	).toHaveLength(HTML_TEMPLATE_MAX_SECTIONS);
	expect(() => validateHtmlTemplateFields("not a list")).toThrow();
});

test("the checks run in the browser too, which has no Buffer", () => {
	// The editor checks its draft with these same functions before it saves. They
	// ran on Node's Buffer once, and the editor could neither preview nor save.
	const { Buffer: buffer } = globalThis;
	Object.defineProperty(globalThis, "Buffer", { value: undefined, configurable: true, writable: true });
	try {
		expect(() => validateHtmlTemplate(HTML_TEMPLATE_STARTER, [], [])).not.toThrow();
		expect(() => validateHtmlTemplateFields(coverFields)).not.toThrow();
		expect(() => validateHtmlTemplateSections(chapters)).not.toThrow();
		// The limit counts bytes, not characters: a CJK character is three.
		expect(() => validateHtmlTemplate(`<p>{{body}}</p>${"中".repeat(HTML_TEMPLATE_MAX_BYTES / 3)}`, [], [])).toThrow(
			"256 KB",
		);
	} finally {
		Object.defineProperty(globalThis, "Buffer", { value: buffer, configurable: true, writable: true });
	}
});

test("a field or a chapter of a template's tables says on its own what is wrong with it", () => {
	expect(htmlTemplateFieldError(coverFields[0])).toBeNull();
	expect(htmlTemplateFieldError({ ...coverFields[0], name: "" })).toBe(
		"字段名只能用字母、数字、横线和下划线，1–40 个字符。",
	);
	expect(htmlTemplateFieldError({ ...coverFields[1], label: " " })).toBe("字段 client 的显示名须为 1–60 个字符。");
	expect(htmlTemplateSectionError(chapters[0])).toBeNull();
	expect(htmlTemplateSectionError({ ...chapters[0], name: "" })).toBe(
		"章节名须为 1–60 个字符的单行文字，不含 #、花括号和竖线。",
	);
	// A heading is one line, and a chapter name is a heading.
	expect(htmlTemplateSectionError({ ...chapters[0], name: "两行\n标题" })).not.toBeNull();
	expect(htmlTemplateSectionError({ ...chapters[0], name: "带 # 的标题" })).not.toBeNull();
	expect(htmlTemplateSectionError({ ...chapters[0], description: "长".repeat(501) })).toBe(
		"章节 概述 的填写说明不能超过 500 个字符。",
	);
	expect(htmlTemplateSectionError({ ...chapters[0], description: 42 })).not.toBeNull();
});

test("a report splits at its second-level headings, and a template finds a section without its number", () => {
	const split = splitReportSections(
		["# 报告", "开头", "## 1. 概述", "正文一", "### 1.1 小节", "## 2. 漏洞详情 ##", "正文二", "## 修复建议"].join(
			"\n",
		),
	);
	expect(split.preamble).toBe("# 报告\n开头");
	expect(split.sections.map((section) => section.title)).toEqual(["1. 概述", "2. 漏洞详情", "修复建议"]);
	expect(split.sections[0].body).toBe("正文一\n### 1.1 小节");
	expect(split.sections[2].body).toBe("");
	expect(splitReportSections("# 只有正文")).toEqual({ preamble: "# 只有正文", sections: [] });
	expect(normalizeSectionTitle("3. 测试方法")).toBe("测试方法");
	expect(normalizeSectionTitle("第2章 测试方法。")).toBe("测试方法");
	expect(normalizeSectionTitle("（一）测试方法")).toBe("测试方法");
	expect(findReportSection(split.sections, "概述")).toBe(0);
	expect(findReportSection(split.sections, "漏洞详情")).toBe(1);
	expect(findReportSection(split.sections, "详情")).toBe(1);
	expect(findReportSection(split.sections, "概述xx")).toBe(-1);
	expect(findReportSection(split.sections, "")).toBe(-1);
	// The chapters a template declares are what a report must contain, numbering aside.
	expect(missingReportSections(chapters, "## 1. 概述\n\n## 结论")).toEqual([]);
	expect(missingReportSections(chapters, "## 概述\n\n## 总结")).toEqual(["结论"]);
	expect(missingReportSections(chapters, "正文")).toEqual(["概述", "结论"]);
	expect(missingReportSections([], "正文")).toEqual([]);
	expect(parseHtmlPlaceholders("{{title}} {{ field:client }} {{section:概述}} {{toc}} {{??}}")).toEqual([
		{ kind: "title" },
		{ kind: "field", name: "client" },
		{ kind: "section", name: "概述" },
		{ kind: "toc" },
		{ kind: "unknown", text: "??" },
	]);
	// A chart names the field that holds its table; a word the template does not know is still unknown.
	expect(parseHtmlPlaceholders("{{pie:stats}} {{ bars:stats }} {{line:stats}}")).toEqual([
		{ kind: "chart", chart: "pie", name: "stats" },
		{ kind: "chart", chart: "bars", name: "stats" },
		{ kind: "unknown", text: "line:stats" },
	]);
	// A chapter can be placed folded: every third-level subsection under it becomes an item the reader opens.
	expect(parseHtmlPlaceholders("{{ details:漏洞 }}")).toEqual([{ kind: "details", name: "漏洞" }]);
	expect(reportTemplateKind(null)).toBeNull();
	expect(reportTemplateKind({ id: "m", name: "m", revision: "r", markdown: "# 报告" })).toBe("markdown");
	expect(
		reportTemplateKind({
			id: "h",
			name: "h",
			revision: "r",
			html: "<main>{{body}}</main>",
			sections: [],
			fields: [],
		}),
	).toBe("html");
});

test("the agent is told what to write from the template, whichever kind it is", () => {
	const markdown: ReportTemplateSnapshot = { id: "m", name: "渗透测试报告", revision: "r", markdown: "## 1. 概述" };
	const html: HtmlReportTemplateSnapshot = {
		id: "h",
		name: "分章交付",
		revision: "r",
		html: chaptered(),
		sections: chapters,
		fields: coverFields,
	};
	// A branch or an engine from before templates were required has nothing to follow.
	expect(reportTemplatePrompt(null)).toBe("");
	expect(reportTemplatePrompt(undefined)).toBe("");
	expect(reportTemplatePrompt(markdown)).toContain("报告模板：渗透测试报告（Markdown 报告）");
	expect(reportTemplatePrompt(markdown)).toContain("<report-template>\n## 1. 概述\n</report-template>");
	const prompt = reportTemplatePrompt(html);
	expect(prompt).toContain("报告模板：分章交付（HTML 报告）");
	expect(prompt).toContain("正文必须包含这些二级标题");
	expect(prompt).toContain("- 概述：目标与范围");
	expect(prompt).toContain("- 结论：结论与建议");
	expect(prompt).toContain("client（委托方，必填）：委托单位");
	// The operator's own fields are none of the agent's business, and nor is the page itself.
	expect(prompt).not.toContain("reportNo");
	expect(prompt).not.toContain("<html>");
	const free = reportTemplatePrompt({ ...html, sections: [], html: cover(), fields: [] });
	expect(free).toContain("模板没有固定章节");
	expect(free).not.toContain("fields");
	expect(free).not.toContain("正文必须包含");
});

test("the template API lists, creates, edits and deletes each kind apart, and sets no default", async () => {
	const { reports, base, authorize } = await listen();
	const requestAt = (path: string, method: string, body: unknown) => request(`${base}/${path}`, method, body);
	try {
		const initial = (await (await fetch(`${base}/templates`)).json()) as ReportTemplateList;
		expect(initial.items.map((item) => item.id)).toEqual(builtinIds);
		expect(Object.keys(initial)).toEqual(["items"]);
		const shipped = (await (
			await fetch(`${base}/templates/${BUILTIN_PENTEST_TEMPLATE_ID}`)
		).json()) as ReportTemplate;
		expect(shipped.builtin).toBe(true);
		expect(shipped.markdown).toBe(store.get(BUILTIN_PENTEST_TEMPLATE_ID)?.markdown);
		// There is no default to set any more: `default` is read as a template id, so
		// the request an old console sends sets nothing and is refused.
		expect((await requestAt("templates/default?projectId=p2", "PUT", { templateId: shipped.id })).status).toBe(400);
		expect((await fetch(`${base}/templates/default`)).status).toBe(404);
		// Built-in templates never change or disappear.
		expect((await requestAt(`templates/${shipped.id}`, "PUT", { ...shipped, name: "改名" })).status).toBe(400);
		expect((await requestAt(`templates/${shipped.id}`, "DELETE", {})).status).toBe(400);
		expect(store.get(shipped.id)?.name).toBe(shipped.name);
		const created = await requestAt("templates", "POST", { name: "全局模板", markdown: "## 总结" });
		expect(created.status).toBe(201);
		const template = (await created.json()) as ReportTemplate;
		expect(template.builtin).toBe(false);
		const list = (await (await fetch(`${base}/templates`)).json()) as ReportTemplateList;
		expect(list.items.filter((item) => !item.builtin)[0]).not.toHaveProperty("markdown");
		expect(
			(
				await requestAt(`templates/${template.id}`, "PUT", {
					name: "更新",
					markdown: "## 更新",
					revision: template.revision,
				})
			).status,
		).toBe(200);
		expect((await requestAt(`templates/${template.id}`, "PUT", { ...template, markdown: "## 过时" })).status).toBe(
			409,
		);
		expect((await requestAt(`templates/${template.id}`, "DELETE", {})).status).toBe(200);
		expect((await fetch(`${base}/templates/${template.id}`)).status).toBe(404);
		// Malformed bodies and an expired login.
		expect((await requestAt("templates", "POST", { name: "坏模板", markdown: 42 })).status).toBe(400);
		expect(
			(
				await requestAt("templates", "POST", {
					name: "过大模板",
					markdown: "a".repeat(REPORT_TEMPLATE_MAX_BYTES + 1),
				})
			).status,
		).toBe(400);
		expect(
			(
				await fetch(`${base}/templates`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: "{",
				})
			).status,
		).toBe(400);
		expect((await fetch(`${base}/templates`, { method: "POST", body: "{}" })).status).toBe(415);
		authorize(false);
		expect((await requestAt("templates", "POST", { name: "禁止", markdown: "# 禁止" })).status).toBe(401);
		expect((await fetch(`${base}/templates`)).status).toBe(401);
	} finally {
		reports.close();
	}
});

test("the HTML template API stores the page with its two tables and refuses what does not hold together", async () => {
	const { reports, base, authorize } = await listen();
	const requestAt = (path: string, method: string, body: unknown) => request(`${base}/${path}`, method, body);
	try {
		const initial = (await (await fetch(`${base}/html-templates`)).json()) as ReportTemplateList;
		expect(initial.items.map((item) => item.id)).toEqual(htmlBuiltinIds);
		// Each list holds its own kind only.
		const markdown = (await (await fetch(`${base}/templates`)).json()) as ReportTemplateList;
		expect(markdown.items.map((item) => item.id)).toEqual(builtinIds);
		// A Markdown template is not an HTML one, and `default` is only a template id here.
		expect((await fetch(`${base}/html-templates/${BUILTIN_PENTEST_TEMPLATE_ID}`)).status).toBe(404);
		expect(
			(await requestAt("html-templates/default?projectId=p1", "PUT", { templateId: BUILTIN_HTML_DOC_TEMPLATE_ID }))
				.status,
		).toBe(400);
		const refused = await requestAt("html-templates", "POST", {
			name: "带脚本",
			html: '<p onclick="x()">{{body}}</p>',
			sections: [],
			fields: [],
		});
		expect(refused.status).toBe(400);
		expect(((await refused.json()) as { error: string }).error).toContain("事件处理");
		// A chapter placed but not declared, and a chapter declared but not placed.
		const undeclared = await requestAt("html-templates", "POST", {
			name: "章节未声明",
			html: "{{section:概述}}",
			sections: [],
			fields: [],
		});
		expect(undeclared.status).toBe(400);
		expect(((await undeclared.json()) as { error: string }).error).toContain("不在章节表里");
		const unplaced = await requestAt("html-templates", "POST", {
			name: "章节未放置",
			html: "{{section:概述}}",
			sections: chapters,
			fields: [],
		});
		expect(unplaced.status).toBe(400);
		expect(((await unplaced.json()) as { error: string }).error).toContain("没有放进模板");
		expect(
			(
				await requestAt("html-templates", "POST", {
					name: "两套正文",
					html: "{{body}}{{section:概述}}",
					sections: chapters,
					fields: [],
				})
			).status,
		).toBe(400);
		expect(
			(
				await requestAt("html-templates", "POST", {
					name: "缺正文",
					html: "<p>{{title}}</p>",
					sections: [],
					fields: [],
				})
			).status,
		).toBe(400);
		// The tables are part of the template: a request without them is not a template.
		expect((await requestAt("html-templates", "POST", { name: "缺表", html: cover() })).status).toBe(400);
		// A chart reads a field of the table: one that names no field is refused over HTTP as it is in the store.
		const noChartField = await requestAt("html-templates", "POST", {
			name: "图表没有字段",
			html: "<main>{{body}}{{pie:nobody}}</main>",
			sections: [],
			fields: [],
		});
		expect(noChartField.status).toBe(400);
		expect(((await noChartField.json()) as { error: string }).error).toContain(
			"{{pie:nobody}} 对应的字段不在字段表里",
		);
		expect((await requestAt("html-templates", "POST", { name: "缺 HTML", sections: [], fields: [] })).status).toBe(
			400,
		);
		const created = await requestAt("html-templates", "POST", {
			name: "交付",
			html: chaptered(),
			sections: chapters,
			fields: coverFields,
		});
		expect(created.status).toBe(201);
		const template = (await created.json()) as HtmlReportTemplate;
		expect(template).toMatchObject({
			builtin: false,
			kind: "html",
			html: chaptered(),
			sections: chapters,
			fields: coverFields,
		});
		const list = (await (await fetch(`${base}/html-templates`)).json()) as ReportTemplateList;
		expect(list.items).toHaveLength(htmlBuiltinIds.length + 1);
		expect(list.items.at(-1)).not.toHaveProperty("html");
		// A placeholder for a field the table does not declare is refused; the stored template stays.
		const undeclaredField = await requestAt(`html-templates/${template.id}`, "PUT", {
			name: "交付",
			html: page("{{field:nobody}}{{body}}"),
			sections: [],
			fields: coverFields,
			revision: template.revision,
		});
		expect(undeclaredField.status).toBe(400);
		expect(((await undeclaredField.json()) as { error: string }).error).toContain("不在字段表里");
		expect(store.getHtml(template.id)?.html).toBe(chaptered());
		// A save that is merely behind the template's revision is a conflict, not a bad template.
		expect(
			(
				await requestAt(`html-templates/${template.id}`, "PUT", {
					name: "交付",
					html: cover(),
					sections: [],
					fields: coverFields,
					revision: "not-the-revision",
				})
			).status,
		).toBe(409);
		const shipped = (await (
			await fetch(`${base}/html-templates/${BUILTIN_HTML_DOC_TEMPLATE_ID}`)
		).json()) as HtmlReportTemplate;
		expect((await requestAt(`html-templates/${shipped.id}`, "PUT", { ...shipped, name: "改名" })).status).toBe(400);
		expect((await requestAt(`html-templates/${shipped.id}`, "DELETE", {})).status).toBe(400);
		authorize(false);
		expect((await fetch(`${base}/html-templates`)).status).toBe(401);
	} finally {
		reports.close();
	}
});

test("an engineering run names its template when it is created, and nothing is taken by default", async () => {
	const markdown = store.create("工程报告", "## 工程结论\n\n## 原始证据");
	const html = store.createHtml("工程交付", chaptered(), chapters, coverFields);
	let manager = new EngineManager(root, engineHooks(), acquire);
	try {
		// A client from before templates were required sends none.
		const { reportTemplateId: _chosen, ...withoutTemplate } = input;
		await expect(manager.createEngine(project(), withoutTemplate as SentinelEngineCreateInput)).rejects.toThrow(
			"请选择报告类型和模板",
		);
		await expect(manager.createEngine(project(), { ...input, reportTemplateId: "missing" })).rejects.toThrow(
			"不存在",
		);
		const ofMarkdown = await manager.createEngine(project(), { ...input, reportTemplateId: markdown.id });
		const ofHtml = await manager.createEngine(project(), { ...input, reportTemplateId: html.id });
		// The run's kind of report is its template's kind: one frozen copy, of either shape.
		expect(reportTemplateKind(ofMarkdown.reportTemplate)).toBe("markdown");
		expect(ofMarkdown.reportTemplate).toEqual({
			id: markdown.id,
			name: "工程报告",
			revision: markdown.revision,
			markdown: markdown.markdown,
		});
		expect(reportTemplateKind(ofHtml.reportTemplate)).toBe("html");
		expect(ofHtml.reportTemplate).toMatchObject({ html: html.html, sections: chapters, fields: coverFields });
		expect(ofHtml).not.toHaveProperty("reportHtmlTemplate");
		// Edits to and deletion of the template never reach a run that already froze it.
		store.update(markdown.id, markdown.revision, "新版", "## 新结构");
		store.updateHtml(html.id, html.revision, "新版", cover(), [], coverFields);
		store.delete(markdown.id);
		store.delete(html.id);
		manager.dispose();
		manager = new EngineManager(root, engineHooks(), acquire);
		const restoredMarkdown = manager.getEngine(ofMarkdown.id);
		const restoredHtml = manager.getEngine(ofHtml.id);
		expect(restoredMarkdown?.reportTemplate).toEqual(ofMarkdown.reportTemplate);
		expect(restoredHtml?.reportTemplate).toEqual(ofHtml.reportTemplate);
		const brief = buildCoordinatorBrief(restoredMarkdown!, [], [], [], "resume");
		expect(brief).toContain("工程总报告按以下模板撰写：");
		expect(brief).toContain(markdown.markdown);
		expect(brief).toContain("保留章节标题及顺序");
		// The coordinator of an HTML run is told its chapters and its fields, not the page.
		const htmlBrief = buildCoordinatorBrief(restoredHtml!, [], [], [], "resume");
		expect(htmlBrief).toContain("报告模板：工程交付（HTML 报告）");
		expect(htmlBrief).toContain("正文必须包含这些二级标题");
		expect(htmlBrief).toContain("- 结论：结论与建议");
		expect(htmlBrief).toContain("client（委托方，必填）：委托单位");
		expect(htmlBrief).not.toContain("<html>");
		expect(htmlBrief).not.toContain("reportNo");
	} finally {
		manager.dispose();
	}
});

test("an engine changes its template only before it starts or while it is paused, and the new kind is the report's", async () => {
	const one = store.create("甲模板", "## 甲");
	const two = store.create("乙模板", "## 乙");
	const htmlOne = store.createHtml("甲 HTML", chaptered(), chapters, coverFields);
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
		// Nothing is taken for them by default, and a finished run keeps the record of having had none.
		expect(manager.getEngine(paused.id)?.reportTemplate).toBeNull();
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
		// The template's kind is the report's kind: an HTML one makes the run's report a web page.
		manager.setReportTemplate(scheduled.id, htmlOne.id);
		expect(manager.getEngine(scheduled.id)?.reportTemplate).toMatchObject({ html: htmlOne.html, sections: chapters });
		manager.setReportTemplate(scheduled.id, two.id);
		expect(manager.getEngine(scheduled.id)?.reportTemplate).toMatchObject({ markdown: "## 乙" });
		expect(() => manager.setReportTemplate(finished.id, one.id)).toThrow("不能更换");
		expect(() => manager.setReportTemplate("engine-missing", one.id)).toThrow("不存在");
	} finally {
		manager.dispose();
	}
	// A running coordinator already holds its template: the one it started with is the one the report uses.
	writeTestModel(root, { baseUrl: "http://127.0.0.1:9/v1", apiKey: "fixture", modelId: "fixture" });
	manager = new EngineManager(root, engineHooks(), acquire);
	try {
		const pending = manager.createEngine(project(), { ...input, reportTemplateId: htmlOne.id, schedule: undefined });
		const running = manager.listEngines("p1").find((engine) => engine.status === "running");
		expect(running?.reportTemplate?.id).toBe(htmlOne.id);
		expect(() => manager.setReportTemplate(running!.id, one.id)).toThrow("不能更换");
		if (manager.getEngine(running!.id)?.status === "running") await manager.pauseEngine(running!.id);
		await pending.catch(() => {});
	} finally {
		manager.dispose();
	}
});

test("an engine from before templates were required does not start until a template is chosen", async () => {
	vi.useFakeTimers();
	const start = Date.UTC(2026, 10, 1, 0, 0, 0);
	vi.setSystemTime(new Date(start));
	const one = store.create("补选模板", "## 补选");
	const seed = new EngineStore(`${root}/engines.db`);
	const legacy = (name: string, status: "paused" | "scheduled") =>
		seed.createEngine({
			projectId: "p1",
			projectName: "项目",
			name,
			targets: [{ target: "https://fixture.invalid" }],
			doctrines: ["attack-defense-web"],
			limits,
			gateMode: "auto",
			status,
			schedule: status === "scheduled" ? normalizeSchedule({ timezone: "UTC", startAt: start + 1000 }, start) : null,
		});
	const paused = legacy("旧工程-手动暂停", "paused");
	const scheduled = legacy("旧工程-定时", "scheduled");
	seed.close();
	let checks = 0;
	const manager = new EngineManager(
		root,
		{
			onChange: () => {},
			onCoordinatorEvent: () => {},
			onMemberEvent: () => {},
			onPost: () => {},
			beforeStart: async () => {
				checks += 1;
				return { ok: true };
			},
		},
		acquire,
	);
	try {
		// Manual resume is refused before anything changes: the coordinator could not finish without a template.
		await expect(manager.resumeEngine(paused.id)).rejects.toThrow("工程还没有报告模板：请先选择报告类型和模板");
		expect(manager.getEngine(paused.id)?.status).toBe("paused");
		expect(manager.getEngine(paused.id)?.pauseNote).toBeNull();
		// A plan that reaches its start stops with the reason on the board, before the environment is checked.
		await vi.advanceTimersByTimeAsync(1000);
		await Promise.resolve();
		const stopped = manager.getEngine(scheduled.id);
		expect(stopped?.status).toBe("paused");
		expect(stopped?.startedAt).toBeNull();
		expect(stopped?.schedule?.finishedReason).toBe("start_failed");
		expect(stopped?.pauseNote).toContain("定时启动失败：工程还没有报告模板：请先选择报告类型和模板");
		expect(checks).toBe(0);
		// The operator picks one on the board; the run is an ordinary paused one again.
		manager.setReportTemplate(stopped!.id, one.id);
		expect(manager.getEngine(stopped!.id)?.reportTemplate?.id).toBe(one.id);
	} finally {
		manager.dispose();
	}
});
