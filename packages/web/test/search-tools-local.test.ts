import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as sdk from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test, vi } from "vitest";
import { SentinelRuntime, type SentinelRuntimeHooks } from "../src/sentinel-session.ts";
import * as subagent from "../src/subagent.ts";
import { writeTestModel } from "./model-fixtures.ts";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

function runtimeHooks(): SentinelRuntimeHooks {
	return {
		onSessionEvent: vi.fn(),
		onStateChange: vi.fn(),
		onSubagentEvent: vi.fn(),
		onNotifyStatus: vi.fn(),
		onVulnChange: vi.fn(),
		onAssetChange: vi.fn(),
		onSessionRenamed: vi.fn(),
		onVulnSubmitted: vi.fn(),
		onGateDecision: vi.fn(),
		onPocChange: vi.fn(),
		onPocSourceChange: vi.fn(),
		onApiModelChange: vi.fn(),
		onDroidChange: vi.fn(),
		onIosChange: vi.fn(),
		onSupervisorState: vi.fn(),
		onSupervisorEpisode: vi.fn(),
		onSupervisorLog: vi.fn(),
		onSupervisorAdvice: vi.fn(),
	};
}

test("a local executor mounts POC tools and web search tools once an enabled key exists", async () => {
	const root = mkdtempSync(join(tmpdir(), "sentinel-search-tools-local-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "work");
	mkdirSync(cwd);
	writeTestModel(root, { baseUrl: "http://127.0.0.1:9/v1", apiKey: "fixture", modelId: "fixture" });
	const project = { id: "p-local", name: "Local", container: "", executorKind: "local" as const, cwd };
	writeFileSync(
		join(root, "projects.json"),
		JSON.stringify({
			projects: [{ ...project, executorId: "local", workDir: cwd, createdAt: new Date().toISOString() }],
		}),
	);

	const created = vi.spyOn(sdk, "createAgentSession");
	const spawn = vi.spyOn(subagent, "createSubagentTool");
	const runtime = new SentinelRuntime({
		cwd,
		agentDir: root,
		activeProject: project,
		hooks: runtimeHooks(),
	});
	cleanups.push(() => runtime.dispose());
	await runtime.init();

	const initialMain = await created.mock.results[0]!.value;
	expect(initialMain.session.getActiveToolNames()).toEqual(expect.arrayContaining(["poc_search", "poc_read"]));
	expect(initialMain.session.getActiveToolNames()).not.toContain("web_search");

	// Saving an enabled key needs no probe and mounts web search even if fetch fails.
	const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
	const view = await runtime.saveWebSearchKey({ label: "主账号", key: "tvly-fixture-key", enabled: true });
	expect(fetchSpy).not.toHaveBeenCalled();
	expect(view.usable).toBe(1);
	expect(view.keys[0]).toMatchObject({
		label: "主账号",
		provider: "tavily",
		enabled: true,
		hasKey: true,
		verified: false,
	});
	expect(view.keys[0]?.status.at).toBeNull();

	const combined = await runtime.saveWebSearchKey({
		label: "DeepSeek",
		provider: "deepseek",
		key: "sk-fixture-key",
		enabled: true,
	});
	expect(combined.usable).toBe(2);
	expect(combined.keys.map((key) => [key.label, key.provider])).toEqual([
		["主账号", "tavily"],
		["DeepSeek", "deepseek"],
	]);
	const deepseekKey = combined.keys.find((key) => key.provider === "deepseek")!;
	fetchSpy.mockResolvedValue(
		new Response(
			JSON.stringify({
				is_available: true,
				balance_infos: [
					{
						currency: "CNY",
						total_balance: "63.39",
						granted_balance: "0.00",
						topped_up_balance: "63.39",
					},
				],
			}),
			{ status: 200, headers: { "content-type": "application/json" } },
		),
	);
	const probe = await runtime.testWebSearchKey(deepseekKey.id, undefined, "deepseek");
	expect(probe.ok).toBe(true);
	expect(probe.message).toContain("63.39 CNY");
	expect(runtime.getWebSearchConfig().keys.find((key) => key.id === deepseekKey.id)?.status.quota).toContain(
		"余额 63.39 CNY",
	);

	const rebuiltMain = await created.mock.results.at(-1)!.value;
	expect(rebuiltMain.session.getActiveToolNames()).toEqual(
		expect.arrayContaining(["poc_search", "poc_read", "web_search", "web_extract"]),
	);

	const worker = await runtime.acquireMemberSession({
		project,
		appendPrompt: "local worker",
		presetId: null,
		taskTitle: "local task",
		engineId: "engine-1",
		memberId: "member-1",
		memberRole: "executor",
		gateMode: "auto",
		memberSessionId: null,
		reopen: false,
		memberTools: [],
		onFinding: () => {},
	});
	cleanups.push(() => worker.release());
	expect(worker.session.getActiveToolNames()).toEqual(
		expect.arrayContaining(["poc_search", "poc_read", "web_search", "web_extract"]),
	);

	const subagentTools = (spawn.mock.calls.at(-1)?.[0]?.extraTools ?? []).map((tool) => tool.name);
	expect(subagentTools).toEqual(expect.arrayContaining(["poc_search", "poc_read", "web_search", "web_extract"]));
});

test("DeepSeek balance checks use the configured API base URL", async () => {
	const root = mkdtempSync(join(tmpdir(), "sentinel-search-base-url-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "work");
	mkdirSync(cwd);
	writeTestModel(root, { baseUrl: "http://127.0.0.1:9/v1", apiKey: "fixture", modelId: "fixture" });
	const project = { id: "p-base-url", name: "Base URL", container: "", executorKind: "local" as const, cwd };
	writeFileSync(
		join(root, "projects.json"),
		JSON.stringify({
			projects: [{ ...project, executorId: "local", workDir: cwd, createdAt: new Date().toISOString() }],
		}),
	);
	vi.stubEnv("TSEC_WEBSEARCH_DEEPSEEK_BASE_URL", "https://search-gateway.example/deepseek");
	const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
		new Response(JSON.stringify({ is_available: true, balance_infos: [] }), {
			status: 200,
			headers: { "content-type": "application/json" },
		}),
	);
	const runtime = new SentinelRuntime({ cwd, agentDir: root, activeProject: project, hooks: runtimeHooks() });
	cleanups.push(() => runtime.dispose());
	try {
		await runtime.init();
		const key = await runtime.saveWebSearchKey({
			label: "DeepSeek",
			provider: "deepseek",
			key: "sk-fixture-key",
			enabled: true,
		});
		await runtime.testWebSearchKey(key.keys[0]!.id, undefined, "deepseek");
		expect(fetchSpy).toHaveBeenCalledWith("https://search-gateway.example/deepseek/user/balance", expect.any(Object));
	} finally {
		vi.unstubAllEnvs();
	}
});
