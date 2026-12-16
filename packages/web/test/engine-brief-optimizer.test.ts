import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { handleEngineBriefApi } from "../src/engine-brief-api.ts";
import {
	BRIEF_OPTIMIZER_MAX_CHARS,
	BRIEF_OPTIMIZER_PROMPT,
	buildBriefOptimizerInput,
	optimizeEngineBrief,
} from "../src/engine-brief-optimizer.ts";
import { addLibraryEntry, setLibraryRole } from "../src/model-library.ts";
import { modelStream } from "./model-stream-fixtures.ts";

interface RequestRecord {
	url: string;
	body: Record<string, unknown>;
}

let dir: string;
let emptyDir: string;
let currentAgentDir: string | undefined;
let allowed = true;
let modelServer: Server;
let apiServer: Server;
let modelBaseUrl = "";
let apiBaseUrl = "";
let requests: RequestRecord[];
let respond: () => Response;
const cleanups: Array<() => void> = [];

function configure(targetDir: string): string {
	return addLibraryEntry(targetDir, {
		name: "test",
		baseUrl: `${modelBaseUrl}/v1`,
		apiKey: "test-key",
		modelId: "test-model",
		capabilities: { api: "openai-completions", contextWindow: 128000, maxTokens: 8192 },
	}).id;
}

async function listen(server: Server): Promise<string> {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing server address");
	return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
	server.closeAllConnections();
	await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "sentinel-brief-optimizer-"));
	emptyDir = mkdtempSync(join(tmpdir(), "sentinel-brief-empty-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	cleanups.push(() => rmSync(emptyDir, { recursive: true, force: true }));
	currentAgentDir = dir;
	allowed = true;
	requests = [];
	respond = () => modelStream("openai-completions", "目标：整理接口文档并列出缺失的鉴权说明。");
	modelServer = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(Buffer.from(chunk));
		requests.push({
			url: request.url ?? "",
			body: JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>,
		});
		const result = respond();
		response.writeHead(result.status, Object.fromEntries(result.headers));
		response.end(await result.text());
	});
	modelBaseUrl = await listen(modelServer);
	apiServer = createServer((request, response) => {
		void handleEngineBriefApi(request, response, { agentDir: currentAgentDir, authorized: () => allowed });
	});
	apiBaseUrl = await listen(apiServer);
});

afterEach(async () => {
	await close(apiServer);
	await close(modelServer);
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

describe("task brief optimizer", () => {
	test("asks the commander model for a goal-oriented brief and strips a code fence", async () => {
		expect(BRIEF_OPTIMIZER_PROMPT).toContain("总目标（Goal）");
		expect(BRIEF_OPTIMIZER_PROMPT).toContain("穷尽式");
		expect(BRIEF_OPTIMIZER_PROMPT).toContain("穷尽所有可能");
		// How hard the team tries is theirs to control and written without hedging;
		// how much the target yields is not, so a count is kept when the operator
		// set one and never made up.
		expect(BRIEF_OPTIMIZER_PROMPT).toContain("操作员没给，写「全部」，不得替操作员编一个数字");
		expect(BRIEF_OPTIMIZER_PROMPT).toContain("200 个经独立验证的高危及以上漏洞");
		expect(BRIEF_OPTIMIZER_PROMPT).toContain("不得把总目标降级");
		expect(BRIEF_OPTIMIZER_PROMPT).toContain("（假设：…）");
		expect(BRIEF_OPTIMIZER_PROMPT).toContain("验收标准");
		expect(BRIEF_OPTIMIZER_PROMPT).toContain("不加列表、括号附注、假设或解释");
		expect(BRIEF_OPTIMIZER_PROMPT).toContain("总目标中禁止出现任何弱化、对冲、协商措辞");
		// Not stopping is tied to a completion the coordinator can reach and check,
		// and what cannot be continued is reported the way the coordinator's own
		// rules require: listed as unfinished, never passed off as done.
		expect(BRIEF_OPTIMIZER_PROMPT).toContain("可逐项核对的完成条件");
		expect(BRIEF_OPTIMIZER_PROMPT).toContain("完成前不得停止");
		expect(BRIEF_OPTIMIZER_PROMPT).toContain("未达成即未完成，不得提前收尾");
		expect(BRIEF_OPTIMIZER_PROMPT).toContain("列出不等于完成");
		expect(BRIEF_OPTIMIZER_PROMPT).toContain("第一条必须原样复述总目标的完成条件");
		expect(BRIEF_OPTIMIZER_PROMPT).not.toContain("近乎不可能完成");
		expect(BRIEF_OPTIMIZER_PROMPT).not.toContain("未达成前不得停止");
		expect(buildBriefOptimizerInput("对 example.com 进行深度渗透测试")).toContain("对 example.com 进行深度渗透测试");
		setLibraryRole(dir, "commander", configure(dir));
		respond = () =>
			modelStream(
				"openai-completions",
				"```markdown\n目标：对 example.com 进行深度渗透测试，产出可复现的漏洞验证证据。\n```",
			);
		const result = await optimizeEngineBrief(dir, "  对 example.com 进行深度渗透测试  ");
		expect(result).toBe("目标：对 example.com 进行深度渗透测试，产出可复现的漏洞验证证据。");
		expect(requests).toHaveLength(1);
		const body = requests[0]?.body;
		expect(body?.model).toBe("test-model");
		const messages = body?.messages as Array<{ role: string; content: string }>;
		expect(messages[0]).toMatchObject({ role: "system" });
		expect(messages[0]?.content).toContain("（假设：…）");
		expect(messages[1]?.content).toContain("对 example.com 进行深度渗透测试");
	});

	test("refuses an empty or oversized brief and a missing commander model before calling", async () => {
		await expect(optimizeEngineBrief(dir, "   ")).rejects.toMatchObject({
			status: 400,
			message: "请填写任务说明",
		});
		await expect(optimizeEngineBrief(dir, "x".repeat(BRIEF_OPTIMIZER_MAX_CHARS + 1))).rejects.toMatchObject({
			status: 400,
		});
		await expect(optimizeEngineBrief(dir, "对 example.com 进行深度渗透测试")).rejects.toMatchObject({
			status: 409,
			message: expect.stringContaining("协调者模型未配置"),
		});
		expect(requests).toHaveLength(0);
	});

	test("reports a model reply with no text as a failure", async () => {
		setLibraryRole(dir, "commander", configure(dir));
		respond = () => modelStream("openai-completions", "   ");
		await expect(optimizeEngineBrief(dir, "整理接口文档")).rejects.toMatchObject({
			status: 502,
			message: "任务说明优化失败：模型没有返回内容",
		});
	});
});

describe("optimize-brief HTTP route", () => {
	const url = () => `${apiBaseUrl}/api/engines/optimize-brief`;
	const post = (body: string, contentType = "application/json") =>
		fetch(url(), { method: "POST", headers: { "content-type": contentType }, body });

	test("returns the optimized preview without changing anything", async () => {
		setLibraryRole(dir, "commander", configure(dir));
		respond = () =>
			modelStream("openai-completions", "目标：对 example.com 进行深度渗透测试，产出可复现的漏洞验证证据。");
		const response = await post(JSON.stringify({ brief: "对 example.com 进行深度渗透测试" }));
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(response.headers.get("x-content-type-options")).toBe("nosniff");
		expect(await response.json()).toEqual({
			brief: "目标：对 example.com 进行深度渗透测试，产出可复现的漏洞验证证据。",
		});
		expect(requests).toHaveLength(1);
	});

	test("validates method, content type, body and access", async () => {
		const get = await fetch(url());
		expect(get.status).toBe(405);
		expect(get.headers.get("allow")).toBe("POST");
		expect(await get.json()).toEqual({ error: "只支持 POST 请求" });

		const wrongType = await post(JSON.stringify({ brief: "整理接口文档" }), "text/plain");
		expect(wrongType.status).toBe(415);
		expect(await wrongType.json()).toEqual({ error: "请发送 JSON 请求。" });

		const malformed = await post("{");
		expect(malformed.status).toBe(400);
		expect(await malformed.json()).toEqual({ error: "JSON 格式错误。" });

		const notObject = await post("[]");
		expect(notObject.status).toBe(400);
		expect(await notObject.json()).toEqual({ error: "请求格式错误。" });

		const missing = await post(JSON.stringify({ brief: 1 }));
		expect(missing.status).toBe(400);
		expect(await missing.json()).toEqual({ error: "请填写任务说明" });

		const blank = await post(JSON.stringify({ brief: "  " }));
		expect(blank.status).toBe(400);
		expect(await blank.json()).toEqual({ error: "请填写任务说明" });

		const long = await post(JSON.stringify({ brief: "x".repeat(BRIEF_OPTIMIZER_MAX_CHARS + 1) }));
		expect(long.status).toBe(400);
		expect(await long.json()).toEqual({ error: `任务说明不能超过 ${BRIEF_OPTIMIZER_MAX_CHARS} 字` });

		const huge = await post(JSON.stringify({ brief: "x".repeat(17 * 1024) }));
		expect(huge.status).toBe(413);
		expect(await huge.json()).toEqual({ error: "请求内容过大。" });

		allowed = false;
		const unauthorized = await post(JSON.stringify({ brief: "整理接口文档" }));
		expect(unauthorized.status).toBe(401);
		expect(await unauthorized.json()).toEqual({ error: "未登录" });
		allowed = true;

		currentAgentDir = undefined;
		const noDir = await post(JSON.stringify({ brief: "整理接口文档" }));
		expect(noDir.status).toBe(503);
		expect(await noDir.json()).toEqual({ error: "未配置配置目录，无法使用工程模式" });

		currentAgentDir = emptyDir;
		const noModel = await post(JSON.stringify({ brief: "整理接口文档" }));
		expect(noModel.status).toBe(409);
		expect(await noModel.json()).toEqual({
			error: "协调者模型未配置：请先在「设置 → 模型 → 工程角色分配」给「协调者」选择模型（或让它跟随主模型）",
		});
		expect(requests).toHaveLength(0);
	});
});
