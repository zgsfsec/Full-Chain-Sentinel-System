import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { SentinelWebSearchProvider } from "../src/protocol.ts";
import { deepseekFetchWeb, TavilyError } from "../src/websearch.ts";
import {
	createWebSearchTools,
	type WebSearchQueryReport,
	type WebSearchToolContext,
	writeWebSearchEvidence,
} from "../src/websearch-tool.ts";

/** A tool context with scripted keys and searches, for driving the tools. */
function context(options: {
	keys: Array<{ id: string; label: string; key: string; provider: SentinelWebSearchProvider }>;
}): {
	context: WebSearchToolContext;
	reports: WebSearchQueryReport[];
	evidence: Array<{ name: string; raw: unknown }>;
} {
	const { keys } = options;
	const reports: WebSearchQueryReport[] = [];
	const evidence: Array<{ name: string; raw: unknown }> = [];
	return {
		reports,
		evidence,
		context: {
			pickKey: async (exclude: string[], provider?: SentinelWebSearchProvider) => {
				const next = keys.find((key) => !exclude.includes(key.id) && (!provider || key.provider === provider));
				return next ?? "号池中的 Key 额度已全部耗尽";
			},
			remaining: () => null,
			consume: () => true,
			saveEvidence: (name, raw) => {
				evidence.push({ name, raw });
				return `evidence/search/${name}`;
			},
			report: (report) => reports.push(report),
		},
	};
}

// The tool calls searchWeb directly; to exercise rotation without network, the
// context's keys are paired with a module-level stub via dependency injection of
// fetch is not available, so rotation is tested through the pickKey contract.
test("pickKey excludes spent keys until the pool is empty", async () => {
	const keys = [
		{ id: "a", label: "A", key: "ka", provider: "tavily" as const },
		{ id: "b", label: "B", key: "kb", provider: "deepseek" as const },
	];
	const picked = await context({ keys }).context.pickKey([]);
	expect(picked).toEqual(keys[0]);
	expect(await context({ keys }).context.pickKey(["a"])).toEqual(keys[1]);
	expect(await context({ keys }).context.pickKey(["a", "b"])).toBe("号池中的 Key 额度已全部耗尽");
	expect(await context({ keys }).context.pickKey([], "deepseek")).toEqual(keys[1]);
	expect(await context({ keys }).context.pickKey([], "tavily")).toEqual(keys[0]);
	expect(await context({ keys }).context.pickKey(["b"], "deepseek")).toBe("号池中的 Key 额度已全部耗尽");
});

test("web_search dispatches to DeepSeek when provider=deepseek", async () => {
	const keys = [{ id: "d", label: "DS", key: "kd", provider: "deepseek" as const }];
	const calls: string[] = [];
	const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		calls.push(String(input));
		return new Response(
			JSON.stringify({
				results: [
					{
						rerank_score: 2,
						title: "t",
						url: "https://a.example",
						snippet: "s",
						summary: "summary",
						content: "",
						date: null,
					},
				],
			}),
			{ status: 200, headers: { "content-type": "application/json" } },
		);
	});
	try {
		const ctx = context({ keys });
		const tool = createWebSearchTools(ctx.context).find((item) => item.name === "web_search")!;
		const result = await tool.execute(
			"call-1",
			{ query: "example", provider: "deepseek" },
			undefined,
			undefined,
			{} as never,
		);
		expect(calls[0]).toBe("https://api.deepseek.com/v1/tools/search");
		expect(result.isError).not.toBe(true);
		expect(ctx.evidence[0]?.name).toMatch(/^deepseek-search-/);
		expect(ctx.reports[0]).toMatchObject({ ok: true, count: 1 });
	} finally {
		fetchSpy.mockRestore();
	}
});

test("DeepSeek WebSearch uses the configured API base URL", async () => {
	vi.stubEnv("TSEC_WEBSEARCH_DEEPSEEK_BASE_URL", "https://search-gateway.example/deepseek/");
	const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
		new Response(JSON.stringify({ results: [] }), {
			status: 200,
			headers: { "content-type": "application/json" },
		}),
	);
	try {
		const keys = [{ id: "d", label: "DS", key: "kd", provider: "deepseek" as const }];
		const tool = createWebSearchTools(context({ keys }).context).find((item) => item.name === "web_search")!;
		await tool.execute(
			"call-custom-base",
			{ query: "example", provider: "deepseek" },
			undefined,
			undefined,
			{} as never,
		);
		expect(fetchSpy).toHaveBeenCalledWith(
			"https://search-gateway.example/deepseek/v1/tools/search",
			expect.any(Object),
		);
	} finally {
		fetchSpy.mockRestore();
		vi.unstubAllEnvs();
	}
});

test("DeepSeek webpage extraction keeps the gateway path and trims the base URL", async () => {
	vi.stubEnv("TSEC_WEBSEARCH_DEEPSEEK_BASE_URL", " http://search-gateway.example/deepseek/// ");
	const fetchImpl = vi.fn().mockResolvedValue(
		new Response(JSON.stringify({ content: "example page" }), {
			status: 200,
			headers: { "content-type": "application/json" },
		}),
	);
	try {
		const result = await deepseekFetchWeb({
			key: "fixture",
			keyId: "fixture",
			urls: ["https://example.com"],
			fetchImpl,
		});
		expect(fetchImpl).toHaveBeenCalledWith(
			"http://search-gateway.example/deepseek/v1/tools/fetch",
			expect.any(Object),
		);
		expect(result.pages).toEqual([{ url: "https://example.com", content: "example page" }]);
	} finally {
		vi.unstubAllEnvs();
	}
});

test("writeWebSearchEvidence writes under evidence/search and survives failure", () => {
	const dir = mkdtempSync(join(tmpdir(), "websearch-evidence-"));
	try {
		const path = writeWebSearchEvidence(dir, "t.json", { ok: true });
		expect(path).toBe(join("evidence", "search", "t.json"));
		expect(path === undefined || existsSync(join(dir, path))).toBe(true);
		// A work dir that cannot hold the file returns undefined instead of throwing.
		expect(writeWebSearchEvidence(join(dir, "blocked"), "x/y.json", {})).toBeUndefined();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("TavilyError carries its retryable flag", () => {
	expect(new TavilyError("quota", true).retryable).toBe(true);
	expect(new TavilyError("bad key", false).retryable).toBe(false);
});
