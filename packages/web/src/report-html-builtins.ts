/**
 * Built-in HTML report templates: how a report looks once its Markdown, field
 * values and title are filled in. Like built-in Markdown templates they are
 * stored with the operator's own and brought to the shipped text at each start.
 *
 * A template is plain HTML and CSS with the placeholders of
 * `report-html-template.ts`. It carries no logic and no scripts.
 *
 * This module is for the server only: it hashes the templates, which the browser
 * cannot do. What the browser's editor needs is in `report-html-template.ts`.
 */

import { createHash } from "node:crypto";
import { BUILTIN_HTML_REDTEAM_TEMPLATE } from "./report-html-redteam.ts";
import type { HtmlReportTemplate } from "./report-types.ts";

/** The plain built-in: one body between a title and a table of contents. */
export const BUILTIN_HTML_DOC_TEMPLATE_ID = "builtin-html-doc";

/** Shared by the built-ins: the console renders the report body from Markdown. */
const CONTENT_CSS = `
.content h1 { margin: 32px 0 12px; padding-bottom: 6px; border-bottom: 1px solid #dfe5ec; font-size: 22px; line-height: 1.35; }
.content h1:first-child { margin-top: 0; }
.content h2 { margin: 28px 0 10px; font-size: 19px; line-height: 1.4; }
.content h3 { margin: 22px 0 8px; font-size: 16px; line-height: 1.4; }
.content h4 { margin: 18px 0 6px; font-size: 15px; }
.content p { margin: 0 0 12px; }
.content ul, .content ol { margin: 0 0 12px; padding-left: 24px; }
.content table { width: 100%; margin: 12px 0 20px; border-collapse: collapse; font-size: 14px; line-height: 1.6; }
.content th, .content td { padding: 8px 10px; border: 1px solid #cfd8e3; text-align: left; vertical-align: top; }
.content th { background: #eef2f7; font-weight: 600; }
.content img { display: block; max-width: 100%; height: auto; margin: 10px 0; border: 1px solid #dfe5ec; }
.content pre { margin: 12px 0 20px; padding: 12px 16px; overflow-x: auto; background: #f6f8fa; border: 1px solid #dfe5ec; border-radius: 4px; font: 13px/1.6 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; white-space: pre-wrap; }
.content code { padding: 1px 5px; background: #eef2f7; border-radius: 3px; font: 13px/1.6 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.content pre code { padding: 0; background: none; }
.content blockquote { margin: 12px 0; padding: 4px 16px; border-left: 3px solid #b9c5d3; color: #556070; }
.toc ul { margin: 0; padding-left: 20px; }
.toc ul ul { margin: 2px 0; font-size: 14px; }
.toc a { color: #1d5bbf; text-decoration: none; }
`;

/** The console fills the table of contents in as nested lists of links. */
const TOC_CSS = `.toc > ul:empty { display: none; }`;

export const BUILTIN_HTML_REPORT_TEMPLATES: readonly HtmlReportTemplate[] = [
	{
		id: BUILTIN_HTML_DOC_TEMPLATE_ID,
		name: "简洁文档",
		revision: "",
		createdAt: "",
		updatedAt: "",
		builtin: true,
		kind: "html",
		sections: [],
		fields: [],
		html: `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{{title}}</title>
<style>
:root { color-scheme: light; }
html { background: #f3f5f8; }
body { margin: 0; padding: 32px 16px 64px; color: #1f2733; font: 15px/1.75 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif; }
.report { max-width: 860px; margin: 0 auto; padding: 44px 56px; background: #fff; border: 1px solid #dfe5ec; border-radius: 6px; }
.report-head { padding-bottom: 20px; margin-bottom: 24px; border-bottom: 2px solid #1f2733; }
.report-head h1 { margin: 0 0 8px; font-size: 26px; line-height: 1.3; }
.meta { margin: 0; color: #6b7787; font-size: 13px; }
.toc { margin-bottom: 32px; padding: 16px 24px; background: #f7f9fb; border: 1px solid #dfe5ec; border-radius: 4px; }
.toc h2 { margin: 0 0 8px; font-size: 15px; }
${CONTENT_CSS}${TOC_CSS}
</style>
</head>
<body>
<article class="report">
<header class="report-head">
<h1>{{title}}</h1>
<p class="meta">项目：{{project}} · 提交时间：{{createdAt}}</p>
</header>
<nav class="toc">
<h2>目录</h2>
{{toc}}
</nav>
<main class="content">
{{body}}
</main>
</article>
</body>
</html>
`,
	},
	{
		id: "builtin-html-formal",
		name: "正式交付",
		revision: "",
		createdAt: "",
		updatedAt: "",
		builtin: true,
		kind: "html",
		sections: [],
		fields: [
			{
				name: "reportNo",
				label: "报告编号",
				description: "这份报告的编号；没有约定时留空。",
				source: "operator",
				required: false,
				format: "text",
			},
			{
				name: "classification",
				label: "保密等级",
				description: "例如：公开、内部、秘密。",
				source: "operator",
				required: false,
				format: "text",
			},
			{
				name: "client",
				label: "委托方",
				description: "委托本次工作的单位名称。",
				source: "agent",
				required: false,
				format: "text",
			},
			{
				name: "version",
				label: "报告版本",
				description: "例如：V1.0。",
				source: "agent",
				required: false,
				format: "text",
			},
		],
		html: `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{{title}}</title>
<style>
:root { color-scheme: light; }
html { background: #e9edf2; }
body { margin: 0; padding: 32px 16px 64px; color: #1f2733; font: 15px/1.75 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif; }
.report { max-width: 860px; margin: 0 auto; padding: 0 64px 56px; background: #fff; border: 1px solid #d3dae3; }
.cover { display: flex; flex-direction: column; justify-content: center; min-height: 80vh; text-align: center; page-break-after: always; break-after: page; }
.cover-mark { align-self: flex-end; padding: 2px 10px; border: 1px solid #1f2733; font-size: 13px; letter-spacing: 2px; }
.cover-mark:empty { display: none; }
.cover-title { margin: 24px 0 12px; font-size: 32px; line-height: 1.3; }
.cover-subject { margin: 0 0 48px; color: #556070; font-size: 17px; }
.cover-fields { width: 420px; max-width: 100%; margin: 0 auto; border-collapse: collapse; font-size: 15px; }
.cover-fields th, .cover-fields td { padding: 9px 12px; border-bottom: 1px solid #dfe5ec; text-align: left; }
.cover-fields th { width: 120px; color: #6b7787; font-weight: 500; }
.toc-page { padding: 32px 0; page-break-after: always; break-after: page; }
.toc-title { margin: 0 0 16px; font-size: 20px; }
.toc ul { margin: 0; padding-left: 20px; }
.toc ul ul { margin: 2px 0; font-size: 14px; }
.toc a { color: #1f2733; text-decoration: none; }
.content { padding-top: 8px; }
${CONTENT_CSS}${TOC_CSS}
</style>
</head>
<body>
<article class="report">
<section class="cover">
<div class="cover-mark">{{field:classification}}</div>
<h1 class="cover-title">{{title}}</h1>
<p class="cover-subject">{{project}}</p>
<table class="cover-fields">
<tr><th>报告编号</th><td>{{field:reportNo}}</td></tr>
<tr><th>委托方</th><td>{{field:client}}</td></tr>
<tr><th>报告版本</th><td>{{field:version}}</td></tr>
<tr><th>所属项目</th><td>{{project}}</td></tr>
<tr><th>提交时间</th><td>{{createdAt}}</td></tr>
</table>
</section>
<section class="toc-page">
<h2 class="toc-title">目录</h2>
<div class="toc">
{{toc}}
</div>
</section>
<main class="content">
{{body}}
</main>
</article>
</body>
</html>
`,
	},
	{
		id: "builtin-html-sections",
		name: "分章文档",
		revision: "",
		createdAt: "",
		updatedAt: "",
		builtin: true,
		kind: "html",
		sections: [
			{
				name: "概述",
				description: "这次工作的目标、范围和总体结论，一到三段。",
			},
			{
				name: "过程与发现",
				description: "做了什么、发现了什么。有问题就逐条写清证据位置和影响；没有就写明没有发现。",
			},
			{
				name: "结论与建议",
				description: "结论，以及建议操作员接下来做什么。",
			},
		],
		fields: [],
		html: `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{{title}}</title>
<style>
:root { color-scheme: light; }
html { background: #f3f5f8; }
body { margin: 0; padding: 32px 16px 64px; color: #1f2733; font: 15px/1.75 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif; }
.report { max-width: 860px; margin: 0 auto; padding: 44px 56px; background: #fff; border: 1px solid #dfe5ec; border-radius: 6px; }
.report-head { padding-bottom: 20px; margin-bottom: 24px; border-bottom: 2px solid #1f2733; }
.report-head h1 { margin: 0 0 8px; font-size: 26px; line-height: 1.3; }
.meta { margin: 0; color: #6b7787; font-size: 13px; }
.toc { margin-bottom: 24px; padding: 16px 24px; background: #f7f9fb; border: 1px solid #dfe5ec; border-radius: 4px; }
.toc h2 { margin: 0 0 8px; font-size: 15px; }
${CONTENT_CSS}${TOC_CSS}
.chapter { padding: 24px 0 8px; border-top: 1px solid #eef2f7; }
.chapter:first-of-type { border-top: 0; }
</style>
</head>
<body>
<article class="report">
<header class="report-head">
<h1>{{title}}</h1>
<p class="meta">{{project}} · {{createdAt}}</p>
</header>
<nav class="toc">
<h2>目录</h2>
{{toc}}
</nav>
<section class="chapter">
{{section:概述}}
</section>
<section class="chapter">
{{section:过程与发现}}
</section>
<section class="chapter">
{{section:结论与建议}}
</section>
</article>
</body>
</html>
`,
	},
	BUILTIN_HTML_REDTEAM_TEMPLATE,
];

/** A built-in's revision is the digest of its text, chapters and fields, so the same template always reports the same revision. */
export function builtinHtmlTemplateRevision(template: HtmlReportTemplate): string {
	return createHash("sha256")
		.update(JSON.stringify([template.name, template.html, template.sections, template.fields]))
		.digest("hex");
}
