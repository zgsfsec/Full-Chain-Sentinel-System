import { describe, expect, it } from "vitest";
import { applyRequestOverrides, resolveRequestOverrides, withRequestOverrides } from "../src/api/request-overrides.ts";
import { streamSimple } from "../src/compat.ts";
import type { Api, Context, Model, SimpleStreamOptions } from "../src/types.ts";

function makeContext(): Context {
	return { messages: [{ role: "user", content: "Hello", timestamp: Date.now() }] };
}

function makeModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
	return {
		id: "custom-model",
		name: "Custom Model",
		api: "openai-completions",
		provider: "custom-provider",
		baseUrl: "http://127.0.0.1:9/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 16384,
		...overrides,
	};
}

/** The body the SDK client would have sent, captured before the request fails. */
async function captureBody(model: Model<Api>, options?: SimpleStreamOptions): Promise<Record<string, unknown>> {
	let body: string | undefined;
	await streamSimple(model, makeContext(), {
		apiKey: "fake-key",
		maxRetries: 0,
		...options,
		fetch: (async (_url: unknown, init?: { body?: unknown }) => {
			body = typeof init?.body === "string" ? init.body : JSON.stringify(init?.body);
			throw new Error("captured");
		}) as unknown as typeof fetch,
	})
		.result()
		.catch(() => {});
	if (body === undefined) throw new Error("Expected a request body before the request failed");
	return JSON.parse(body) as Record<string, unknown>;
}

describe("request overrides by thinking level", () => {
	it("returns the fields declared for the requested level", () => {
		const model = makeModel({ requestOverridesByThinkingLevel: { off: { enable_thinking: false } } });
		expect(resolveRequestOverrides(model, "off")).toEqual({ enable_thinking: false });
		expect(resolveRequestOverrides(model, "high")).toBeUndefined();
	});

	it("never replaces the fields pi builds itself", () => {
		const model = makeModel({
			requestOverridesByThinkingLevel: { off: { messages: [], model: "other", stream: false, top_k: 1 } },
		});
		expect(resolveRequestOverrides(model, "off")).toEqual({ top_k: 1 });
	});

	it("merges into the request body for protocols that send one", () => {
		const payload = { model: "custom-model", messages: [], thinking: { type: "disabled" } };
		const merged = applyRequestOverrides(payload, makeModel({ api: "anthropic-messages" }), { top_k: 1 });
		expect(merged).toEqual({ ...payload, top_k: 1 });
	});

	it.each(["google-generative-ai", "google-vertex"] as const)("merges into config for %s", (api) => {
		const payload = { contents: [], config: { temperature: 0.5 } };
		const merged = applyRequestOverrides(payload, makeModel({ api }), { thinkingConfig: { thinkingBudget: 0 } });
		expect(merged).toEqual({ contents: [], config: { temperature: 0.5, thinkingConfig: { thinkingBudget: 0 } } });
	});

	it("merges into additionalModelRequestFields for Bedrock", () => {
		const payload = { messages: [], additionalModelRequestFields: { thinking: { type: "enabled" } } };
		const merged = applyRequestOverrides(payload, makeModel({ api: "bedrock-converse-stream" }), {
			thinking: { type: "disabled" },
		});
		expect(merged).toEqual({ messages: [], additionalModelRequestFields: { thinking: { type: "disabled" } } });
	});

	it("creates the merge target when the payload has none", () => {
		const merged = applyRequestOverrides({ contents: [] }, makeModel({ api: "google-generative-ai" }), { top_k: 1 });
		expect(merged).toEqual({ contents: [], config: { top_k: 1 } });
	});

	it("applies overrides after the caller's own payload hook", async () => {
		const model = makeModel();
		const hook = withRequestOverrides((payload: unknown) => ({ ...(payload as object), top_k: 1 }), model, {
			enable_thinking: false,
		});
		expect(await hook({ model: "custom-model" }, model)).toEqual({
			model: "custom-model",
			top_k: 1,
			enable_thinking: false,
		});
	});

	it("keeps the original payload when the caller's hook returns nothing", async () => {
		const model = makeModel();
		const hook = withRequestOverrides(() => undefined, model, { enable_thinking: false });
		expect(await hook({ model: "custom-model" }, model)).toEqual({ model: "custom-model", enable_thinking: false });
	});

	it("sends the off fields for a model that declares no off level", async () => {
		const body = await captureBody(
			makeModel({
				reasoning: true,
				// An endpoint that cannot turn reasoning off: pi would otherwise clamp the request up.
				thinkingLevelMap: { off: null, low: "low", medium: "medium", high: "high" },
				requestOverridesByThinkingLevel: { off: { enable_thinking: false } },
			}),
			// No reasoning option is how a simple request asks for no reasoning at all.
		);
		expect(body.enable_thinking).toBe(false);
	});

	it("sends nothing extra for a level that declares no fields", async () => {
		const body = await captureBody(
			makeModel({ requestOverridesByThinkingLevel: { off: { enable_thinking: false } } }),
			{ reasoning: "high" },
		);
		expect(body.enable_thinking).toBeUndefined();
	});

	it("reaches an Anthropic-compatible endpoint", async () => {
		const body = await captureBody(
			makeModel({
				api: "anthropic-messages",
				baseUrl: "http://127.0.0.1:9",
				requestOverridesByThinkingLevel: { off: { top_k: 1 } },
			}),
		);
		expect(body.top_k).toBe(1);
	});
});
