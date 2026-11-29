import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { ReportDetail, HtmlReportTemplateSnapshot } from "../../../src/report-types.ts";
import { ReportCenterPage, ReportEditor, ReportMarkdown } from "./ReportCenterPage.tsx";

const report: ReportDetail = {
	id: "report1", title: "测试报告", projectId: "p1", projectName: "项目", source: "goal", sessionName: "评估会话",
	createdAt: "2026-11-06T00:00:00Z", size: 100, imageCount: 1, revision: "original", kind: "markdown",
	images: [{ id: "image1", source: "/work/proof.png", filename: "image1.png", mimeType: "image/png", size: 1 }],
	attachments: [],
	markdown: "# 结果\n\n| 目标 | 结论 |\n| --- | --- |\n| 靶场 | 无确认漏洞 |\n\n```html\n<script>alert(1)</script>\n```\n\n![截图](/work/proof.png)\n\n![外链](https://tracker.example/a.png)\n\n[危险](javascript:alert)\n\n<script>alert(2)</script>",
	htmlTemplate: null,
	fields: {},
};

test("preview renders GFM tables and inert code with only archived image URLs", () => {
	const html = renderToStaticMarkup(createElement(ReportMarkdown, { report }));
	expect(html).toContain("<h1>结果</h1>");
	expect(html).toContain('class="report-markdown__table"');
	expect(html).toContain("<td>无确认漏洞</td>");
	expect(html).toContain("/api/reports/report1/images/image1?projectId=p1");
	expect(html).not.toContain('src="https://tracker');
	expect(html).toContain("图片未归档");
	expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
	expect(html).not.toContain("<script>");
	expect(html).not.toContain('href="javascript:');
});

test("without a global project the report center offers no independent project switch", () => {
	const html = renderToStaticMarkup(createElement(ReportCenterPage, { projectId: null }));
	expect(html).toContain("报告中心");
	expect(html).toContain("请先在全局选择项目");
	expect(html).toContain("容器停止后仍可查阅");
	expect(html).not.toContain("报告所属项目");
	expect(html).not.toContain("combobox");
});

test("the report center keeps the two kinds of template apart and sets no default", () => {
	const html = renderToStaticMarkup(createElement(ReportCenterPage, { projectId: "p1" }));
	expect(html).toContain("项目报告");
	expect(html).toContain("Markdown 模板");
	expect(html).toContain("HTML 模板");
	expect(html).toContain("报告分 Markdown 和 HTML 两类");
	// A template is chosen where a report starts; there is no project default to manage here.
	expect(html).not.toContain("项目默认");
});

test("editing presents labeled title and Markdown fields alongside the rendered draft", () => {
	const html = renderToStaticMarkup(createElement(ReportEditor, {
		report, onTitleChange: () => {}, onMarkdownChange: () => {},
	}));
	expect(html).toContain('for="report-edit-title"');
	expect(html).toContain('for="report-edit-markdown"');
	expect(html).toContain("<textarea");
	expect(html).toContain('aria-label="报告实时预览"');
	expect(html).toContain("<h1>测试报告</h1>");
	expect(html).toContain("<td>无确认漏洞</td>");
	expect(html).toContain("/api/reports/report1/images/image1?projectId=p1");
	// A Markdown report has no page to be laid out on.
	expect(html).not.toContain("按报告的 HTML 模板排版");
});

test("editing an HTML report previews the draft on its page instead of as plain Markdown", () => {
	const template: HtmlReportTemplateSnapshot = {
		id: "tpl", name: "交付版", revision: "r1", html: "<article><h1>{{title}}</h1>{{body}}</article>", sections: [], fields: [],
	};
	const page: ReportDetail = { ...report, kind: "html", htmlTemplate: template };
	const html = renderToStaticMarkup(createElement(ReportEditor, {
		report: page, onTitleChange: () => {}, onMarkdownChange: () => {},
		preview: createElement("div", { className: "report-editor__preview report-editor__preview--flush" }, "page"),
	}));
	expect(html).toContain("按报告的 HTML 模板排版");
	expect(html).toContain(">page</div>");
	// The given preview replaces the Markdown one, which would show the report as a Markdown document.
	expect(html).not.toContain("<h1>测试报告</h1>");
});
