/**
 * 设置 → 网络工具的三条路由。
 *
 * 全部在当前项目的工作容器里执行：容器没在运行时，hosts 仍然可以保存（下次启动
 * 时写进去），而四个测试没有容器就什么都测不了，直接拒绝。
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import {
	applyContainerHosts,
	parseHostEntries,
	readContainerHosts,
	readProjectHostEntries,
	saveProjectHostEntries,
} from "./container-hosts.ts";
import { runDocker } from "./docker.ts";
import { t } from "./i18n.ts";
import { planNetworkTool, runNetworkTool } from "./network-tools.ts";
import type { ContainerHostsView, NetworkToolRunInput } from "./network-tools-types.ts";
import { listProjects, resolveOwnerTarget } from "./projects.ts";

/** A body is a list of hosts lines or one tool request; anything larger is a mistake. */
const MAX_BODY_BYTES = 64 * 1024;

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
	if (!request.headers["content-type"]?.startsWith("application/json")) {
		throw Object.assign(new Error("请发送 JSON 请求"), { status: 415 });
	}
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request.iterator({ destroyOnReturn: false })) {
		const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		size += bytes.length;
		if (size > MAX_BODY_BYTES) throw Object.assign(new Error("请求内容过大"), { status: 413 });
		chunks.push(bytes);
	}
	const raw: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw Object.assign(new Error("请求格式错误"), { status: 400 });
	}
	return raw as Record<string, unknown>;
}

function fail(message: string, status: number): Error {
	return Object.assign(new Error(message), { status });
}

async function containerRunning(container: string): Promise<boolean> {
	const state = await runDocker(["inspect", "-f", "{{.State.Running}}", container], { timeoutMs: 15000 });
	return state.code === 0 && state.stdout.trim() === "true";
}

export async function handleNetworkToolsApi(
	request: IncomingMessage,
	response: ServerResponse,
	path: string,
	agentDir: string | undefined,
	context: { project(): { id: string } | null; authorized(): boolean },
): Promise<void> {
	response.setHeader("cache-control", "no-store");
	response.setHeader("x-content-type-options", "nosniff");
	const json = (value: unknown, code = 200): void => {
		response.writeHead(code, { "content-type": "application/json; charset=utf-8" });
		response.end(JSON.stringify(value));
	};
	let status = 400;
	try {
		if (!agentDir) {
			status = 503;
			throw new Error("控制台未配置数据目录");
		}
		const isHosts = path === "/api/network-tools/hosts";
		const isRun = path === "/api/network-tools/run";
		if (!isHosts && !isRun) {
			status = 404;
			throw new Error("没有这个网络工具接口");
		}
		let body: Record<string, unknown> = {};
		if (request.method === "POST") {
			try {
				body = await readJsonBody(request);
			} catch (error) {
				status = (error as { status?: number }).status ?? 400;
				throw error;
			}
		} else if (request.method !== "GET" || !isHosts) {
			status = 405;
			throw new Error("只支持 GET 和 POST");
		}
		const id =
			request.method === "POST"
				? body.projectId
				: new URL(request.url ?? "/", "http://localhost").searchParams.get("projectId");
		if (!context.authorized()) {
			status = 401;
			throw new Error("登录已失效，请重新登录");
		}
		if (typeof id !== "string" || !id || context.project()?.id !== id) {
			status = 409;
			throw new Error("当前项目已变更，请刷新页面");
		}
		const project = listProjects(agentDir).projects.find((entry) => entry.id === id);
		if (!project) {
			status = 404;
			throw new Error("项目不存在");
		}
		// Hosts entries belong to the container environment: projects sharing one
		// executor share /etc/hosts, while the response still names the request project.
		const ownerId = resolveOwnerTarget(agentDir, id)?.id ?? id;
		const running = await containerRunning(project.container);

		if (isRun) {
			if (!running) throw fail(t("项目容器未运行，请先在项目页启动容器"), 409);
			const input: NetworkToolRunInput = {
				projectId: id,
				tool: typeof body.tool === "string" ? body.tool : "",
				target: typeof body.target === "string" ? body.target : "",
				count: typeof body.count === "number" ? body.count : undefined,
				method: typeof body.method === "string" ? body.method : undefined,
				recordType: typeof body.recordType === "string" ? body.recordType : undefined,
				server: typeof body.server === "string" ? body.server : undefined,
			};
			// A refused input never reaches the container: it is answered as a bad
			// request, not as a test that happened to fail.
			const plan = planNetworkTool(input);
			if ("error" in plan) throw fail(plan.error, 400);
			json(await runNetworkTool(project.container, input));
			return;
		}

		if (request.method === "POST") {
			const parsed = parseHostEntries(body.entries);
			if ("error" in parsed) throw fail(parsed.error, 400);
			// Saved first: a container that is down now gets the entries the next time
			// it starts, which is what the operator expects from a saved setting.
			saveProjectHostEntries(agentDir, ownerId, parsed.entries);
			if (running) {
				const applied = await applyContainerHosts(project.container, parsed.entries);
				if (!applied.ok) {
					status = 500;
					throw new Error(t("写入容器里的 /etc/hosts 失败：{error}", { error: applied.error }));
				}
			}
		}
		const view: ContainerHostsView = {
			projectId: id,
			container: project.container,
			running,
			entries: readProjectHostEntries(agentDir, ownerId),
			content: null,
		};
		if (running) {
			const read = await readContainerHosts(project.container);
			if (!read.ok) {
				status = 500;
				throw new Error(t("读取容器里的 /etc/hosts 失败：{error}", { error: read.error }));
			}
			view.content = read.content;
		}
		json(view);
	} catch (error) {
		const explicit = (error as { status?: number }).status;
		json({ error: error instanceof Error ? error.message : "网络工具操作失败" }, explicit ?? status);
	}
}
