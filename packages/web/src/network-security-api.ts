import type { IncomingMessage, ServerResponse } from "node:http";
import { networkSecurityStatus } from "./network-security.ts";
import { readNetworkChanges } from "./network-security-store.ts";
import { decideNetworkRule } from "./network-security-tool.ts";
import { resolveOwnerTarget, saveProjectNetworkSecurity } from "./projects.ts";

export async function handleNetworkSecurityApi(
	request: IncomingMessage,
	response: ServerResponse,
	agentDir: string | undefined,
	context: { project(): { id: string } | null; authorized(): boolean; changed?(): Promise<void> },
): Promise<void> {
	response.setHeader("cache-control", "no-store");
	response.setHeader("x-content-type-options", "nosniff");
	let status = 400;
	const json = (value: unknown, code = 200) => {
		response.writeHead(code, { "content-type": "application/json; charset=utf-8" });
		response.end(JSON.stringify(value));
	};
	try {
		if (!agentDir) {
			status = 503;
			throw new Error("控制台未配置数据目录");
		}
		let body: Record<string, unknown> = {};
		if (request.method === "POST") {
			if (!request.headers["content-type"]?.startsWith("application/json")) {
				status = 415;
				throw new Error("请发送 JSON 请求");
			}
			const chunks: Buffer[] = [];
			let size = 0;
			for await (const chunk of request.iterator({ destroyOnReturn: false })) {
				const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				size += bytes.length;
				if (size > 16384) {
					status = 413;
					throw new Error("请求内容过大");
				}
				chunks.push(bytes);
			}
			const raw: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("请求格式错误");
			body = raw as Record<string, unknown>;
		} else if (request.method !== "GET") {
			status = 405;
			throw new Error("只支持 GET 和 POST");
		}
		const id =
			request.method === "POST"
				? body.projectId
				: new URL(request.url ?? "/", "http://localhost").searchParams.get("projectId");
		const assertAccess = () => {
			if (!context.authorized()) {
				status = 401;
				throw new Error("登录已失效，请重新登录");
			}
			if (typeof id !== "string" || !id || context.project()?.id !== id) {
				status = 409;
				throw new Error("当前项目已变更，请刷新页面");
			}
		};
		assertAccess();
		if (typeof id !== "string") throw new Error("项目 ID 无效");
		const owner = resolveOwnerTarget(agentDir, id);
		if (!owner) throw new Error("项目不存在");
		const ownerId = owner.id;
		if (
			request.method === "GET" &&
			new URL(request.url ?? "/", "http://localhost").searchParams.get("changesOnly") === "1"
		) {
			json({ projectId: id, requests: readNetworkChanges(agentDir, ownerId) });
			return;
		}
		if (body.action !== undefined && body.action !== "approve" && body.action !== "reject")
			throw new Error("白名单操作无效");
		if (request.method === "POST" && (body.action === "approve" || body.action === "reject")) {
			if (typeof body.requestId !== "string") throw new Error("需要白名单申请 ID");
			await decideNetworkRule(agentDir, ownerId, body.requestId, body.action === "approve", assertAccess);
		}
		const result =
			request.method === "POST" && body.action === undefined
				? await saveProjectNetworkSecurity(agentDir, id, body, assertAccess)
				: await networkSecurityStatus(agentDir, owner);
		if (request.method === "POST") await context.changed?.();
		assertAccess();
		json({ ...result, projectId: id });
	} catch (error) {
		if (error instanceof Error && error.message === "白名单已变更，请刷新后重试") status = 409;
		json({ error: error instanceof Error ? error.message : "网络安全配置操作失败" }, status);
	}
}
