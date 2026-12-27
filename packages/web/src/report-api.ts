import type { IncomingMessage, ServerResponse } from "node:http";
import { buildReportBundle } from "./report-bundle.ts";
import { portableReportMarkdown, validateReportEdit } from "./report-content.ts";
import { mergeOperatorFields } from "./report-fields.ts";
import { missingReportSections } from "./report-html-template.ts";
import { handleHtmlReportTemplateApi, handleReportTemplateApi } from "./report-template-api.ts";
import type { ReportSource } from "./report-types.ts";
import type { ReportStore } from "./reports.ts";

function json(response: ServerResponse, body: unknown, status = 200): void {
	response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
	response.end(JSON.stringify(body));
}

/** Reads a JSON request body of at most the size an edited report may take. */
async function readBody(request: IncomingMessage): Promise<{ body: unknown } | { error: string; status: number }> {
	if (!request.headers["content-type"]?.startsWith("application/json"))
		return { error: "请发送 JSON 请求。", status: 415 };
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request.iterator({ destroyOnReturn: false })) {
		const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		size += bytes.length;
		// A 1 MB Markdown body may use six-byte JSON escapes for control characters.
		if (size > 6 * 1024 * 1024 + 4096) return { error: "请求内容过大。", status: 413 };
		chunks.push(bytes);
	}
	try {
		return { body: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
	} catch {
		return { error: "JSON 格式错误。", status: 400 };
	}
}

/** The server applies its normal gate, session and consent checks before routing here. */
export async function handleReportApi(
	request: IncomingMessage,
	response: ServerResponse,
	store: ReportStore,
	projectExists: (id: string) => boolean,
	authorized: () => boolean = () => true,
): Promise<void> {
	try {
		const url = new URL(request.url ?? "/", "http://localhost");
		if (url.pathname === "/api/reports/templates" || url.pathname.startsWith("/api/reports/templates/")) {
			await handleReportTemplateApi(request, response, store.agentDir, authorized);
			return;
		}
		if (url.pathname === "/api/reports/html-templates" || url.pathname.startsWith("/api/reports/html-templates/")) {
			await handleHtmlReportTemplateApi(request, response, store.agentDir, authorized);
			return;
		}
		const projectId = url.searchParams.get("projectId") ?? "";
		if (!projectId || !projectExists(projectId)) {
			json(response, { error: "请选择一个存在的项目。" }, 409);
			return;
		}
		const parts = url.pathname.slice("/api/reports".length).split("/").filter(Boolean);
		if (parts.length === 0 && request.method === "GET") {
			const source = url.searchParams.get("source") ?? "";
			if (source && !["session", "goal", "engine"].includes(source)) {
				json(response, { error: "报告来源无效。" }, 400);
				return;
			}
			const page = Number(url.searchParams.get("page") ?? 1);
			if (!Number.isSafeInteger(page) || page < 1) {
				json(response, { error: "页码无效。" }, 400);
				return;
			}
			json(
				response,
				store.list(projectId, {
					search: (url.searchParams.get("search") ?? "").slice(0, 200),
					source: source ? (source as ReportSource) : undefined,
					page,
				}),
			);
			return;
		}
		if (parts.length === 1 && parts[0] === "delete") {
			if (request.method !== "POST") {
				json(response, { error: "请求方法不支持。" }, 405);
				return;
			}
			const read = await readBody(request);
			if ("error" in read) {
				json(response, { error: read.error }, read.status);
				return;
			}
			if (!authorized()) {
				json(response, { error: "登录或授权已失效，请刷新页面。" }, 401);
				return;
			}
			if (!projectExists(projectId)) {
				json(response, { error: "项目已删除，无法删除报告。" }, 409);
				return;
			}
			const body = read.body;
			const ids = body && typeof body === "object" && "ids" in body && Array.isArray(body.ids) ? body.ids : null;
			if (
				!ids ||
				ids.length < 1 ||
				ids.length > 200 ||
				!ids.every((item): item is string => typeof item === "string" && /^[0-9a-f-]{36}$/i.test(item))
			) {
				json(response, { error: "请选择 1 至 200 份要删除的报告。" }, 400);
				return;
			}
			json(response, { ok: true, deleted: store.deleteMany(projectId, ids) });
			return;
		}
		const id = parts[0] ?? "";
		if (!/^[0-9a-f-]{36}$/i.test(id)) {
			json(response, { error: "报告不存在。" }, 404);
			return;
		}
		const report = store.get(projectId, id);
		if (!report) {
			json(response, { error: "报告不存在或已删除。" }, 404);
			return;
		}
		if (parts.length === 1 && request.method === "PUT") {
			const read = await readBody(request);
			if ("error" in read) {
				json(response, { error: read.error }, read.status);
				return;
			}
			if (!authorized()) {
				json(response, { error: "登录或授权已失效，请刷新页面。" }, 401);
				return;
			}
			if (!projectExists(projectId)) {
				json(response, { error: "项目已删除，无法保存报告。" }, 409);
				return;
			}
			const body = read.body;
			if (
				!body ||
				typeof body !== "object" ||
				!("title" in body) ||
				typeof body.title !== "string" ||
				!("markdown" in body) ||
				typeof body.markdown !== "string" ||
				!("revision" in body) ||
				typeof body.revision !== "string"
			) {
				json(response, { error: "请提供报告标题、Markdown 正文和原始版本。" }, 400);
				return;
			}
			try {
				validateReportEdit(report, body.title, body.markdown);
				// The chapters an HTML report's template places are what the page is laid out on: an edit may not drop one.
				if (report.htmlTemplate) {
					const missing = missingReportSections(report.htmlTemplate.sections, body.markdown);
					if (missing.length > 0)
						throw new Error(`修改后报告缺少模板要求的章节：${missing.join("、")}。请保留这些二级标题。`);
				}
			} catch (error) {
				json(response, { error: error instanceof Error ? error.message : String(error) }, 400);
				return;
			}
			const updated = store.updateText(projectId, id, body.revision, body.title.trim(), body.markdown);
			if (!updated) {
				json(response, { error: "报告已被修改或删除。请复制当前草稿，取消编辑并刷新后再合并修改。" }, 409);
				return;
			}
			json(response, updated);
			return;
		}
		// The operator fills in the HTML template's operator fields here; an agent's
		// own fields are part of the report as it was reported and stay as they are.
		if (parts.length === 2 && parts[1] === "fields" && request.method === "PUT") {
			const read = await readBody(request);
			if ("error" in read) {
				json(response, { error: read.error }, read.status);
				return;
			}
			if (!authorized()) {
				json(response, { error: "登录或授权已失效，请刷新页面。" }, 401);
				return;
			}
			if (!projectExists(projectId)) {
				json(response, { error: "项目已删除，无法保存报告。" }, 409);
				return;
			}
			const body = read.body;
			if (
				!body ||
				typeof body !== "object" ||
				!("revision" in body) ||
				typeof body.revision !== "string" ||
				!("fields" in body) ||
				typeof body.fields !== "object" ||
				body.fields === null ||
				Array.isArray(body.fields)
			) {
				json(response, { error: "请提供报告信息（fields）和原始版本。" }, 400);
				return;
			}
			const merged = mergeOperatorFields(report.htmlTemplate, report.fields, body.fields);
			if (merged.error) {
				json(response, { error: merged.error }, 400);
				return;
			}
			const updated = store.updateFields(projectId, id, body.revision, merged.fields);
			if (!updated) {
				json(response, { error: "报告已被修改或删除。请刷新后再填写。" }, 409);
				return;
			}
			json(response, updated);
			return;
		}
		if (parts.length === 1 && request.method === "DELETE") {
			if (!request.headers["content-type"]?.startsWith("application/json")) {
				json(response, { error: "删除请求必须使用 JSON 格式。" }, 415);
				return;
			}
			json(response, { ok: store.delete(projectId, id) });
			return;
		}
		if (request.method !== "GET") {
			json(response, { error: "请求方法不支持。" }, 405);
			return;
		}
		if (parts.length === 1) {
			json(response, report);
			return;
		}
		if (parts.length === 3 && parts[1] === "images") {
			const image = store.image(projectId, id, parts[2]);
			if (!image) {
				json(response, { error: "报告图片不存在。" }, 404);
				return;
			}
			response.writeHead(200, {
				"content-type": image.mimeType,
				"content-length": image.data.length,
				"cache-control": "private, no-store",
				"x-content-type-options": "nosniff",
				"content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
			});
			response.end(image.data);
			return;
		}
		if (parts.length === 2 && parts[1] === "download") {
			const filename = report.title.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").slice(0, 100) || "report";
			const zipped = url.searchParams.get("format") !== "md";
			const body = zipped
				? await buildReportBundle(store, report)
				: Buffer.from(portableReportMarkdown(report), "utf8");
			if (!authorized() || !projectExists(projectId)) {
				json(response, { error: "登录、授权或项目已失效，请刷新页面。" }, 409);
				return;
			}
			response.writeHead(200, {
				"content-type": zipped ? "application/zip" : "text/markdown; charset=utf-8",
				"content-length": body.length,
				"content-disposition": `attachment; filename="report.${zipped ? "zip" : "md"}"; filename*=UTF-8''${encodeURIComponent(`${filename}.${zipped ? "zip" : "md"}`)}`,
				"cache-control": "no-store",
				"x-content-type-options": "nosniff",
			});
			response.end(body);
			return;
		}
		json(response, { error: "没有这个报告接口。" }, 404);
	} catch (error) {
		if (response.destroyed) return;
		json(response, { error: error instanceof Error ? error.message : String(error) }, 500);
	}
}
