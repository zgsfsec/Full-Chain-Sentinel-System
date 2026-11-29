/**
 * The built-in red team report: a client-facing page in four required chapters
 * (范围、资产、漏洞、统计信息), with two charts drawn from tables the agent
 * reports. It is kept apart from the other built-ins because it is the one with
 * its own page design rather than a document layout.
 *
 * Like every template it is plain HTML and CSS with placeholders, and no logic:
 * the chapter numbers come from CSS counters, the charts from the console.
 */
import type { HtmlReportTemplate } from "./report-types.ts";

export const BUILTIN_HTML_REDTEAM_TEMPLATE_ID = "builtin-html-redteam";

export const BUILTIN_HTML_REDTEAM_TEMPLATE: HtmlReportTemplate = {
	id: BUILTIN_HTML_REDTEAM_TEMPLATE_ID,
	name: "渗透红队",
	revision: "",
	createdAt: "",
	updatedAt: "",
	builtin: true,
	kind: "html",
	sections: [
		{
			name: "统计信息",
			description:
				"报告的第一章，给决策者先看整体：用两三句话写总体结论，再用一个引用块写处置建议（先修什么、多久内修完、何时复测）。数字由字段上报并画成图表，这里不要重复统计表格。",
		},
		{ name: "范围", description: "本次测试的目标、排除项、测试方式和依据。目标用表格列出。" },
		{
			name: "资产",
			description: "梳理出的资产清单：地址、类型、组件与端口、暴露面和风险，用表格列出，并用一两句话总结暴露面。",
		},
		{
			name: "漏洞",
			description:
				"先在章标题下直接用表格列出漏洞概览（编号、名称、等级、受影响资产、CVSS），不要给表格另起三级标题，也不要写「严重与高危漏洞明细」这类分组标题；然后为每个高危漏洞写一个三级标题的小节，标题以编号开头，如「RT-001 订单接口 SQL 注入」。小节开头用加粗标出「受影响资产」「漏洞描述」「风险影响」三行；然后是四级标题「复现过程」，必须有：编号步骤、关键请求和响应的原始报文（代码块）、实际看到的结果，以及证据截图（项目内路径的图片），口令和个人信息打码；最后是四级标题「修复建议」，写编号步骤。每个小节在页面上是一项，默认收起，点标题展开。",
		},
	],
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
			description: "公开、内部、机密或绝密。",
			source: "operator",
			required: false,
			format: "text",
		},
		{
			name: "client",
			label: "委托方",
			description: "委托本次测试的单位名称。",
			source: "agent",
			required: true,
			format: "text",
		},
		{
			name: "period",
			label: "测试周期",
			description: "测试的起止日期，如 2026-11-10 至 2026-11-21。",
			source: "agent",
			required: true,
			format: "text",
		},
		{
			name: "severityStats",
			label: "漏洞等级分布",
			description:
				"一张两列 Markdown 表格，不要加别的文字：第一列等级（高危、中危、低危），第二列数量。控制台把它画成饼图。",
			source: "agent",
			required: true,
			format: "markdown",
		},
		{
			name: "typeStats",
			label: "漏洞类型分布",
			description:
				"一张两列 Markdown 表格，不要加别的文字：第一列漏洞类型，第二列数量，按数量从多到少排。控制台把它画成条形图；没有数据时留空。",
			source: "agent",
			required: false,
			format: "markdown",
		},
	],
	html: `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{{title}}</title>
<style>
:root { --bg: #0d0e11; --panel: #14161b; --line: #272a33; --text: #e9eaee; --muted: #8b909d; --a1: #ff4d4f; --a2: #ff8f3f; --code-bg: #17191f; --code: #ffb37a; --quote-bg: #141519; --th-bg: #17191f; --th: #a3a8b5; --zebra: #111317; --radius: 4px; --mono: ui-monospace, SFMono-Regular, "JetBrains Mono", Menlo, Consolas, monospace; --report-ink: #e9eaee; --report-muted: #8b909d; --report-line: #272a33; --report-track: #262a33; --report-high: #ff4d4f; --report-mid: #ff8f3f; --report-low: #9aa0ad; }
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; scroll-behavior: smooth; }
body { margin: 0; background: repeating-linear-gradient(0deg, transparent 0 3px, rgba(255, 255, 255, .012) 3px 4px), var(--bg); color: var(--text); font: 15px/1.85 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif; -webkit-font-smoothing: antialiased; }
.page { max-width: 1120px; margin: 0 auto; padding: 0 32px 72px; }
a { color: var(--a1); text-decoration: none; }
a:hover { text-decoration: underline; }
h1, h2, h3, h4, h5 { color: var(--text); line-height: 1.35; }
p { margin: 0 0 14px; }
ul, ol { margin: 0 0 16px; padding-left: 22px; }
li + li { margin-top: 4px; }
li::marker { color: var(--a2); }
strong { color: #fff; font-weight: 650; }
code { padding: 2px 6px; border-radius: 3px; background: var(--code-bg); color: var(--code); font: 13px/1.6 var(--mono); }
pre { margin: 16px 0; padding: 16px 18px; overflow-x: auto; border: 1px solid var(--line); border-radius: var(--radius); background: var(--code-bg); }
pre code { padding: 0; background: none; color: var(--code); }
blockquote { margin: 18px 0; padding: 14px 18px; border: 1px dashed #3a3f4b; border-left: 3px solid var(--a2); border-radius: var(--radius); background: var(--quote-bg); }
blockquote p:last-child { margin-bottom: 0; }
blockquote::before { content: "NOTE"; display: block; margin-bottom: 4px; color: var(--a2); font: 700 10.5px/1.6 var(--mono); letter-spacing: .32em; }
hr { margin: 28px 0; border: 0; border-top: 1px solid var(--line); }
img { max-width: 100%; height: auto; border: 1px solid var(--line); border-radius: var(--radius); }
.report-image-missing { display: inline-block; padding: 2px 10px; border: 1px dashed var(--line); border-radius: 3px; color: var(--muted); font-size: 12px; }
.report-field-unfilled { padding: 0 4px; border: 1px dashed currentColor; border-radius: 3px; opacity: .85; }
table { width: 100%; margin: 14px 0 22px; border-collapse: separate; border-spacing: 0; font-size: 13.5px; line-height: 1.65; border: 1px solid var(--line); border-radius: var(--radius); overflow: hidden; }
th, td { padding: 10px 14px; text-align: left; vertical-align: top; border-bottom: 1px solid var(--line); word-break: break-word; }
th { background: var(--th-bg); color: var(--th); font: 600 12px/1.6 var(--mono); letter-spacing: .12em; text-transform: uppercase; white-space: nowrap; }
td:first-child { font-family: var(--mono); font-size: 12.5px; }
tbody tr:nth-child(even) td { background: var(--zebra); }
tbody tr:last-child td { border-bottom: 0; }
/* The cover: a band across the page, a stamp, and a target at the top right that fades before the facts. */
.cover { position: relative; margin: 0 0 30px; border-bottom: 1px solid var(--line); background: #0f1013; }
.cover .page { position: relative; padding-top: 56px; padding-bottom: 0; }
.cover::before { content: ""; position: absolute; top: 0; right: 0; left: 0; height: 2px; background: linear-gradient(90deg, var(--a1), var(--a2)); }
.cover::after { content: ""; position: absolute; inset: 0; background: radial-gradient(circle at calc(100% - 190px) 104px, transparent 0 44px, rgba(255, 77, 79, .5) 44px 46px, transparent 46px 88px, rgba(255, 77, 79, .3) 88px 90px, transparent 90px 132px, rgba(255, 77, 79, .18) 132px 134px, transparent 134px 176px, rgba(255, 77, 79, .09) 176px 178px, transparent 178px); -webkit-mask-image: linear-gradient(180deg, #000 38%, transparent 88%); mask-image: linear-gradient(180deg, #000 38%, transparent 88%); pointer-events: none; }
.kicker { margin: 0 0 18px; color: var(--a1); font: 700 12px/1.6 var(--mono); letter-spacing: .2em; }
.cover h1 { max-width: 600px; margin: 0 0 12px; font-size: 46px; font-weight: 900; line-height: 1.18; letter-spacing: .02em; }
.cover-sub { margin: 0 0 30px; color: var(--muted); font: 500 13.5px/1.7 var(--mono); }
.meta { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); margin: 0; padding: 22px 0 34px; border-top: 1px solid var(--line); }
.meta div { padding: 0 22px; border-left: 1px solid var(--line); }
.meta div:first-child { padding-left: 0; border-left: 0; }
.meta dt { color: var(--muted); font: 600 11px/1.6 var(--mono); letter-spacing: .16em; }
.meta dd { margin: 2px 0 0; font-size: 15px; font-weight: 700; }
.stamp { position: absolute; right: 330px; top: 62px; transform: rotate(-7deg); padding: 8px 16px 7px; border: 2px dashed var(--a1); border-radius: 6px; color: var(--a1); font: 800 18px/1.2 var(--mono); letter-spacing: .24em; text-align: center; }
.stamp small { display: block; color: var(--muted); font: 600 10px/1.6 var(--mono); letter-spacing: .32em; }
/* The contents: a chapter with its sub-sections on one line. */
.toc { counter-reset: toc; margin-bottom: 6px; padding: 20px 24px; border: 1px solid var(--line); background: var(--panel); }
.toc-title { margin: 0 0 10px; color: var(--muted); font-family: var(--mono); font-size: 12px; font-weight: 600; letter-spacing: .3em; }
.toc ul { list-style: none; margin: 0; padding: 0; }
.toc > ul { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 32px; }
.toc > ul > li { display: flex; align-items: baseline; gap: 12px; counter-increment: toc; font-size: 15px; }
.toc > ul > li > a { color: var(--text); font-weight: 700; white-space: nowrap; }
.toc > ul > li > a::before { content: counter(toc, decimal-leading-zero) "  "; color: var(--a2); font-weight: 800; }
.toc ul ul { display: flex; flex: 1; flex-wrap: wrap; gap: 0 10px; min-width: 0; }
.toc ul ul li { font-size: 12.5px; line-height: 2; }
.toc ul ul li:not(:last-child)::after { content: "·"; margin-left: 10px; color: var(--line); }
.toc ul ul a { color: var(--muted); }
/* The parts inside a folded item are not listed in the contents. */
.toc ul ul ul { display: none; }
/* A chapter with many subsections, a long list of vulnerabilities say, takes the whole row: its list flows in
   columns inside a box that scrolls, so the contents stay short however long the report is. */
.toc > ul > li:has(ul > li:nth-child(7)) { grid-column: 1 / -1; flex-direction: column; align-items: flex-start; gap: 4px; }
.toc > ul > li:has(ul > li:nth-child(7)) > ul { display: block; width: 100%; max-height: 16.5em; overflow-y: auto; columns: 3; column-gap: 32px; padding: 2px 12px 0 0; scrollbar-width: thin; scrollbar-color: var(--line) transparent; }
/* A scrollbar in view says that the list goes on; the system's own appears only while scrolling on some. */
.toc > ul > li:has(ul > li:nth-child(7)) > ul::-webkit-scrollbar { width: 6px; }
.toc > ul > li:has(ul > li:nth-child(7)) > ul::-webkit-scrollbar-thumb { background: var(--line); border-radius: 3px; }
.toc > ul > li:has(ul > li:nth-child(7)) > ul::-webkit-scrollbar-track { background: transparent; }
/* A long name takes two lines at most, so one entry cannot push the rest out of the box. */
.toc > ul > li:has(ul > li:nth-child(7)) > ul > li { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 2; break-inside: avoid; font-size: 12.5px; line-height: 1.7; }
.toc > ul > li:has(ul > li:nth-child(7)) > ul > li::after { content: none; }
.toc > ul > li:has(ul > li:nth-child(7)) > ul a:hover { color: var(--text); }
/* Chapters: each one is a second-level heading of the report, numbered here. */
main { counter-reset: chap; }
.chapter { counter-increment: chap; padding: 38px 0 8px; border-top: 1px solid var(--line); }
.chapter:first-child { border-top: 0; }
.chapter > h2 { display: flex; align-items: center; gap: 14px; margin: 0 0 20px; font-size: 24px; font-weight: 800; letter-spacing: .04em; }
.chapter > h2::before { content: "// " counter(chap, decimal-leading-zero); color: var(--a1); font: 800 14px/1 var(--mono); letter-spacing: .1em; }
.chapter h3 { margin: 30px 0 12px; padding-left: 14px; border-left: 2px solid var(--a1); font-size: 17px; font-weight: 700; letter-spacing: .02em; }
.chapter h3::before { content: "> "; color: var(--a1); font-family: var(--mono); }
/* A fourth-level heading names a part of a vulnerability: reproduction steps, remediation. */
.chapter h4 { margin: 22px 0 8px; color: var(--muted); font: 700 12px/1.6 var(--mono); letter-spacing: .2em; }
/* A chapter placed folded: every third-level subsection is an item the reader opens, closed until then. */
.report-item { margin: 10px 0; border: 1px solid var(--line); border-left: 2px solid var(--a1); border-radius: var(--radius); background: var(--panel); }
.report-item > summary { display: flex; align-items: center; gap: 12px; padding: 11px 16px; cursor: pointer; list-style: none; }
.report-item > summary::-webkit-details-marker { display: none; }
.report-item > summary:hover { background: var(--zebra); }
.report-item-summary h3 { flex: 1; margin: 0; padding: 0; border: 0; font-size: 16px; }
.report-item > summary::after { content: "+"; flex: none; color: var(--a1); font: 800 18px/1 var(--mono); }
.report-item[open] > summary::after { content: "−"; }
.report-item[open] > summary { border-bottom: 1px solid var(--line); }
.report-item-body { padding: 14px 18px 6px; }
.report-item-body > :last-child { margin-bottom: 8px; }
.report-item-body img { display: block; margin: 12px 0; }
/* The charts stand between the heading and the agent's own summary. */
.chapter--stats { display: flex; flex-direction: column; }
.chapter--stats > * { order: 2; }
.chapter--stats > h2 { order: 0; }
.chapter--stats > .stats { order: 1; }
/* The statistics open the report, so the summary written before the first chapter belongs above their heading. */
.chapter--stats > .report-lead { order: -1; }
.stats { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 20px; margin: 4px 0 26px; }
.card { position: relative; padding: 22px 24px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel); }
.card::before, .card::after { content: ""; position: absolute; width: 16px; height: 16px; pointer-events: none; }
.card::before { top: -1px; left: -1px; border-top: 2px solid var(--a1); border-left: 2px solid var(--a1); }
.card::after { right: -1px; bottom: -1px; border-right: 2px solid var(--a1); border-bottom: 2px solid var(--a1); }
.chapter .card > h3 { margin: 0 0 16px; padding: 0; border: 0; color: var(--muted); font-family: var(--mono); font-size: 12.5px; font-weight: 600; line-height: 1.5; letter-spacing: .16em; }
.report-chart-pie { filter: drop-shadow(0 8px 20px rgba(255, 77, 79, .25)); }
.report-chart-fill { background: linear-gradient(90deg, var(--a1), var(--a2)); }
/* What the agent writes before its first chapter: the summary. */
.report-lead { margin: -8px 0 26px; padding: 18px 22px; border: 1px solid #3a3f4b; border-left: 3px solid var(--a1); background: #121317; }
.report-lead::before { content: "EXECUTIVE SUMMARY"; display: block; margin-bottom: 6px; color: var(--muted); font: 700 10.5px/1.6 var(--mono); letter-spacing: .32em; }
.report-lead p:last-child { margin-bottom: 0; }
footer { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 8px; margin-top: 44px; padding-top: 18px; border-top: 1px solid var(--line); color: var(--muted); font-family: var(--mono); font-size: 12px; letter-spacing: .08em; }
@media (max-width: 1140px) { .stamp { display: none; } }
@media (max-width: 760px) { .page { padding: 0 18px 48px; } .cover .page { padding-top: 36px; } .cover::after { display: none; } .cover h1 { font-size: 30px; } .meta { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px 0; } .meta div:nth-child(3) { padding-left: 0; border-left: 0; } .stamp { display: none; } .stats, .toc > ul { grid-template-columns: 1fr; } .toc > ul > li:has(ul > li:nth-child(7)) > ul { columns: 1; } .chapter > h2 { font-size: 21px; } }
@media print { * { -webkit-print-color-adjust: exact; print-color-adjust: exact; } html { scroll-behavior: auto; } .chapter { padding-top: 28px; } h2, h3 { break-after: avoid; } table, .card, .report-chart { break-inside: avoid; } .report-item > summary::after { display: none; } .report-item:not([open])::details-content { content-visibility: visible; } .toc > ul > li:has(ul > li:nth-child(7)) > ul { max-height: none; overflow: visible; } }
</style>
</head>
<body>
<header class="cover">
<div class="page">
<div class="stamp"><span>{{field:classification}}</span><small>仅限委托方</small></div>
<p class="kicker">RED TEAM ASSESSMENT // 渗透测试报告</p>
<h1>{{title}}</h1>
<p class="cover-sub">委托方 {{field:client}} / 测试周期 {{field:period}} / {{createdAt}}</p>
<dl class="meta">
<div><dt>委托方</dt><dd>{{field:client}}</dd></div>
<div><dt>测试周期</dt><dd>{{field:period}}</dd></div>
<div><dt>报告编号</dt><dd>{{field:reportNo}}</dd></div>
<div><dt>保密等级</dt><dd>{{field:classification}}</dd></div>
</dl>
</div>
</header>
<div class="page">
<nav class="toc">
<p class="toc-title">目录</p>
{{toc}}
</nav>
<main>
<section class="chapter chapter--stats">
<div class="stats">
<div class="card"><h3>漏洞等级分布</h3>{{pie:severityStats}}</div>
<div class="card"><h3>漏洞类型分布</h3>{{bars:typeStats}}</div>
</div>
{{section:统计信息}}
</section>
<section class="chapter">{{section:范围}}</section>
<section class="chapter">{{section:资产}}</section>
<section class="chapter">{{details:漏洞}}</section>
</main>
<footer>
<span>{{field:client}} · 渗透测试报告</span>
<span>{{field:reportNo}} · {{field:classification}} · 生成于 {{createdAt}}</span>
</footer>
</div>
</body>
</html>
`,
};
