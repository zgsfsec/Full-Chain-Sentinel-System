/**
 * The composer's report switch.
 *
 * An engineering task's conversation writes no report, and the switch has to say
 * so instead of offering one. A conversation with reports on names the template
 * its reports follow: there is no free-form report any more.
 */

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { ReportComposerControl } from "./ReportComposerControl.tsx";

test("a task conversation is told it writes no report, and the switch stays off", () => {
	const html = renderToStaticMarkup(
		createElement(ReportComposerControl, { projectId: "p1", enabled: false, readOnly: true, streaming: false, blocked: false, onChange: () => {} }),
	);
	expect(html).toContain("工程任务不单独提交报告");
	expect(html).toMatch(/<button[^>]*disabled/);
});

test("a conversation with reports on names its template, never free-form", () => {
	const html = renderToStaticMarkup(
		createElement(ReportComposerControl, {
			projectId: "p1", enabled: true, readOnly: false, streaming: false, blocked: false,
			template: { id: "builtin-pentest", name: "渗透测试报告", revision: "r1" }, onChange: () => {},
		}),
	);
	expect(html).toContain("已启用报告 · 渗透测试报告");
	expect(html).not.toContain("自由生成");
});
