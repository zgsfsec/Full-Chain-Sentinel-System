/**
 * `POST /api/engines/optimize-brief`: rewrite a swarm team's task brief for
 * preview. The operation is stateless — it creates no engine and changes
 * nothing stored; the browser replaces its own textarea only after the
 * operator confirms the preview.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { BRIEF_OPTIMIZER_TIMEOUT_MS, BriefOptimizeError, optimizeEngineBrief } from "./engine-brief-optimizer.ts";
import { t } from "./i18n.ts";

const MAX_BODY_BYTES = 16 * 1024;

export async function handleEngineBriefApi(
	request: IncomingMessage,
	response: ServerResponse,
	context: { agentDir: string | undefined; authorized: () => boolean },
): Promise<void> {
	response.setHeader("cache-control", "no-store");
	response.setHeader("x-content-type-options", "nosniff");
	const json = (value: unknown, status = 200): void => {
		response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
		response.end(JSON.stringify(value));
	};
	try {
		if (!context.authorized()) throw new BriefOptimizeError(t("未登录"), 401);
		if (!context.agentDir) throw new BriefOptimizeError(t("未配置配置目录，无法使用工程模式"), 503);
		if (request.method !== "POST") {
			response.setHeader("allow", "POST");
			throw new BriefOptimizeError(t("只支持 POST 请求"), 405);
		}
		if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
			throw new BriefOptimizeError(t("请发送 JSON 请求。"), 415);
		}
		const chunks: Buffer[] = [];
		let size = 0;
		for await (const chunk of request.iterator({ destroyOnReturn: false })) {
			const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			size += bytes.length;
			if (size > MAX_BODY_BYTES) throw new BriefOptimizeError(t("请求内容过大。"), 413);
			chunks.push(bytes);
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		} catch {
			throw new BriefOptimizeError(t("JSON 格式错误。"), 400);
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new BriefOptimizeError(t("请求格式错误。"), 400);
		}
		const rawBrief = (parsed as Record<string, unknown>).brief;
		if (typeof rawBrief !== "string") throw new BriefOptimizeError(t("请填写任务说明"), 400);
		const optimized = await optimizeEngineBrief(
			context.agentDir,
			rawBrief,
			AbortSignal.timeout(BRIEF_OPTIMIZER_TIMEOUT_MS),
		);
		if (!context.authorized()) throw new BriefOptimizeError(t("未登录"), 401);
		json({ brief: optimized });
	} catch (error) {
		const status = error instanceof BriefOptimizeError ? error.status : 502;
		if (!response.destroyed) {
			json({ error: error instanceof Error ? error.message : t("任务说明优化失败") }, status);
		}
	}
}
