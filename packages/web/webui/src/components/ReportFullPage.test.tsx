/**
 * The report as a page of its own: what shows before the report has arrived, and when the link names no report.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { reportPageHref } from "../report-link.ts";
import { ReportFullPage } from "./ReportFullPage.tsx";

test("a report link is the report's page and none of the console: no bar, no notice, no way back but the address", () => {
	const html = renderToStaticMarkup(
		createElement(ReportFullPage, { hash: reportPageHref("p1", "6f1c2a3e-8b4d-4c2a-9f1e-2d3c4b5a6978") }),
	);
	expect(html).toContain('class="report-fullpage"');
	// The report is fetched after the first render; until then the page says it is on its way, and nothing else.
	expect(html).toContain("ant-skeleton");
	expect(html).not.toContain("返回控制台");
	expect(html).not.toContain("ant-alert");
	expect(html).not.toContain("报告中心");
	expect(html).not.toContain("console-sider");
});

test("an address that is not a report link says so, with the way back, instead of showing anything else", () => {
	const html = renderToStaticMarkup(createElement(ReportFullPage, { hash: "#report?projectId=p1&id=not-a-report" }));
	expect(html).toContain("报告链接无效");
	expect(html).toContain("返回控制台");
	expect(html).not.toContain("ant-skeleton");
});
