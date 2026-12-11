import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { TrafficDetails, TrafficPage, trafficFlowRequest, trafficNote, trafficExportUrl } from "./TrafficPage.tsx";
import type { TrafficFlowDetail } from "../../../src/traffic-types.ts";

test("traffic details escape captured markup and explain connection-only records", () => {
	const detail: TrafficFlowDetail = { id: "one", ts: 1, method: "CONNECTION", scheme: "tcp", host: "example.test", port: 22, path: "", query: "", status: null, durationMs: 10, reqSize: 3, respSize: 4, error: null, note: JSON.stringify({ kind: "connection", reason: "<script>bad</script>" }), reqHeaders: [], respHeaders: [], request: { text: "", encoding: "utf8", size: 0, truncated: false, captureTruncated: false }, response: { text: "", encoding: "utf8", size: 0, truncated: false, captureTruncated: false } };
	const html = renderToStaticMarkup(<TrafficDetails detail={detail} projectId="a" />);
	expect(html).not.toContain("<script>"); expect(html).toContain("&lt;script&gt;");
	expect(html).toContain("example.test:22"); expect(html).toContain("3 B");
	expect(trafficNote("broken").kind).toBe("connection");
});

test("traffic page has its own project-scoped entry and a useful empty state", () => {
	const html = renderToStaticMarkup(<TrafficPage project={null} />);
	expect(html).toContain("流量"); expect(html).toContain("请先创建或选择项目");
});

test("export carries all applied filters without pagination", () => {
	const url = new URL(trafficExportUrl("a", { q: "example", body: "token & 请求", protocol: "https", method: "POST", status: "2xx", since: "1000", until: "2000", unused: " " }), "http://localhost");
	expect(url.pathname).toBe("/api/traffic/export");
	expect(url.searchParams.get("body")).toBe("token & 请求");
	expect(url.searchParams.get("protocol")).toBe("https");
	expect(url.searchParams.get("since")).toBe("1000");
	expect(url.searchParams.has("unused")).toBe(false);
	const html = renderToStaticMarkup(<TrafficPage project={{ id: "a", name: "A" }} />);
	expect(html).toContain("搜索请求体或响应体");
	expect(html).toContain("导出");
});

test("a search brought by a jump is in the search box and filters from the first read", () => {
	const html = renderToStaticMarkup(<TrafficPage project={{ id: "a", name: "A" }} search="shop.example.com" />);
	expect(html).toContain('value="shop.example.com"');
	// A filter already: the export offers what is matched, not everything.
	expect(html).toContain("导出筛选结果");
	// Opening the page the plain way searches for nothing.
	expect(renderToStaticMarkup(<TrafficPage project={{ id: "a", name: "A" }} />)).toContain('value=""');
});

test("an HTTP record becomes a WebFuzz request to its Host; one that is not whole says why it cannot", () => {
	const body = { text: "GET /api HTTP/1.1\r\nHost: example.test\r\nCookie: sid=1\r\n\r\n", encoding: "utf8" as const, size: 10, truncated: false, captureTruncated: false };
	const detail: TrafficFlowDetail = { id: "f", ts: 1, method: "GET", scheme: "https", host: "example.test", port: 443, path: "/api", query: "", status: 200, durationMs: 10, reqSize: 10, respSize: 20, error: null, note: JSON.stringify({ kind: "http" }), reqHeaders: [], respHeaders: [], request: body, response: { ...body, text: "" } };
	// The request exactly as it was sent. Where it goes is read off its Host header, the way the WebFuzz page reads it before every send.
	expect(trafficFlowRequest(detail)).toEqual({ raw: body.text, target: "https://example.test", route: "project", timeoutMs: 30000, insecureTLS: false, fixContentLength: true });
	expect(() => trafficFlowRequest({ ...detail, request: { ...body, truncated: true } })).toThrow("截断");
	// A request with no Host header has nowhere to go: said, not guessed.
	expect(() => trafficFlowRequest({ ...detail, request: { ...body, text: "GET / HTTP/1.0\r\n\r\n" } })).toThrow("Host");
});

test("the way to the WebFuzz page is a column of its own, there only when the console has one", () => {
	const project = { id: "a", name: "A" };
	expect(renderToStaticMarkup(<TrafficPage project={project} />)).not.toContain("操作");
	expect(renderToStaticMarkup(<TrafficPage project={project} onSendToWebFuzz={() => {}} />)).toContain("操作");
});

test("HTTP details display request and response together and never execute captured markup", () => {
	const body = { text: "<script>request</script>", encoding: "utf8" as const, size: 10, truncated: false, captureTruncated: false };
	const detail: TrafficFlowDetail = { id: "http", ts: 1, method: "GET", scheme: "https", host: "example.test", port: 443, path: "/", query: "", status: 200, durationMs: 10, reqSize: 10, respSize: 20, error: null, note: JSON.stringify({ kind: "http" }), reqHeaders: [], respHeaders: [], request: body, response: { ...body, text: "response-body" } };
	const html = renderToStaticMarkup(<TrafficDetails detail={detail} projectId="a" />);
	expect(html).toContain('class="traffic-messages"');
	expect(html).toContain('aria-label="请求"');
	expect(html).toContain('aria-label="响应"');
	expect(html).toContain("&lt;script&gt;request");
	expect(html).toContain("response-body");
	expect(html).not.toContain('role="tab"');
});
