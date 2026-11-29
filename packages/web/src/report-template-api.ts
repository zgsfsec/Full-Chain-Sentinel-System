import type { IncomingMessage, ServerResponse } from "node:http";
import { ReportTemplateStore } from "./report-templates.ts";
import type { ReportTemplateKind, ReportTemplateList } from "./report-types.ts";

async function readJsonBody(
	request: IncomingMessage,
	json: (body: unknown, status?: number) => void,
): Promise<Record<string, unknown> | undefined> {
	if (!request.headers["content-type"]?.startsWith("application/json")) {
		json({ error: "请发送 JSON 请求。" }, 415);
		return undefined;
	}
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request.iterator({ destroyOnReturn: false })) {
		const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		size += bytes.length;
		if (size > 400 * 1024) {
			json({ error: "请求内容过大。" }, 413);
			return undefined;
		}
		chunks.push(bytes);
	}
	try {
		const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
		return parsed as Record<string, unknown>;
	} catch {
		json({ error: "JSON 格式错误。" }, 400);
		return undefined;
	}
}

/**
 * One handler for both kinds of template: a Markdown template says what a
 * Markdown report contains, an HTML template what an HTML report contains and
 * how it looks. They are listed and edited apart, under paths of their own, and
 * nothing is chosen here: a conversation or an engine names a template itself.
 */
async function handleTemplateApi(
	request: IncomingMessage,
	response: ServerResponse,
	agentDir: string,
	authorized: () => boolean,
	kind: ReportTemplateKind,
): Promise<void> {
	const json = (body: unknown, status = 200) => {
		response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
		response.end(JSON.stringify(body));
	};
	const prefix = kind === "html" ? "/api/reports/html-templates" : "/api/reports/templates";
	const url = new URL(request.url ?? "/", "http://localhost");
	const parts = url.pathname.slice(prefix.length).split("/").filter(Boolean);
	let body: Record<string, unknown> = {};
	if (request.method !== "GET") {
		const parsed = await readJsonBody(request, json);
		if (!parsed) return;
		body = parsed;
	}
	if (!authorized()) {
		json({ error: "登录或授权已失效，请刷新页面。" }, 401);
		return;
	}
	const store = new ReportTemplateStore(agentDir);
	const get = (id: string) => (kind === "html" ? store.getHtml(id) : store.get(id));
	const notFound = kind === "html" ? "HTML 模板不存在或已删除。" : "模板不存在或已删除。";
	try {
		if (parts.length === 0 && request.method === "GET") {
			json({ items: store.list(kind) } satisfies ReportTemplateList);
			return;
		}
		if ((parts.length === 0 && request.method === "POST") || (parts.length === 1 && request.method === "PUT")) {
			const name = body.name;
			const text = kind === "html" ? body.html : body.markdown;
			if (typeof name !== "string" || typeof text !== "string") {
				json({ error: kind === "html" ? "请提供模板名称和 HTML 正文。" : "请提供模板名称和 Markdown 正文。" }, 400);
				return;
			}
			if (request.method === "POST") {
				try {
					json(
						kind === "html" ? store.createHtml(name, text, body.sections, body.fields) : store.create(name, text),
						201,
					);
				} catch (error) {
					json({ error: error instanceof Error ? error.message : String(error) }, 400);
				}
				return;
			}
			if (typeof body.revision !== "string") {
				json({ error: "请提供模板原始版本。" }, 400);
				return;
			}
			// A built-in template can be copied, not changed.
			if (get(parts[0])?.builtin) {
				json({ error: "内置模板不能修改，请复制后编辑。" }, 400);
				return;
			}
			try {
				const updated =
					kind === "html"
						? store.updateHtml(parts[0], body.revision, name, text, body.sections, body.fields)
						: store.update(parts[0], body.revision, name, text);
				if (!updated) {
					json({ error: "模板已被修改或删除。请复制草稿，重新打开模板后合并修改。" }, 409);
					return;
				}
				json(updated);
			} catch (error) {
				json({ error: error instanceof Error ? error.message : String(error) }, 400);
			}
			return;
		}
		if (parts.length === 1) {
			const template = get(parts[0]);
			if (!template) {
				json({ error: notFound }, 404);
				return;
			}
			if (request.method === "GET") {
				json(template);
				return;
			}
			if (request.method === "DELETE") {
				if (template.builtin) {
					json({ error: "内置模板不能删除。" }, 400);
					return;
				}
				json({ ok: store.delete(template.id) });
				return;
			}
		}
		json({ error: "没有这个模板接口或请求方法不支持。" }, 405);
	} finally {
		store.close();
	}
}

/** Routed under /api/reports so the normal login and consent gates apply. */
export function handleReportTemplateApi(
	request: IncomingMessage,
	response: ServerResponse,
	agentDir: string,
	authorized: () => boolean,
): Promise<void> {
	return handleTemplateApi(request, response, agentDir, authorized, "markdown");
}

/** Routed under /api/reports so the normal login and consent gates apply. */
export function handleHtmlReportTemplateApi(
	request: IncomingMessage,
	response: ServerResponse,
	agentDir: string,
	authorized: () => boolean,
): Promise<void> {
	return handleTemplateApi(request, response, agentDir, authorized, "html");
}
