/**
 * The composer's report switch.
 *
 * An engagement member's conversation writes no report, and the switch has to
 * say so instead of offering one. A conversation with reports on names the
 * template its reports follow and its kind: a report is a Markdown document or
 * an HTML page, written against a template of that kind, and none is chosen by
 * default.
 */

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { ReportComposerControl } from "./ReportComposerControl.tsx";
import { type ReportTemplateRef, reportKindOf } from "./ReportTemplateSelect.tsx";

test("a member conversation is told it writes no report, and the switch stays off", () => {
	const html = renderToStaticMarkup(
		createElement(ReportComposerControl, {
			projectId: "p1",
			enabled: false,
			readOnly: true,
			streaming: false,
			blocked: false,
			onChange: () => {},
		}),
	);
	expect(html).toContain("工程成员的会话不单独提交报告");
	expect(html).toMatch(/<button[^>]*disabled/);
});

test("a conversation that has not chosen a report type and template is asked to, and nothing is taken by default", () => {
	const html = renderToStaticMarkup(
		createElement(ReportComposerControl, {
			projectId: "p1",
			enabled: false,
			readOnly: false,
			streaming: false,
			blocked: false,
			onChange: () => {},
		}),
	);
	expect(html).toContain("选择报告类型和模板");
	expect(html).not.toContain("默认模板");
	expect(html).not.toContain("自由生成");
});

test("a conversation with reports on names its template and the kind of report it writes", () => {
	const control = (template: ReportTemplateRef | null) =>
		renderToStaticMarkup(
			createElement(ReportComposerControl, {
				projectId: "p1",
				enabled: true,
				readOnly: false,
				streaming: false,
				blocked: false,
				template,
				onChange: () => {},
			}),
		);
	// The snapshot says which kind a template is, and the switch names it.
	expect(control({ id: "builtin-pentest", name: "渗透测试报告", revision: "r1", kind: "markdown" })).toContain(
		"已启用报告 · Markdown 报告 · 渗透测试报告",
	);
	expect(control({ id: "builtin-html-doc", name: "简洁文档", revision: "r1", kind: "html" })).toContain(
		"已启用报告 · HTML 报告 · 简洁文档",
	);
	// A frozen template says it by its shape: an HTML one carries its page.
	expect(
		control({ id: "h", name: "交付版", revision: "r1", html: "<main>{{body}}</main>", sections: [], fields: [] }),
	).toContain("已启用报告 · HTML 报告 · 交付版");
});

test("a conversation from before templates were required has reports on and no template: it says one must be chosen", () => {
	const html = renderToStaticMarkup(
		createElement(ReportComposerControl, {
			projectId: "p1",
			enabled: true,
			readOnly: false,
			streaming: false,
			blocked: false,
			template: null,
			onChange: () => {},
		}),
	);
	expect(html).toContain("已启用报告，但尚未选择报告类型和模板");
	expect(html).toContain('title="报告模板：尚未选择模板"');
});

test("the kind of a template is read from its page or from the snapshot, and nothing when there is none", () => {
	expect(reportKindOf(null)).toBeNull();
	expect(reportKindOf({ id: "m", name: "m", revision: "r", markdown: "# 报告" })).toBe("markdown");
	expect(
		reportKindOf({ id: "h", name: "h", revision: "r", html: "<main>{{body}}</main>", sections: [], fields: [] }),
	).toBe("html");
	expect(reportKindOf({ id: "v", name: "v", revision: "r", kind: "html" })).toBe("html");
});
