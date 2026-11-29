/** How the console fills an HTML report template: the one place report Markdown becomes an HTML document. */

import { expect, test } from "vitest";
import type { HtmlReportTemplateSnapshot, HtmlTemplateField, HtmlTemplateSection } from "../../src/report-types.ts";
import {
	fieldRowError,
	htmlPreviewError,
	type HtmlTemplateDraft,
	htmlTemplateError,
	previewFields,
	previewSections,
	sectionRowError,
} from "./components/HtmlTemplateEditor.tsx";
import { chartRows, renderHtmlReport, splitSubsections } from "./report-html.tsx";

const template = (
	html: string,
	fields: HtmlTemplateField[] = [],
	sections: HtmlTemplateSection[] = [],
): HtmlReportTemplateSnapshot => ({
	id: "template-1",
	name: "测试模板",
	revision: "r1",
	html,
	sections,
	fields,
});
const markdown = [
	"# 报告标题",
	"开头",
	"## 1. 概述",
	"正文 **粗体**",
	"### 1.1 小节",
	"## 2. 修复建议",
	"<script>alert(1)</script>",
	"![图](/work/a.png)",
	"[坏](javascript:alert(1))",
].join("\n");
const report = { title: "季度 <报告>", projectName: "项目 A & B", createdAt: "2026-11-06T00:00:00Z", markdown };

test("a template gets escaped title and project, numbered headings, a table of contents and the rendered body", () => {
	const result = renderHtmlReport({
		...report,
		template: template(
			"<html><body><h1>{{title}}</h1><p>{{project}}</p><nav>{{toc}}</nav><main>{{body}}</main></body></html>",
		),
		fields: {},
	});
	const { html } = result;
	expect(result.warnings).toEqual([]);
	// A template that is not a whole document becomes one.
	expect(html.startsWith("<!doctype html>\n<html>")).toBe(true);
	expect(html).toContain("<h1>季度 &lt;报告&gt;</h1>");
	expect(html).toContain("<p>项目 A &amp; B</p>");
	// The template shows `{{title}}`, so the body's opening top-level heading is not printed a second time.
	expect(html.match(/<h1/g)).toHaveLength(1);
	expect(html).not.toContain("报告标题");
	expect(html).toContain('<h2 id="h-1">1. 概述</h2>');
	expect(html).toContain('<h3 id="h-2">1.1 小节</h3>');
	expect(html).toContain("<strong>粗体</strong>");
	expect(html).toContain(
		'<nav><ul><li><a href="#h-1">1. 概述</a><ul><li><a href="#h-2">1.1 小节</a></li></ul></li><li><a href="#h-3">2. 修复建议</a></li></ul></nav>',
	);
	// Raw HTML in the report and unsafe links never reach the document; an image without its data shows as unavailable.
	expect(html).not.toContain("<script>");
	expect(html).not.toContain("javascript:");
	expect(html).toContain("图片不可用");
	expect(html).not.toContain("{{");
	// A report that starts with its chapters, not with a title, lists every chapter in the contents.
	const untitled = renderHtmlReport({
		...report,
		markdown: report.markdown.replace("# 报告标题\n", ""),
		template: template("{{toc}}{{body}}"),
		fields: {},
	});
	expect(untitled.html).toContain('<li><a href="#h-1">1. 概述</a><ul><li><a href="#h-2">1.1 小节</a></li></ul></li><li><a href="#h-3">2. 修复建议</a></li>');
	expect(untitled.html).toContain('<h2 id="h-1">1. 概述</h2>');
});

test("a chapter can be placed on its own: the opening text stands before it, and what the template leaves out follows", () => {
	const result = renderHtmlReport({
		...report,
		template: template("<html><body>{{toc}}<section>{{section:修复建议}}</section></body></html>"),
		fields: {},
	});
	const at = (marker: string) => result.html.indexOf(marker);
	// Without `{{title}}` the template shows no title of its own, so the body keeps its opening heading.
	expect(at('<h1 id="h-1">报告标题</h1>')).toBeGreaterThan(0);
	// The opening text, where the report has it; then the placed chapter; then the chapter the template did not place.
	expect(at('<h1 id="h-1">报告标题</h1>')).toBeLessThan(at('<h2 id="h-4">2. 修复建议</h2>'));
	expect(at('<h2 id="h-4">2. 修复建议</h2>')).toBeLessThan(at('<h2 id="h-2">1. 概述</h2>'));
	// The opening text is placed, and marked as what it is: only the chapter left out is said.
	expect(result.html).toContain('<section><div class="report-lead"><h1 id="h-1">报告标题</h1>');
	expect(result.warnings).toEqual(["模板没有放置这些章节，已接在最后一个章节后面：1. 概述"]);
});

test("a chapter the report lacks is said in the warnings, and the chapters a template declares are placed by name", () => {
	const absent = renderHtmlReport({
		...report,
		template: template("<div>{{section:不存在的章节}}<hr>{{section:概述}}</div>"),
		fields: {},
	});
	expect(absent.html).not.toContain("不存在的章节");
	// The chapter the template names and the report lacks is said, and so is the one it left out; the opening text is placed without a word.
	expect(absent.warnings).toEqual(["报告里没有章节「不存在的章节」。", "模板没有放置这些章节，已接在最后一个章节后面：2. 修复建议"]);
	// The opening text stands right before the first chapter the template placed.
	expect(absent.html).toContain('<hr><div class="report-lead"><h1 id="h-1">报告标题</h1>');
	// Headings are numbered as they are rendered: the opening title first, then the chapters.
	expect(absent.html).toContain('<h2 id="h-2">1. 概述</h2>');
	// A declared chapter is found without its number, so 「2. 修复建议」 places 修复建议.
	const chapters: HtmlTemplateSection[] = [{ name: "概述", description: "" }, { name: "修复建议", description: "" }];
	const placed = renderHtmlReport({
		...report,
		markdown: "# 报告标题\n开头\n## 概述\n正文\n## 2. 修复建议\n建议",
		template: template("<main>{{section:概述}}</main><aside>{{section:修复建议}}</aside>", [], chapters),
		fields: {},
	});
	expect(placed.warnings).toEqual([]);
	// The opening text stands before the first placed chapter, where the report has it.
	const order = (marker: string) => placed.html.indexOf(marker);
	expect(order('<main><div class="report-lead"><h1 id="h-1">报告标题</h1>')).toBeGreaterThan(0);
	expect(order('<h1 id="h-1">报告标题</h1>')).toBeLessThan(order('<h2 id="h-2">概述</h2>'));
	expect(order('<h2 id="h-2">概述</h2>')).toBeLessThan(order('<aside><h2 id="h-3">2. 修复建议</h2>'));
});

const statsField: HtmlTemplateField = { name: "stats", label: "漏洞等级分布", description: "", source: "agent", required: true, format: "markdown" };
const textField: HtmlTemplateField = { name: "client", label: "委托方", description: "", source: "agent", required: false, format: "text" };
const STATS = "| 等级 | 数量 |\n| --- | --- |\n| 高危 | 4 |\n| 中危 | 7 |\n| 低危 | 5 |";

test("a chart reads the table its field holds: one row per line with a name and a positive count", () => {
	// The header and the alignment row carry no count; so does a row with words or zero in its second cell.
	expect(chartRows(STATS)).toEqual([
		{ label: "高危", value: 4 },
		{ label: "中危", value: 7 },
		{ label: "低危", value: 5 },
	]);
	expect(
		chartRows(["说明文字", "| 信息泄露 | 1,204 |", "|配置缺陷|2|", "| 业务逻辑 | 未知 |", "| 其他 | 0 |", "|  | 3 |", ""].join("\n")),
	).toEqual([
		{ label: "信息泄露", value: 1204 },
		{ label: "配置缺陷", value: 2 },
	]);
	expect(chartRows("**不是表格**")).toEqual([]);
	expect(chartRows("")).toEqual([]);
});

test("a pie is a ring with one arc per row, the total in the middle and a legend with counts and shares", () => {
	const { html, warnings } = renderHtmlReport({
		...report,
		// A page that places no chapter: the sample report then has none to leave out.
		markdown: "# 报告\n开头",
		template: template("<html><head></head><body>{{pie:stats}}</body></html>", [statsField]),
		fields: { stats: STATS },
	});
	expect(warnings).toEqual([]);
	expect(html.match(/<circle cx="100" cy="100" r="72" fill="none" stroke-width="24" style="stroke:/g)).toHaveLength(3);
	// The ring is drawn clockwise from the top: each arc starts where the previous one ended.
	const circumference = 2 * Math.PI * 72;
	const arcs = [...html.matchAll(/stroke-dasharray="([\d.]+) [\d.]+" stroke-dashoffset="(-?[\d.]+)"/g)];
	expect(arcs.map((arc) => Number(arc[2]))).toEqual([0, -(4 / 16) * circumference, -(11 / 16) * circumference]);
	expect(html).toContain('<text x="100" y="104" text-anchor="middle" class="report-chart-total">16</text>');
	// A severity is drawn in its own color, through a variable the template may set.
	expect(html).toContain('style="--slice:var(--report-high, #e11d48)"');
	expect(html).toContain("<span>高危</span><b>4</b><em>25%</em>");
	expect(html).toContain("<span>中危</span><b>7</b><em>43.8%</em>");
	expect(html).toContain("<span>低危</span><b>5</b><em>31.3%</em>");
	// The one stylesheet a chart needs comes along once, as the last one in the head.
	expect(html.match(/<style id="report-content">/g)).toHaveLength(1);
	expect(html.indexOf('<style id="report-content">')).toBeLessThan(html.indexOf("</head>"));
	expect(html).toContain(":where(.report-chart-legend)");
	expect(html).not.toContain("{{");
	// What a chart describes itself as, for a reader that cannot see it.
	expect(html).toContain('role="img" aria-label="饼图：高危 4，中危 7，低危 5，总计 16"');
});

test("bars are sized against the largest row, and a row that is not a severity takes the palette", () => {
	const { html } = renderHtmlReport({
		...report,
		// A page that places no chapter: the sample report then has none to leave out.
		markdown: "# 报告\n开头",
		template: template("<div>{{bars:stats}}</div>", [statsField]),
		fields: { stats: "| 类型 | 数量 |\n| --- | --- |\n| 信息泄露 | 5 |\n| 认证与会话 | 3 |\n| 注入类 | 1 |" },
	});
	expect([...html.matchAll(/class="report-chart-fill" style="width:(\d+)%"/g)].map((bar) => bar[1])).toEqual(["100", "60", "20"]);
	expect(html).toContain('style="--slice:var(--report-chart-1, #4f46e5)"');
	expect(html).toContain('style="--slice:var(--report-chart-2, #06b6d4)"');
	// A document with no head of its own gets the stylesheet in front.
	expect(html.startsWith('<style id="report-content">')).toBe(true);
});

test("a chart with nothing to draw says so, and one that is not a table is shown as written", () => {
	const template_ = (html: string) => template(html, [statsField, textField]);
	const empty = renderHtmlReport({ ...report, markdown: "# 报告\n开头", template: template_("{{pie:stats}}"), fields: {} });
	expect(empty.html).toContain('<div class="report-chart-empty">暂无数据</div>');
	expect(empty.html).not.toContain('<style id="report-content">');
	const unfilled = renderHtmlReport({ ...report, markdown: "# 报告\n开头", template: template_("{{pie:stats}}"), fields: {}, markUnfilled: true });
	expect(unfilled.html).toContain('<div class="report-chart-empty"><span class="report-field-unfilled">【待填写：漏洞等级分布】</span></div>');
	const notTable = renderHtmlReport({ ...report, markdown: "# 报告\n开头", template: template_("{{bars:stats}}"), fields: { stats: "没有统计数据" } });
	expect(notTable.html).toContain("<p>没有统计数据</p>");
	expect(notTable.warnings).toEqual(["字段「漏洞等级分布」不是两列表格，画不成图表，已按原文显示。"]);
});

test("fields are escaped text or rendered Markdown; an unfilled one is a dash, or a marked gap in the preview", () => {
	const fields: HtmlTemplateField[] = [
		{ name: "client", label: "委托方", description: "", source: "agent", required: false, format: "text" },
		{ name: "summary", label: "摘要", description: "", source: "agent", required: false, format: "markdown" },
		{ name: "reportNo", label: "报告编号", description: "", source: "operator", required: false, format: "text" },
	];
	const html = "<p>{{field:client}}</p><p>{{field:summary}}</p><p>{{field:reportNo}}</p>{{body}}";
	const filled = renderHtmlReport({
		...report,
		template: template(html, fields),
		fields: { client: "<b>甲</b>", summary: "**要点**", reportNo: "" },
	});
	expect(filled.html).toContain("<p>&lt;b&gt;甲&lt;/b&gt;</p>");
	expect(filled.html).toMatch(/<p>\s*<strong>要点<\/strong>\s*<\/p>/);
	expect(filled.html).toContain("<p>—</p>");
	expect(filled.html).not.toContain("{{");
	expect(filled.warnings).toEqual([]);
	const marked = renderHtmlReport({
		...report,
		template: template(html, fields),
		fields: { client: "甲" },
		markUnfilled: true,
	});
	expect(marked.html).toContain("【待填写：报告编号】");
	// Only the operator's own fields are the operator's to fill in.
	expect(marked.warnings).toEqual(["报告信息尚未填写：报告编号"]);
});

test("a field row still being filled in is judged on its own row, and does not take the preview away", () => {
	const client: HtmlTemplateField = {
		name: "client",
		label: "委托方",
		description: "",
		source: "agent",
		required: true,
		format: "text",
	};
	const blank: HtmlTemplateField = { name: "", label: "", description: "", source: "operator", required: false, format: "text" };
	const unlabeled: HtmlTemplateField = { ...blank, name: "reportNo" };
	const draft = (fields: HtmlTemplateField[], sections: HtmlTemplateSection[] = [], html = "<p>{{field:client}}</p><p>{{field:reportNo}}</p>{{body}}"): HtmlTemplateDraft => ({
		kind: "html",
		name: "示例",
		html,
		sections,
		fields,
	});
	// Saving waits for every row to be complete. Previewing does not: a row that
	// is not ready is left out, or placed under its name once it has one.
	expect(htmlTemplateError(draft([client, blank]))).toContain("字段名只能用");
	expect(htmlTemplateError(draft([client, unlabeled]))).toContain("显示名");
	expect(htmlPreviewError(draft([client, blank]))).toBeNull();
	expect(htmlPreviewError(draft([client, unlabeled]))).toBeNull();
	expect(previewFields([client, blank, unlabeled, { ...unlabeled, label: "报告编号" }])).toEqual([
		client,
		{ ...unlabeled, label: "reportNo" },
	]);
	// What a row lacks is said on the row, in the order it is noticed: the field, then a name an earlier row has.
	expect(fieldRowError(blank, 0, [blank])).toBe("字段名只能用字母、数字、横线和下划线，1–40 个字符。");
	expect(fieldRowError(unlabeled, 0, [unlabeled])).toBe("字段 reportNo 的显示名须为 1–60 个字符。");
	expect(fieldRowError({ ...client, label: "委托人" }, 1, [client, { ...client, label: "委托人" }])).toBe(
		"字段名重复：client。",
	);
	expect(fieldRowError({ ...client, name: "vendor", label: "供应商" }, 1, [client, client])).toBeNull();
	// The HTML itself is still checked before anything is previewed.
	expect(htmlPreviewError({ ...draft([client]), html: "<p>{{title}}</p>" })).toContain("至少要用");
});

test("a chapter row is judged on its own row, and a chapter not placed yet does not take the preview away", () => {
	const overview: HtmlTemplateSection = { name: "概述", description: "目标与范围" };
	const advice: HtmlTemplateSection = { name: "修复建议", description: "" };
	const blank: HtmlTemplateSection = { name: "", description: "" };
	const numbered: HtmlTemplateSection = { ...advice, name: "带 # 的标题" };
	const page = (sections: HtmlTemplateSection[], html: string): HtmlTemplateDraft => ({
		kind: "html", name: "示例", html, sections, fields: [],
	});
	// Saving waits for every chapter to be placed, and refuses a page that takes the
	// whole report and places chapters too.
	expect(htmlTemplateError(page([overview, advice], "<main>{{section:概述}}<hr>{{section:修复建议}}</main>"))).toBeNull();
	expect(htmlTemplateError(page([overview, advice], "<main>{{section:概述}}</main>"))).toContain("章节「修复建议」没有放进模板");
	expect(htmlTemplateError(page([overview], "<main>{{body}}{{section:概述}}</main>"))).toContain("不能同时用");
	expect(htmlTemplateError(page([numbered], "<main>{{section:带 # 的标题}}</main>"))).toContain("章节名须为");
	// Previewing does not: a chapter not placed yet is left out, and the row says so.
	expect(htmlPreviewError(page([overview, advice], "<main>{{section:概述}}</main>"))).toBeNull();
	expect(htmlPreviewError(page([overview, blank], "<main>{{section:概述}}</main>"))).toBeNull();
	expect(previewSections([overview, advice, blank, numbered, { ...advice, name: " 概述 " }])).toEqual([overview, advice]);
	// What a row lacks is said on the row: the chapter, then a name an earlier row has.
	expect(sectionRowError(blank, 0, [blank])).toBe("章节名须为 1–60 个字符的单行文字，不含 #、花括号和竖线。");
	expect(sectionRowError(numbered, 0, [numbered])).toBe("章节名须为 1–60 个字符的单行文字，不含 #、花括号和竖线。");
	expect(sectionRowError({ ...advice, description: "长".repeat(501) }, 0, [])).toBe("章节 修复建议 的填写说明不能超过 500 个字符。");
	expect(sectionRowError({ ...advice, name: "概述" }, 1, [overview, advice])).toBe("章节名重复：概述。");
	expect(sectionRowError(advice, 1, [overview, { ...advice, name: " 建议 " }])).toBeNull();
});

test("a chapter's text splits at its third-level headings, and nowhere inside a code block", () => {
	const body = ["概览表格", "", "### 甲", "描述甲", "#### 细节", "### 乙", "", "```md", "### 不是标题", "```", "```", "#### 也不是", "````", "收尾"].join("\n");
	expect(splitSubsections(body)).toEqual([
		"概览表格\n",
		"### 甲\n描述甲\n#### 细节",
		// A fence that opens with four backticks closes with four, so the three inside it are content.
		"### 乙\n\n```md\n### 不是标题\n```\n```\n#### 也不是\n````\n收尾",
	]);
	// Indented headings count, as Markdown reads them; a fourth-level heading opens nothing.
	expect(splitSubsections("   ###  缩进的标题\n正文")).toEqual(["   ###  缩进的标题\n正文"]);
	expect(splitSubsections("~~~~\n### 在波浪线里\n~~~~")).toEqual(["~~~~\n### 在波浪线里\n~~~~"]);
	expect(splitSubsections("")).toEqual([]);
});

test("a chapter placed with {{details}} folds each third-level subsection into an item the reader opens", () => {
	const sections: HtmlTemplateSection[] = [{ name: "漏洞", description: "" }];
	const markdown = [
		"# 报告",
		"开头",
		"## 漏洞",
		"概览表格",
		"",
		"### 甲 漏洞",
		"描述甲",
		"",
		"#### 细节",
		"更多",
		"",
		"### 乙 漏洞",
		"```md",
		"### 不是标题",
		"```",
		"描述乙",
	].join("\n");
	const { html, warnings } = renderHtmlReport({
		...report,
		markdown,
		template: template("<main>{{details:漏洞}}</main>", [], sections),
		fields: {},
	});
	expect(warnings).toEqual([]);
	// The chapter heading and what precedes its first subsection stay as they are.
	expect(html).toContain('<div class="report-lead"><h1 id="h-1">报告</h1>');
	expect(html).toMatch(/<h2 id="h-2">漏洞<\/h2>\s*<p>概览表格<\/p>/);
	// One item per subsection. The summary shows its heading's words; the heading itself, carrying the id, stays
	// hidden inside the content, so that a contents link makes the browser open the item rather than land on its title.
	expect(html).toMatch(
		/<details class="report-item"><summary class="report-item-summary"><h3>甲 漏洞<\/h3><\/summary><div class="report-item-body"><h3 class="report-item-heading" id="h-3">甲 漏洞<\/h3>\s*<p>描述甲<\/p>\s*<h4 id="h-4">细节<\/h4>\s*<p>更多<\/p>\s*<\/div><\/details>/,
	);
	// A heading inside a code block stays inside the item it was written in.
	expect(html).toMatch(
		/<details class="report-item"><summary class="report-item-summary"><h3>乙 漏洞<\/h3><\/summary><div class="report-item-body"><h3 class="report-item-heading" id="h-5">乙 漏洞<\/h3>\s*<pre><code class="language-md">### 不是标题\n<\/code><\/pre>\s*<p>描述乙<\/p>\s*<\/div><\/details>/,
	);
	expect(html.match(/<details class="report-item">/g)).toHaveLength(2);
	// Closed until the reader opens one: nothing is open to begin with, and no script is involved.
	expect(html).not.toContain(" open");
	expect(html).not.toContain("<script");
	// The stylesheet that hides those headings comes along with the fold.
	expect(html).toContain(':where(.report-item-heading){display:none}');

	// The contents still lead to a folded heading, by the id it was given.
	const withContents = renderHtmlReport({
		...report,
		markdown,
		template: template("<nav>{{toc}}</nav><main>{{details:漏洞}}</main>", [], sections),
		fields: {},
	});
	expect(withContents.html).toContain('<a href="#h-3">甲 漏洞</a>');
	expect(withContents.html).toContain('<a href="#h-4">细节</a>');
});

test("a folded chapter without subsections reads like a plain one, and a missing one is said the same way", () => {
	const sections: HtmlTemplateSection[] = [{ name: "概述", description: "" }, { name: "结论", description: "" }];
	const markdown = "# 报告\n开头\n## 概述\n正文\n## 结论\n建议";
	const input = { ...report, markdown, fields: {} };
	const plain = renderHtmlReport({ ...input, template: template("<main>{{section:概述}}</main>", [], sections) });
	const folded = renderHtmlReport({ ...input, template: template("<main>{{details:概述}}</main>", [], sections) });
	expect(folded.html).toBe(plain.html);
	expect(folded.warnings).toEqual(plain.warnings);
	// Only the chapter placed with {{details}} is folded; the one placed with {{section}} is not.
	const mixed = renderHtmlReport({ ...input, template: template("<main>{{details:概述}}{{section:结论}}</main>", [], sections) });
	expect(mixed.html).not.toContain("report-item");
	const absent = renderHtmlReport({ ...input, template: template("<main>{{details:缺失}}</main>", [], sections) });
	expect(absent.warnings).toEqual(["报告里没有章节「缺失」。", "模板没有放置这些章节，已接在最后一个章节后面：概述、结论"]);
});

test("the editor treats a chapter placed with {{details}} as placed, folded in its sample", () => {
	const page = (sections: HtmlTemplateSection[], html: string): HtmlTemplateDraft => ({
		kind: "html",
		name: "示例",
		html,
		sections,
		fields: [],
	});
	const overview: HtmlTemplateSection = { name: "概述", description: "" };
	const advice: HtmlTemplateSection = { name: "结论", description: "" };
	// Placing every declared chapter folded is a whole template.
	expect(htmlTemplateError(page([overview, advice], "<main>{{details:概述}}{{details:结论}}</main>"))).toBeNull();
	// Folding one chapter does not place another, and a fold of an undeclared chapter is refused like any other.
	expect(htmlTemplateError(page([overview, advice], "<main>{{details:概述}}</main>"))).toContain("章节「结论」没有放进模板");
	expect(htmlTemplateError(page([overview], "<main>{{details:Nobody}}</main>"))).toContain("{{details:Nobody}} 对应的章节不在章节表里");
	// The preview renders what it can, and a fold of an undeclared chapter waits like any other.
	expect(htmlPreviewError(page([overview], "<main>{{details:Nobody}}{{details:概述}}</main>"))).toBeNull();
});

test("an archived image is embedded in the page as its own data, so the downloaded file shows it without the console", () => {
	// react-markdown hands the image component the address after `urlTransform`, which is already the archived data.
	const { html } = renderHtmlReport({
		...report,
		markdown: "![截图](/work/proof.png)\n\n![没归档](/work/missing.png)",
		template: template("{{body}}"),
		fields: {},
		images: new Map([["/work/proof.png", "data:image/png;base64,iVBORw0KGgo="]]),
	});
	expect(html).toContain('<img src="data:image/png;base64,iVBORw0KGgo=" alt="截图"/>');
	// An image the report never archived has nothing to show, and says so instead of pointing outside the file.
	expect(html).toContain('<span class="report-image-missing">图片不可用 · 没归档</span>');
	expect(html).not.toContain("/work/proof.png");
});

test("a third-level heading with nothing under it is a plain heading in a folded chapter, not an item that opens onto nothing", () => {
	const { html, warnings } = renderHtmlReport({
		...report,
		markdown: "# 报告\n开头\n## 漏洞\n概览表格\n\n### 明细\n\n### 甲 漏洞\n正文\n\n### 乙\n",
		template: template("<main>{{details:漏洞}}</main>", [], [{ name: "漏洞", description: "" }]),
		fields: {},
	});
	expect(warnings).toEqual([]);
	// Headings keep their ids in reading order, folded or not.
	expect(html).toContain('<h3 id="h-3">明细</h3>\n<details class="report-item">');
	expect(html).toMatch(/<\/details>\n<h3 id="h-5">乙<\/h3><\/main>/);
	expect(html.match(/<details class="report-item">/g)).toHaveLength(1);
});
