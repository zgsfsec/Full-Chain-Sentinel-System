/** HTTP endpoints for per-project container security watch, modeled on traffic-api.ts. */
import type { IncomingMessage, ServerResponse } from "node:http";
import { ContainerSecurityError, type ContainerSecurityManager } from "./container-security.ts";
import { resolveOwnerTarget } from "./projects.ts";

export async function handleContainerSecurityApi(
	request: IncomingMessage,
	response: ServerResponse,
	manager: ContainerSecurityManager | undefined,
	context: { project: () => { id: string } | null; authorized: () => boolean },
	agentDir?: string,
): Promise<void> {
	response.setHeader("cache-control", "no-store");
	response.setHeader("x-content-type-options", "nosniff");
	const json = (value: unknown, status = 200) => {
		response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
		response.end(JSON.stringify(value));
	};
	try {
		if (!manager) throw new ContainerSecurityError("控制台未配置数据目录。", 503);
		const url = new URL(request.url ?? "/", "http://localhost");
		const path = url.pathname.slice("/api/container-security".length);
		let body: Record<string, unknown> = {};
		if (request.method === "POST") {
			if (!request.headers["content-type"]?.startsWith("application/json")) {
				throw new ContainerSecurityError("请发送 JSON 请求。", 415);
			}
			const chunks: Buffer[] = [];
			let size = 0;
			for await (const chunk of request.iterator({ destroyOnReturn: false })) {
				const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				size += bytes.length;
				if (size > 16384) throw new ContainerSecurityError("请求内容过大。", 413);
				chunks.push(bytes);
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			} catch {
				throw new ContainerSecurityError("JSON 格式错误。");
			}
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				throw new ContainerSecurityError("请求格式错误。");
			}
			body = parsed as Record<string, unknown>;
		} else if (request.method !== "GET") {
			throw new ContainerSecurityError("只支持 GET 和 POST。", 405);
		}
		const id = request.method === "POST" ? body.projectId : url.searchParams.get("projectId");
		const assertAccess = () => {
			if (!context.authorized()) throw new ContainerSecurityError("登录已失效，请重新登录。", 401);
			if (typeof id !== "string" || !id || context.project()?.id !== id) {
				throw new ContainerSecurityError("当前项目已变更，请刷新页面。", 409);
			}
		};
		assertAccess();
		if (typeof id !== "string") throw new ContainerSecurityError("项目 ID 无效。");
		// Container security watches the executor environment; a project id maps to its owner.
		const ownerId = agentDir ? (resolveOwnerTarget(agentDir, id)?.id ?? id) : id;
		// Manager results name the owner id; the page asked about this project, so the
		// top-level projectId and every alert's projectId answer with the request id.
		const normalizeProjectId = (value: unknown): unknown => {
			if (!value || typeof value !== "object" || Array.isArray(value)) return value;
			const record = value as Record<string, unknown>;
			const hasProjectId = "projectId" in record;
			const alerts = Array.isArray(record.alerts) ? record.alerts : undefined;
			if (!hasProjectId && !alerts) return value;
			const next: Record<string, unknown> = { ...record };
			if (hasProjectId) next.projectId = id;
			if (alerts) {
				next.alerts = alerts.map((alert) => {
					if (!alert || typeof alert !== "object" || Array.isArray(alert)) return alert;
					const entry = alert as Record<string, unknown>;
					return "projectId" in entry ? { ...entry, projectId: id } : entry;
				});
			}
			return next;
		};

		if (request.method === "GET") {
			let value: unknown;
			if (path === "" || path === "/") value = await manager.status(ownerId);
			else if (path === "/processes") value = await manager.listProcesses(ownerId);
			else if (path === "/alerts") value = await manager.listAlerts(ownerId);
			else if (path === "/inspections") value = await manager.listInspections(ownerId);
			else throw new ContainerSecurityError("接口不存在或请求方法错误。", 404);
			assertAccess();
			json(normalizeProjectId(value));
			return;
		}

		let value: unknown;
		if (path === "" || path === "/") {
			value = await manager.saveConfig(ownerId, body);
		} else if (path === "/scan") {
			if (body.slow !== undefined && typeof body.slow !== "boolean") {
				throw new ContainerSecurityError("slow 参数应为布尔值。");
			}
			value = await manager.triggerScan(ownerId, body.slow === true);
		} else if (path === "/evidence") {
			value = await manager.requestEvidence(ownerId, body.processes as { hostPid: number; start: number }[]);
		} else if (path === "/kill") {
			value = await manager.killProcess(ownerId, {
				hostPid: body.hostPid as number,
				start: body.start as number,
				signal: body.signal as "KILL" | "TERM" | undefined,
			});
		} else if (path === "/alerts/ack") {
			value = manager.acknowledgeAlerts(ownerId, {
				alertId: typeof body.alertId === "string" ? body.alertId : undefined,
				all: body.all === true,
			});
		} else if (path === "/judge") {
			value = await manager.judgeNow(ownerId, {
				alertId: typeof body.alertId === "string" ? body.alertId : undefined,
				hostPid: typeof body.hostPid === "number" ? body.hostPid : undefined,
				start: typeof body.start === "number" ? body.start : undefined,
			});
		} else if (path === "/inspect") {
			value = await manager.inspectNow(ownerId);
		} else {
			throw new ContainerSecurityError("接口不存在或请求方法错误。", 404);
		}
		assertAccess();
		json(normalizeProjectId(value));
	} catch (error) {
		const status = error instanceof ContainerSecurityError ? error.status : 400;
		json({ error: error instanceof Error ? error.message : "容器安全监控操作失败。" }, status);
	}
}
