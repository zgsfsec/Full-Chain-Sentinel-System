import { createReadStream } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { MitmError, mitmRawPath } from "./mitm-store.ts";
import type { TrafficCenter } from "./traffic.ts";

/** Uses the same entry gate, account and current-project checks as the console. */
export async function handleTrafficApi(
	request: IncomingMessage,
	response: ServerResponse,
	center: TrafficCenter | undefined,
	context: {
		project: () => { id: string } | null;
		projectKind?: (id: string) => "container" | "local";
		authorized: () => boolean;
		changed?: () => Promise<void>;
	},
): Promise<void> {
	response.setHeader("cache-control", "no-store");
	response.setHeader("x-content-type-options", "nosniff");
	const json = (value: unknown, status = 200) => {
		response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
		response.end(JSON.stringify(value));
	};
	try {
		if (!center) throw new MitmError("控制台未配置数据目录。", 503);
		const url = new URL(request.url ?? "/", "http://localhost");
		const projectAudit = url.pathname === "/api/projects/traffic-audit";
		const path = url.pathname.slice("/api/traffic".length);
		let body: Record<string, unknown> = {};
		if (request.method === "POST") {
			if (!request.headers["content-type"]?.startsWith("application/json"))
				throw new MitmError("请发送 JSON 请求。", 415);
			const chunks: Buffer[] = [];
			let size = 0;
			for await (const chunk of request.iterator({ destroyOnReturn: false })) {
				const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				size += bytes.length;
				if (size > 16384) throw new MitmError("请求内容过大。", 413);
				chunks.push(bytes);
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			} catch {
				throw new MitmError("JSON 格式错误。");
			}
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new MitmError("请求格式错误。");
			body = parsed as Record<string, unknown>;
		}
		const assertAccess = () => {
			if (!context.authorized()) throw new MitmError("登录已失效，请重新登录。", 401);
			if (!projectAudit && context.project()?.id !== id) throw new MitmError("当前项目已变更，请刷新页面。", 409);
		};
		const id = request.method === "POST" ? body.projectId : url.searchParams.get("projectId");
		if (typeof id !== "string" || !id) throw new MitmError("当前项目已变更，请刷新页面。", 409);
		assertAccess();
		if (context.projectKind?.(id) === "local") {
			throw new MitmError("本机执行器不支持流量审计。", 400);
		}
		if (projectAudit) {
			if (request.method !== "POST") throw new MitmError("接口不存在或请求方法错误。", 404);
			if (typeof body.enabled !== "boolean") throw new MitmError("记录开关应为布尔值。");
			const status = await center.save(id, { enabled: body.enabled });
			await context.changed?.();
			json(status);
			return;
		}
		if (request.method === "GET") {
			if (path === "/export") {
				const records = center.export(id, url.searchParams, () => {
					assertAccess();
					if (response.destroyed) throw new Error("export disconnected");
				});
				const first = await records.next();
				assertAccess();
				response.writeHead(200, {
					"content-type": "application/x-ndjson",
					"content-disposition": 'attachment; filename="traffic.jsonl"',
				});
				async function* chunks() {
					try {
						if (!first.done) yield first.value;
						yield* records;
					} finally {
						await records.return(undefined);
					}
				}
				await pipeline(Readable.from(chunks()), response);
				return;
			}
			let value: unknown;
			if (path === "" || path === "/") value = await center.status(id);
			else if (path === "/flows") value = await center.list(id, url.searchParams);
			else {
				const match = /^\/flows\/([a-zA-Z0-9_-]{1,100})(?:\/(request|response))?$/.exec(path);
				if (!match) throw new MitmError("接口不存在或请求方法错误。", 404);
				if (match[2]) {
					const file = await mitmRawPath(center.directory(id), match[1], match[2], await center.reader(id));
					assertAccess();
					response.writeHead(200, {
						"content-type": "application/octet-stream",
						"content-disposition": `attachment; filename="${match[1]}-${match[2]}.bin"`,
					});
					await pipeline(createReadStream(file), response);
					return;
				}
				value = await center.detail(id, match[1]);
			}
			assertAccess();
			json(value);
			return;
		}
		if (request.method === "POST") {
			if (path === "/config") {
				const status = await center.save(id, body);
				await context.changed?.();
				json(status);
				return;
			}
			if (path === "/clear" || path === "/flows/delete") {
				if (body.confirm !== true) throw new MitmError("请确认删除流量记录。");
				if (path === "/flows/delete" && body.ids === undefined)
					throw new MitmError("请选择 1–100 条有效流量记录。");
				json({ ok: true, deleted: await center.delete(id, path === "/clear" ? undefined : body.ids) });
				return;
			}
		}
		throw new MitmError("接口不存在或请求方法错误。", 404);
	} catch (error) {
		if (response.destroyed) return;
		if (response.headersSent) {
			response.destroy();
			return;
		}
		if (!(error instanceof MitmError)) console.error("[traffic]", error);
		json(
			{ error: error instanceof MitmError ? error.message : "流量操作失败，请检查服务日志。" },
			error instanceof MitmError ? error.status : 500,
		);
	}
}
