import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test } from "vitest";
import { handleReportApi } from "../src/report-api.ts";
import { portableReportMarkdown, reportZip, submitReport, validateReportEdit } from "../src/report-content.ts";
import { createReportTool } from "../src/report-tool.ts";
import type { HtmlReportTemplateSnapshot } from "../src/report-types.ts";
import { ReportStore } from "../src/reports.ts";

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	"base64",
);
const provenance = {
	projectId: "p1",
	projectName: "项目一",
	source: "session" as const,
	sessionId: "s1",
	sessionName: "目标评估",
};
let root: string;
let workDir: string;
let store: ReportStore;
let server: Server | undefined;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sentinel-reports-"));
	workDir = join(root, "work");
	mkdirSync(workDir);
	store = new ReportStore(join(root, "reports.db"));
});
afterEach(async () => {
	if (server) {
		const closing = server;
		server = undefined;
		await new Promise<void>((resolve) => closing.close(() => resolve()));
	}
	store.close();
	rmSync(root, { recursive: true, force: true });
});

function submit(markdown: string, key = "call1") {
	return submitReport({ store, provenance, key, title: "安全测试报告", markdown, workDir });
}

test("project-scoped list, search, provenance, pagination and deletion survive reopen", async () => {
	const report = await submit("# 实际结论\n\n零确认漏洞。");
	store.save({
		provenance: { ...provenance, projectId: "p2", source: "engine", engineId: "e1", engineName: "工程甲" },
		key: "call1",
		title: "另一份",
		markdown: "body",
		images: [],
	});
	store.close();
	store = new ReportStore(join(root, "reports.db"));
	expect(store.get("p1", report.id)).toMatchObject({
		title: "安全测试报告",
		sessionName: "目标评估",
		source: "session",
	});
	expect(store.list("p1", { search: "目标评估" }).total).toBe(1);
	expect(store.list("p1", { source: "engine" }).total).toBe(0);
	expect(store.list("p1", { page: 999 }).page).toBe(1);
	expect(store.get("p2", report.id)).toBeUndefined();
	expect(store.delete("p2", report.id)).toBe(false);
	expect(store.delete("p1", report.id)).toBe(true);
	expect(store.list("p2").total).toBe(1);
});

test("local and reference-style images are snapshotted relative to the Markdown file and remain after workspace deletion", async () => {
	mkdirSync(join(workDir, "reports"));
	writeFileSync(join(workDir, "reports", "evidence.png"), png);
	const markdown =
		'# 测试\n\n![截图](evidence.png)\n\n![引用][Proof]\n\n[proof]: evidence.png "证据"\n\n```md\n![example](missing.png)\n```';
	writeFileSync(join(workDir, "reports", "final.md"), markdown);
	const report = await submitReport({
		store,
		provenance,
		key: "file",
		title: "归档",
		path: "/work/reports/final.md",
		workDir,
	});
	expect(report.imageCount).toBe(1);
	expect(report.images[0].mimeType).toBe("image/png");
	const portable = portableReportMarkdown(report);
	expect(portable).toContain(`![截图](images/${report.images[0].filename})`);
	expect(portable).toContain(`![引用](images/${report.images[0].filename} "证据")`);
	expect(portable).toContain("![example](missing.png)");
	rmSync(workDir, { recursive: true });
	store.close();
	store = new ReportStore(join(root, "reports.db"));
	expect(Buffer.from(store.image("p1", report.id, report.images[0].id)?.data ?? [])).toEqual(png);
	expect(store.image("p2", report.id, report.images[0].id)).toBeUndefined();
	expect(store.purgeProject("p1")).toBe(1);
	expect(store.image("p1", report.id, report.images[0].id)).toBeUndefined();
});

test("host paths, encoded names and inline base64 images are supported; first reference definition wins", async () => {
	writeFileSync(join(workDir, "证 据.png"), png);
	const report = await submit(
		`![路径](${encodeURI(join(workDir, "证 据.png"))})\n\n![引用][x]\n\n[x]: /work/证%20据.png\n[x]: missing.png\n\n![内联](data:image/png;base64,${png.toString("base64")})`,
	);
	expect(report.imageCount).toBe(3);
	for (const image of report.images)
		expect(Buffer.from(store.image("p1", report.id, image.id)?.data ?? [])).toEqual(png);
});

test("missing or invalid images fail atomically; the same call can be corrected and retried", async () => {
	writeFileSync(join(workDir, "good.png"), png);
	await expect(submit("![ok](good.png) ![missing](missing.png)")).rejects.toThrow("归档失败");
	expect(store.list("p1").total).toBe(0);
	writeFileSync(join(workDir, "missing.png"), png);
	const report = await submit("![ok](good.png) ![fixed](missing.png)");
	expect(report.imageCount).toBe(2);
	rmSync(workDir, { recursive: true });
	expect((await submit("changed")).id).toBe(report.id);
	expect(store.list("p1").total).toBe(1);
});

test("outside files, symlink escapes, external URLs, oversized bodies and non-images are rejected", async () => {
	writeFileSync(join(root, "outside.png"), png);
	symlinkSync(join(root, "outside.png"), join(workDir, "escape.png"));
	writeFileSync(join(workDir, "fake.png"), "not an image");
	for (const source of [
		join(root, "outside.png"),
		"/work/../outside.png",
		"escape.png",
		"https://example.com/image.png",
		"//example.com/image.png",
		"file:///etc/passwd",
		"fake.png",
	]) {
		await expect(submit(`![bad](${source})`)).rejects.toThrow();
	}
	await expect(submit("x".repeat(1024 * 1024 + 1))).rejects.toThrow("1 MB");
	await expect(submit("   ")).rejects.toThrow("不能为空");
	expect(store.list("p1").total).toBe(0);
});

test("tool uses its session provenance and returns an error instead of claiming a failed submission succeeded", async () => {
	let context: typeof provenance | undefined = provenance;
	const tool = createReportTool({
		enabled: () => true,
		store,
		provenance: () => context,
		workDir,
		template: () => ({ id: "tpl-markdown", name: "工程报告", revision: "r1", markdown: "## 结论" }),
	});
	const unusedContext = {} as ExtensionToolContext;
	const success = await tool.execute(
		"tool1",
		{ title: "目标报告", markdown: "# 结果" },
		undefined,
		undefined,
		unusedContext,
	);
	expect(success.isError).not.toBe(true);
	// The template is a Markdown one, so the report is a Markdown document that carries it.
	expect(store.list("p1").items[0]).toMatchObject({
		sessionId: "s1",
		projectId: "p1",
		kind: "markdown",
		reportTemplate: { id: "tpl-markdown", markdown: "## 结论" },
	});
	expect(
		(
			await tool.execute(
				"tool2",
				{ title: "缺图", markdown: "![missing](missing.png)" },
				undefined,
				undefined,
				unusedContext,
			)
		).isError,
	).toBe(true);
	context = undefined;
	expect(
		(await tool.execute("tool3", { title: "无项目", markdown: "body" }, undefined, undefined, unusedContext)).isError,
	).toBe(true);
	expect(store.list("p1").total).toBe(1);
});

test("HTTP routes scope every detail, image, download and delete to the requested existing project", async () => {
	writeFileSync(join(workDir, "proof.png"), png);
	const report = await submit("# 结论\n\n![截图](proof.png)");
	server = createServer((request, response) =>
		handleReportApi(request, response, store, (id) => ["p1", "p2"].includes(id)),
	);
	await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No HTTP address");
	const base = `http://127.0.0.1:${address.port}/api/reports`;
	expect((await fetch(base)).status).toBe(409);
	expect((await fetch(`${base}?projectId=p1&page=NaN`)).status).toBe(400);
	expect(await (await fetch(`${base}?projectId=p1`)).json()).toMatchObject({ total: 1 });
	for (const suffix of ["", "/download", `/images/${report.images[0].id}`]) {
		expect((await fetch(`${base}/${report.id}${suffix}?projectId=p2`)).status).toBe(404);
	}
	const image = await fetch(`${base}/${report.id}/images/${report.images[0].id}?projectId=p1`);
	expect(image.headers.get("content-type")).toBe("image/png");
	expect(image.headers.get("content-security-policy")).toContain("sandbox");
	expect(Buffer.from(await image.arrayBuffer())).toEqual(png);
	const zip = await fetch(`${base}/${report.id}/download?projectId=p1`);
	expect(zip.headers.get("content-type")).toBe("application/zip");
	const bytes = Buffer.from(await zip.arrayBuffer());
	expect(bytes.readUInt32LE(0)).toBe(0x04034b50);
	expect(bytes.includes(Buffer.from(portableReportMarkdown(report)))).toBe(true);
	expect(bytes.includes(png)).toBe(true);
	expect((await fetch(`${base}/${report.id}?projectId=p1`, { method: "DELETE" })).status).toBe(415);
	expect(
		(
			await fetch(`${base}/${report.id}?projectId=p1`, {
				method: "DELETE",
				headers: { "content-type": "application/json" },
			})
		).status,
	).toBe(200);
	expect((await fetch(`${base}/${report.id}?projectId=p1`)).status).toBe(404);
});

test("bulk deleting reports stays inside one project and removes images and attachments with each report", async () => {
	writeFileSync(join(workDir, "proof.png"), png);
	const first = await submit("# 第一份\n\n![截图](proof.png)", "bulk1");
	const second = store.save({
		provenance,
		key: "bulk2",
		title: "第二份",
		markdown: "body",
		images: [],
	});
	const other = store.save({
		provenance: { ...provenance, projectId: "p2", projectName: "项目二" },
		key: "bulk3",
		title: "别处的报告",
		markdown: "body",
		images: [],
	});
	server = createServer((request, response) =>
		handleReportApi(request, response, store, (id) => ["p1", "p2"].includes(id)),
	);
	await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No HTTP address");
	const base = `http://127.0.0.1:${address.port}/api/reports`;
	const send = (ids: unknown, projectId = "p1") =>
		fetch(`${base}/delete?projectId=${projectId}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ids }),
		});
	expect((await fetch(`${base}/delete?projectId=p1`)).status).toBe(405);
	expect((await fetch(`${base}/delete?projectId=p1`, { method: "POST", body: "{}" })).status).toBe(415);
	expect((await send([])).status).toBe(400);
	expect((await send(["not-an-id"])).status).toBe(400);
	expect((await send(Array.from({ length: 201 }, () => first.id))).status).toBe(400);
	expect(await (await send([first.id, first.id, second.id, other.id])).json()).toEqual({ ok: true, deleted: 2 });
	expect(store.list("p1").total).toBe(0);
	expect(store.get("p1", first.id)).toBeUndefined();
	expect(store.image("p1", first.id, first.images[0].id)).toBeUndefined();
	expect(store.get("p2", other.id)?.title).toBe("别处的报告");
	expect(await (await send([other.id])).json()).toEqual({ ok: true, deleted: 0 });
	expect(store.get("p2", other.id)?.title).toBe("别处的报告");
});

test("ZIP central directory and local headers describe exact stored contents and UTF-8 names", () => {
	const files = [
		{ name: "报告.md", data: Buffer.from("# 结果") },
		{ name: "images/proof.png", data: png },
	];
	const zip = reportZip(files);
	const end = zip.length - 22;
	expect(zip.readUInt32LE(end)).toBe(0x06054b50);
	expect(zip.readUInt16LE(end + 10)).toBe(2);
	let cursor = zip.readUInt32LE(end + 16);
	for (const file of files) {
		expect(zip.readUInt32LE(cursor)).toBe(0x02014b50);
		expect(zip.readUInt16LE(cursor + 8)).toBe(0x0800);
		const local = zip.readUInt32LE(cursor + 42);
		const nameSize = zip.readUInt16LE(cursor + 28);
		expect(zip.subarray(cursor + 46, cursor + 46 + nameSize).toString()).toBe(file.name);
		const dataStart = local + 30 + zip.readUInt16LE(local + 26);
		expect(zip.subarray(dataStart, dataStart + zip.readUInt32LE(local + 22))).toEqual(file.data);
		cursor += 46 + nameSize;
	}
	expect(cursor).toBe(end);
});

test("editing preserves evidence and provenance without the workspace and refuses stale or foreign updates", async () => {
	writeFileSync(join(workDir, "proof.png"), png);
	const original = await submit("# 原稿\n\n![截图](proof.png)");
	rmSync(workDir, { recursive: true });
	const markdown = "# 修改后\n\n补充结论。\n\n![证据][proof]\n\n[proof]: proof.png";
	validateReportEdit(original, "修订报告", markdown);
	expect(store.updateText("p2", original.id, original.revision, "串项目", markdown)).toBeUndefined();
	const updated = store.updateText("p1", original.id, original.revision, "修订报告", markdown);
	expect(updated).toMatchObject({
		title: "修订报告",
		markdown,
		source: "session",
		sessionId: "s1",
		createdAt: original.createdAt,
		images: original.images,
	});
	expect(updated?.revision).not.toBe(original.revision);
	expect(updated?.size).toBe(
		Buffer.byteLength(markdown) + png.length + original.attachments.reduce((total, file) => total + file.size, 0),
	);
	expect(store.updateText("p1", original.id, original.revision, "过期覆盖", "stale")).toBeUndefined();
	store.close();
	store = new ReportStore(join(root, "reports.db"));
	expect(store.get("p1", original.id)).toEqual(updated);
	expect(Buffer.from(store.image("p1", original.id, original.images[0].id)?.data ?? [])).toEqual(png);
	expect(portableReportMarkdown(updated ?? original)).toContain(`![证据](images/${original.images[0].filename})`);
	expect(store.list("p1", { search: "修订" }).total).toBe(1);
});

test("editing validates title, body, size and archived image references", async () => {
	const original = await submit("original");
	for (const [title, markdown] of [
		["", "body"],
		["a\nb", "body"],
		["a".repeat(121), "body"],
		["title", " "],
		["title", "x".repeat(1024 * 1024 + 1)],
		["title", "![new](missing.png)"],
		["title", "![new][x]\n\n[x]: https://tracker.test/proof.png"],
	])
		expect(() => validateReportEdit(original, title, markdown)).toThrow();
	expect(() => validateReportEdit(original, "title", "```md\n![example](missing.png)\n```")).not.toThrow();
	expect(store.get("p1", original.id)?.markdown).toBe("original");
});

test("PUT validates edits, retains a failed draft's saved version, and downloads the saved contents", async () => {
	const original = await submit("# 原稿");
	let authorized = true;
	server = createServer((request, response) => {
		void handleReportApi(
			request,
			response,
			store,
			(id) => ["p1", "p2"].includes(id),
			() => authorized,
		);
	});
	await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No HTTP address");
	const base = `http://127.0.0.1:${address.port}/api/reports/${original.id}`;
	const put = (body: unknown, projectId = "p1") =>
		fetch(`${base}?projectId=${projectId}`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	const edit = { title: "修订标题", markdown: "# 修订正文", revision: original.revision };
	expect((await put(edit, "p2")).status).toBe(404);
	expect((await fetch(`${base}?projectId=p1`, { method: "PUT" })).status).toBe(415);
	expect(
		(
			await fetch(`${base}?projectId=p1`, {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: "{",
			})
		).status,
	).toBe(400);
	for (const body of [
		null,
		[],
		{},
		{ ...edit, markdown: 123 },
		{ ...edit, title: " " },
		{ ...edit, markdown: "![bad](new.png)" },
	]) {
		expect((await put(body)).status).toBe(400);
	}
	authorized = false;
	expect((await put(edit)).status).toBe(401);
	expect(store.get("p1", original.id)?.markdown).toBe(original.markdown);
	authorized = true;
	const saved = await put(edit);
	expect(saved.status).toBe(200);
	expect(await saved.json()).toMatchObject({ title: edit.title, markdown: edit.markdown });
	expect((await put({ ...edit, markdown: "stale" })).status).toBe(409);
	const bundle = await fetch(`${base}/download?projectId=p1`);
	expect(bundle.headers.get("content-type")).toBe("application/zip");
	expect(Buffer.from(await bundle.arrayBuffer()).includes(Buffer.from(edit.markdown))).toBe(true);
	expect(await (await fetch(`${base}/download?projectId=p1&format=md`)).text()).toBe(edit.markdown);
});

/** An HTML template as a report freezes it: a page, and a cover the agent and the operator each fill part of. */
const htmlTemplate: HtmlReportTemplateSnapshot = {
	id: "tpl-html",
	name: "交付版",
	revision: "r1",
	html: "<main>{{body}}</main>",
	sections: [],
	fields: [
		{ name: "reportNo", label: "报告编号", description: "编号", source: "operator", required: false, format: "text" },
		{ name: "client", label: "委托方", description: "委托单位", source: "agent", required: true, format: "text" },
	],
};
const markdownTemplate = { id: "tpl-markdown", name: "渗透测试报告", revision: "r1", markdown: "## 1. 概述" };
const submitWithTemplate = (key: string, fields: unknown) =>
	submitReport({
		store,
		provenance,
		key,
		title: "带字段的报告",
		markdown: "# 报告",
		workDir,
		template: htmlTemplate,
		fields,
	});

test("a report keeps the HTML template it was submitted with and the fields reported for it; a missing required field refuses it", async () => {
	// What the agent reports is settled before anything is archived.
	await expect(submitWithTemplate("missing", {})).rejects.toThrow("委托方（client）");
	await expect(submitWithTemplate("foreign", { client: "甲公司", extra: "x" })).rejects.toThrow("extra");
	await expect(submitWithTemplate("operator", { client: "甲公司", reportNo: "操作员填的" })).rejects.toThrow(
		"reportNo",
	);
	await expect(submitWithTemplate("number", { client: 42 })).rejects.toThrow("文字");
	expect(store.list("p1").total).toBe(0);
	const report = await submitWithTemplate("fields", { client: " 甲公司 " });
	// The report is a web page, laid out from that template.
	expect(report).toMatchObject({ kind: "html", htmlTemplate: { id: "tpl-html" }, fields: { client: "甲公司" } });
	expect(report).not.toHaveProperty("reportTemplate");
	expect(store.list("p1").items[0]).toMatchObject({ kind: "html" });
	// A Markdown report is no web page: it carries its own template, and has nothing to fill in.
	const plain = await submitReport({
		store,
		provenance,
		key: "markdown",
		title: "Markdown 报告",
		markdown: "# 普通报告",
		workDir,
		template: markdownTemplate,
		fields: { client: "ignored" },
	});
	expect(plain).toMatchObject({ kind: "markdown", htmlTemplate: null, fields: {}, reportTemplate: markdownTemplate });
	// A report from a branch that froze no template at all carries none.
	expect(await submit("# 更早的报告")).toMatchObject({ kind: "markdown", htmlTemplate: null, fields: {} });
	store.close();
	store = new ReportStore(join(root, "reports.db"));
	expect(store.get("p1", report.id)).toMatchObject({ htmlTemplate, fields: { client: "甲公司" } });
	// Operator fields save on their own: they neither need nor change the revision that guards text edits.
	const edited = store.updateText("p1", report.id, report.revision, "改标题", "# 改正文")!;
	const saved = store.updateFields("p1", report.id, edited.revision, { client: "甲公司", reportNo: "SEC-2026-001" });
	expect(saved).toMatchObject({
		title: "改标题",
		markdown: "# 改正文",
		fields: { client: "甲公司", reportNo: "SEC-2026-001" },
	});
	expect(saved?.revision).toBe(edited.revision);
	expect(store.updateFields("p1", report.id, "stale", {})).toBeUndefined();
	expect(store.updateFields("p2", report.id, edited.revision, {})).toBeUndefined();
});

test("an HTML template that names chapters refuses a report without one of them, numbering aside", async () => {
	const template: HtmlReportTemplateSnapshot = {
		...htmlTemplate,
		id: "tpl-chapters",
		html: "<main>{{section:概述}}<hr>{{section:结论}}</main>",
		sections: [
			{ name: "概述", description: "目标与范围" },
			{ name: "结论", description: "结论与建议" },
		],
	};
	const chaptered = (key: string, markdown: string) =>
		submitReport({
			store,
			provenance,
			key,
			title: "分章报告",
			markdown,
			workDir,
			template,
			fields: { client: "甲公司" },
		});
	await expect(chaptered("none", "# 报告\n\n正文")).rejects.toThrow("报告缺少模板要求的章节：概述、结论");
	await expect(chaptered("one", "# 报告\n\n## 概述\n正文")).rejects.toThrow("报告缺少模板要求的章节：结论");
	// A third-level heading is not a chapter, and neither is a mention in the text.
	await expect(chaptered("third", "# 报告\n\n### 概述\n\n### 结论")).rejects.toThrow("报告缺少模板要求的章节");
	expect(store.list("p1").total).toBe(0);
	const report = await chaptered("both", "# 报告\n\n## 1. 概述\n正文\n\n## 二、结论\n正文");
	expect(report).toMatchObject({ kind: "html", htmlTemplate: { sections: template.sections } });
	// An edit is held to the same rule: the page is laid out on these chapters.
	validateReportEdit(report, "改标题", "# 报告\n\n## 概述\n改过的正文\n\n## 结论\n正文");
	store.close();
	store = new ReportStore(join(root, "reports.db"));
	server = createServer((request, response) =>
		handleReportApi(request, response, store, (id) => ["p1", "p2"].includes(id)),
	);
	await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No HTTP address");
	const put = (markdown: string, revision = report.revision) =>
		fetch(`http://127.0.0.1:${address.port}/api/reports/${report.id}?projectId=p1`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ title: report.title, markdown, revision }),
		});
	const dropped = await put("# 报告\n\n## 概述\n正文");
	expect(dropped.status).toBe(400);
	expect(((await dropped.json()) as { error: string }).error).toContain("修改后报告缺少模板要求的章节：结论");
	expect(store.get("p1", report.id)?.markdown).toBe(report.markdown);
	const kept = await put("# 报告\n\n## 1. 概述\n改过的正文\n\n## 结论\n正文");
	expect(kept.status).toBe(200);
	expect(store.get("p1", report.id)?.markdown).toBe("# 报告\n\n## 1. 概述\n改过的正文\n\n## 结论\n正文");
	// A Markdown report has no chapters to keep.
	const plain = await submit("# 原稿\n\n## 结论\n正文");
	const edited = await fetch(`http://127.0.0.1:${address.port}/api/reports/${plain.id}?projectId=p1`, {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ title: plain.title, markdown: "# 原稿", revision: plain.revision }),
	});
	expect(edited.status).toBe(200);
});

test("the operator fills a report's own fields over HTTP and cannot change what the agent reported", async () => {
	const report = await submitWithTemplate("http", { client: "甲公司" });
	let authorized = true;
	server = createServer((request, response) => {
		void handleReportApi(
			request,
			response,
			store,
			(id) => ["p1", "p2"].includes(id),
			() => authorized,
		);
	});
	await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No HTTP address");
	const fieldsUrl = (id: string, projectId = "p1") =>
		`http://127.0.0.1:${address.port}/api/reports/${id}/fields?projectId=${projectId}`;
	const put = (url: string, body: unknown) =>
		fetch(url, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
	// The detail carries the template and the values, for the console to render and to edit.
	expect(
		await (await fetch(`http://127.0.0.1:${address.port}/api/reports/${report.id}?projectId=p1`)).json(),
	).toMatchObject({ htmlTemplate: { id: "tpl-html" }, fields: { client: "甲公司" } });
	for (const body of [
		{ revision: report.revision, fields: { client: "改掉" } },
		{ revision: report.revision, fields: { nobody: "x" } },
		{ revision: report.revision },
		{ revision: report.revision, fields: [] },
		{ fields: {} },
	])
		expect((await put(fieldsUrl(report.id), body)).status).toBe(400);
	expect((await fetch(fieldsUrl(report.id), { method: "PUT" })).status).toBe(415);
	expect((await put(fieldsUrl(report.id, "p2"), { revision: report.revision, fields: {} })).status).toBe(404);
	authorized = false;
	expect((await put(fieldsUrl(report.id), { revision: report.revision, fields: { reportNo: "X" } })).status).toBe(401);
	authorized = true;
	const saved = await put(fieldsUrl(report.id), { revision: report.revision, fields: { reportNo: "SEC-1" } });
	expect(saved.status).toBe(200);
	expect(await saved.json()).toMatchObject({ fields: { client: "甲公司", reportNo: "SEC-1" } });
	// The revision guards against a text edit made meanwhile; a report without an HTML template has nothing to fill.
	expect((await put(fieldsUrl(report.id), { revision: "stale", fields: {} })).status).toBe(409);
	const plain = await submit("# 普通报告");
	expect((await put(fieldsUrl(plain.id), { revision: plain.revision, fields: { a: "1" } })).status).toBe(400);
	expect(await (await put(fieldsUrl(plain.id), { revision: plain.revision, fields: {} })).json()).toMatchObject({
		fields: {},
	});
});
