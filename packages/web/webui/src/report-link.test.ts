/** The address that opens one report as a page of its own: what it looks like. */
import { expect, test } from "vitest";
import { parseReportPage, REPORT_PAGE_HASH, reportPageHref, reportPageUrl } from "./report-link.ts";

const id = "6f1c2a3e-8b4d-4c2a-9f1e-2d3c4b5a6978";

test("a report link is the console's address with the project and the report named after it, and it parses back", () => {
	const href = reportPageHref("p-1", id);
	expect(href).toBe(`${REPORT_PAGE_HASH}projectId=p-1&id=${id}`);
	expect(parseReportPage(href)).toEqual({ projectId: "p-1", id });
	const url = reportPageUrl("p-1", id, { origin: "https://console.example:8443", pathname: "/", search: "" });
	expect(url).toBe(`https://console.example:8443/${href}`);
	// A console served under a path, or with something in its query, keeps both.
	expect(reportPageUrl("p-1", id, { origin: "http://127.0.0.1:7777", pathname: "/sentinel/", search: "?x=1" })).toBe(
		`http://127.0.0.1:7777/sentinel/?x=1${href}`,
	);
	// What the browser reports for the address is the encoded form; it parses back to the same identifiers.
	const sent = reportPageUrl("project-1", id, { origin: "https://a", pathname: "/", search: "" });
	expect(parseReportPage(sent.slice(sent.indexOf("#")))).toEqual({ projectId: "project-1", id });
});

test("an address names no report unless it is a report link with a project and a well-formed report id", () => {
	for (const hash of [
		"",
		"#work-links?projectId=p-1&kind=session&id=x",
		"#console-main-content",
		// A missing half, a report id the console would not answer to, a project id too long to be one.
		`${REPORT_PAGE_HASH}id=${id}`,
		`${REPORT_PAGE_HASH}projectId=p-1`,
		`${REPORT_PAGE_HASH}projectId=p-1&id=not-a-report`,
		`${REPORT_PAGE_HASH}projectId=p-1&id=../reports`,
		`${REPORT_PAGE_HASH}projectId=${"p".repeat(201)}&id=${id}`,
		`${REPORT_PAGE_HASH}projectId=https://evil.example&id=${id}`,
	])
		expect(parseReportPage(hash), hash).toBeNull();
	// The link names local objects only: a second copy of a parameter is ignored, never followed as an address.
	expect(parseReportPage(`${REPORT_PAGE_HASH}projectId=p-1&id=${id}&projectId=https://evil.example`)).toEqual({
		projectId: "p-1",
		id,
	});
});
