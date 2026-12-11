/**
 * Operator-configured tools on an engineering run.
 *
 * Asset mapping and web search reach a conversation only when the operator has
 * switched them on and verified a key. A worker follows the same switches and
 * the same configuration, so a doctrine that says "map the scope with Quake" is
 * something the worker can actually do, and the queries it makes are logged
 * under the task that made them. The commander holds no such tool, and is told
 * where they are.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import * as sdk from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { emptyAssetConfig, writeAssetConfig } from "../src/asset-config.ts";
import * as assetPlatforms from "../src/asset-platforms.ts";
import { AssetStore, assetsDbPath } from "../src/asset-store.ts";
import { ASSET_TOOL_NAME_LIST } from "../src/asset-tool.ts";
import { buildCommanderBrief } from "../src/engine.ts";
import { defaultPermissions, writePermissionsConfig } from "../src/permissions.ts";
import type { SentinelEngine } from "../src/protocol.ts";
import { SentinelRuntime, type SentinelRuntimeHooks, type TaskSessionOptions } from "../src/sentinel-session.ts";
import * as subagent from "../src/subagent.ts";
import * as websearch from "../src/websearch.ts";
import { WEBSEARCH_CONFIG_VERSION, writeWebSearchConfig } from "../src/websearch-config.ts";
import { WebSearchStore, websearchDbPath } from "../src/websearch-store.ts";
import { writeTestModel } from "./model-fixtures.ts";

const TASK_LABEL = "工程任务「测绘」";
const WEB_TOOL_NAMES = ["web_search", "web_extract"];

let root: string;
let cwd: string;
let runtime: SentinelRuntime;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "task-operator-tools-"));
	cwd = join(root, "work");
	mkdirSync(cwd);
	writeTestModel(root, { baseUrl: "http://127.0.0.1:1/v1", apiKey: "test", modelId: "test" });
	const hooks: SentinelRuntimeHooks = {
		onSessionEvent: () => {},
		onStateChange: () => {},
		onSubagentEvent: () => {},
		onNotifyStatus: () => {},
		onVulnChange: () => {},
		onAssetChange: () => {},
		onSessionRenamed: () => {},
		onVulnSubmitted: () => {},
		onGateDecision: () => {},
		onPocChange: () => {},
		onPocSourceChange: () => {},
		onApiModelChange: () => {},
		onDroidChange: () => {},
		onIosChange: () => {},
		onSupervisorState: () => {},
		onSupervisorEpisode: () => {},
		onSupervisorLog: () => {},
		onSupervisorAdvice: () => {},
	};
	runtime = new SentinelRuntime({
		cwd,
		agentDir: root,
		activeProject: { id: "p1", name: "Project", container: "test", cwd },
		hooks,
	});
});

afterEach(() => {
	runtime.dispose();
	vi.restoreAllMocks();
	rmSync(root, { recursive: true, force: true });
});

function taskOptions(): TaskSessionOptions {
	return {
		project: { id: "p1", name: "Project", container: "test", cwd },
		appendPrompt: "worker",
		presetId: null,
		taskTitle: "测绘",
		engineId: "e1",
		taskId: "t1",
		gateMode: "auto",
		taskSessionId: null,
		reopen: false,
		goalPort: {
			current: () => undefined,
			submitted: () => 0,
			progress: () => {},
			complete: () => {},
			blocked: () => ({ streak: 0, accepted: false }),
		},
		onFinding: () => {},
	};
}

/** Quake verified; FOFA switched on but never verified; Hunter off. */
function configureMapping(): void {
	const config = emptyAssetConfig();
	config.platforms.quake = {
		enabled: true,
		key: "quake-key",
		baseUrl: "",
		status: { at: 1_700_000_000_000, ok: true },
	};
	config.platforms.fofa = { enabled: true, key: "fofa-key", baseUrl: "", status: { at: null, ok: true } };
	writeAssetConfig(root, config);
}

function configureWebSearch(): void {
	writeWebSearchConfig(root, {
		version: WEBSEARCH_CONFIG_VERSION,
		sessionQueryLimit: 0,
		keys: [
			{
				id: "tvk-test",
				label: "test",
				key: "tvly-test",
				enabled: true,
				status: { at: 1_700_000_000_000, ok: true },
			},
		],
	});
}

/** The tool lists a task session and its sub-agents were built with. */
async function mountedTools(): Promise<{ worker: string[]; subagent: string[] }> {
	const spawn = vi.spyOn(subagent, "createSubagentTool");
	const worker = await runtime.acquireTaskSession(taskOptions());
	try {
		return {
			worker: worker.session.getActiveToolNames(),
			subagent: (spawn.mock.calls.at(-1)?.[0].extraTools ?? []).map((tool) => tool.name),
		};
	} finally {
		worker.release();
	}
}

test("a task session mounts the mapping platforms and the web search the operator has verified", async () => {
	configureMapping();
	configureWebSearch();

	const { worker, subagent } = await mountedTools();

	expect(worker).toEqual(expect.arrayContaining(["quake_search", ...WEB_TOOL_NAMES]));
	// An enabled platform that was never verified still contributes no tool.
	expect(worker).not.toContain("fofa_search");
	expect(worker).not.toContain("hunter_search");
	// A sub-agent of the task works under the same switches.
	expect(subagent).toEqual(expect.arrayContaining(["quake_search", ...WEB_TOOL_NAMES]));
});

test("the permission switches take both away from a task session and its sub-agents", async () => {
	configureMapping();
	configureWebSearch();
	const config = defaultPermissions();
	writePermissionsConfig(root, { ...config, main: { ...config.main, asset_read: false, web_search: false } });

	const { worker, subagent } = await mountedTools();

	expect(worker.filter((name) => ASSET_TOOL_NAME_LIST.includes(name))).toEqual([]);
	expect(worker.filter((name) => WEB_TOOL_NAMES.includes(name))).toEqual([]);
	expect(subagent.filter((name) => ASSET_TOOL_NAME_LIST.includes(name) || WEB_TOOL_NAMES.includes(name))).toEqual([]);
});

test("a query made from a task session is logged under the task, not as the main agent", async () => {
	configureMapping();
	configureWebSearch();
	vi.spyOn(assetPlatforms, "searchAssets").mockResolvedValue({
		platform: "quake",
		query: 'domain:"example.com"',
		page: 1,
		size: 10,
		total: 1,
		records: [],
		raw: {},
		latencyMs: 1,
	});
	vi.spyOn(websearch, "searchWeb").mockResolvedValue({
		query: "example.com",
		results: [],
		raw: {},
		latencyMs: 1,
		keyId: "tvk-test",
	});
	// The pool's remaining credit is read from Tavily before a key is picked.
	const internals = runtime as unknown as { refreshWebUsageCache(): Promise<void> };
	vi.spyOn(internals, "refreshWebUsageCache").mockResolvedValue();
	// The session exposes tool names only; the runnable tools are what it was built with.
	const created = vi.spyOn(sdk, "createAgentSession");

	const worker = await runtime.acquireTaskSession(taskOptions());
	try {
		const tools = created.mock.calls.at(-1)?.[0]?.customTools ?? [];
		const run = async (name: string, params: Record<string, unknown>): Promise<AgentToolResult | undefined> => {
			const tool = tools.find((candidate) => candidate.name === name);
			return tool?.execute(`call-${name}`, params, undefined, undefined, {} as never) as Promise<
				AgentToolResult | undefined
			>;
		};
		expect((await run("quake_search", { query: 'domain:"example.com"' }))?.isError).not.toBe(true);
		expect((await run("web_search", { query: "example.com" }))?.isError).not.toBe(true);
	} finally {
		worker.release();
	}

	const assets = new AssetStore(assetsDbPath(root));
	try {
		expect(assets.list("p1").items.map((row) => [row.platform, row.source])).toEqual([["quake", TASK_LABEL]]);
	} finally {
		assets.close();
	}
	const web = new WebSearchStore(websearchDbPath(root));
	try {
		expect(web.list("p1").items.map((row) => row.source)).toEqual([TASK_LABEL]);
	} finally {
		web.close();
	}
});

test("the commander is told that mapping and web search are the worker's to run", () => {
	const engine: SentinelEngine = {
		id: "engine-1",
		projectId: "p1",
		projectName: "P1",
		name: "工程",
		status: "running",
		pauseNote: null,
		targets: [{ target: "example.com" }],
		doctrines: [],
		presetIds: [],
		presetOptional: true,
		limits: { concurrency: 1, roundLimit: 3, tokenLimit: null, timeLimitMin: null, maxRetries: 1 },
		gateMode: "auto",
		capabilities: { droid: false, ios: false, credentials: false },
		supervision: null,
		syncWorkLinks: false,
		createdAt: 1,
		startedAt: 1,
		endedAt: null,
		schedule: null,
		report: null,
		reportVersions: [],
		tasks: [],
	};

	// It holds none of these tools itself, so a doctrine naming Quake must end in a task.
	const brief = buildCommanderBrief(engine, [], [], "initial", { bash: false, read: false });
	expect(brief).toContain("在执行 Agent 手里，你自己没有这些工具");
	expect(brief).toContain("quake_search");
	expect(brief).toContain("web_search");
});
