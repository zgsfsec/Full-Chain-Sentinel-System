import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import WebSocket from "ws";
import type { AuxiliaryModelConfig } from "../src/auxiliary-model.ts";
import { testModelConfig } from "../src/endpoint-probe.ts";
import { setServerLanguage } from "../src/i18n.ts";
import { modelsJsonPath, readProviderModelConfig, writeProviderModelConfig } from "../src/model-config.ts";
import { addLibraryEntry, updateLibraryEntry } from "../src/model-library.ts";
import type { SentinelModelCapabilities, SentinelServerMessage } from "../src/protocol.ts";
import { startSentinelServer } from "../src/server.ts";
import { modelStream } from "./model-stream-fixtures.ts";

interface RequestRecord {
	url: string;
	headers: IncomingHttpHeaders;
	body: Record<string, unknown>;
}

const APIS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"] as const;
let dir: string;
let server: Server;
let baseUrl: string;
let requests: RequestRecord[];
let respond: (response: ServerResponse) => Promise<void>;

beforeEach(async () => {
	setServerLanguage("zh");
	dir = mkdtempSync(join(tmpdir(), "sentinel-endpoint-probe-"));
	requests = [];
	respond = async (response) => {
		const result = modelStream("openai-completions", "OK");
		response.writeHead(result.status, Object.fromEntries(result.headers));
		response.end(await result.text());
	};
	server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(Buffer.from(chunk));
		requests.push({
			url: request.url ?? "",
			headers: request.headers,
			body: JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>,
		});
		await respond(response);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing server address");
	baseUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
	vi.restoreAllMocks();
	setServerLanguage("zh");
	server.closeAllConnections();
	await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	rmSync(dir, { recursive: true, force: true });
});

function configure(capabilities: SentinelModelCapabilities = {}): AuxiliaryModelConfig {
	const api = capabilities.api ?? "openai-completions";
	const entry = addLibraryEntry(dir, {
		name: "probe",
		baseUrl:
			api === "anthropic-messages" ? baseUrl : `${baseUrl}/${api === "google-generative-ai" ? "v1beta" : "v1"}`,
		apiKey: "test-key",
		modelId: "test-model",
		capabilities: { api, ...capabilities },
	});
	const config = readProviderModelConfig(dir, entry.id);
	if (!config) throw new Error("Missing model configuration");
	return { ...config, agentDir: dir, providerId: entry.id };
}

// Regression: OpenCode Go rejected SDK probes without a routing session (pi issue #9326).
test.each(["openai-completions", "openai-responses", "anthropic-messages"] as const)(
	"OpenCode Go probes through a custom provider send SDK session headers with %s",
	async (api) => {
		let config = configure({ api });
		updateLibraryEntry(dir, config.providerId, {
			name: "OpenCode Go",
			baseUrl: "https://opencode.ai/zen/go/v1",
			apiKey: "test-key",
			modelId: "test-model",
			capabilities: { api },
		});
		const saved = readProviderModelConfig(dir, config.providerId);
		if (!saved) throw new Error("Missing OpenCode model");
		config = { ...saved, agentDir: dir, providerId: config.providerId };
		const sentHeaders: Headers[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
			const headers = new Headers(init?.headers);
			sentHeaders.push(headers);
			if (!headers.get("x-opencode-session")) {
				return Response.json({ type: "MissingSessionID", message: "Missing x-opencode-session" }, { status: 400 });
			}
			return modelStream(api, "OK");
		});
		expect(await testModelConfig(config)).toMatchObject({ ok: true });
		expect(await testModelConfig(config)).toMatchObject({ ok: true });
		expect(sentHeaders).toHaveLength(2);
		for (const headers of sentHeaders) {
			expect(headers.get("x-opencode-session")).toMatch(/^[0-9a-f-]{36}$/);
			expect(headers.get("x-opencode-client")).toBe("sentinel");
		}
		expect(sentHeaders[0].get("x-opencode-session")).not.toBe(sentHeaders[1].get("x-opencode-session"));
	},
);

test.each(APIS)("tests %s with the real SDK streaming adapter and saved headers", async (api) => {
	const config = configure({ api, headers: { "X-Probe-Key": "saved-header" } });
	const source = readFileSync(modelsJsonPath(dir), "utf8");
	respond = async (response) => {
		const result = modelStream(api, "OK");
		response.writeHead(result.status, Object.fromEntries(result.headers));
		response.end(await result.text());
	};
	expect(await testModelConfig(config)).toMatchObject({ ok: true });
	expect(readFileSync(modelsJsonPath(dir), "utf8")).toBe(source);
	expect(requests).toHaveLength(1);
	const request = requests[0];
	expect(request.headers["x-probe-key"]).toBe("saved-header");
	expect(request.headers).not.toHaveProperty("x-opencode-session");
	if (api === "google-generative-ai") {
		expect(request.url).toContain("/v1beta/models/test-model:streamGenerateContent");
		expect(request.headers["x-goog-api-key"]).toBe("test-key");
		expect(request.body.generationConfig).toMatchObject({ maxOutputTokens: 64 });
	} else {
		expect(request.body.stream).toBe(true);
		expect(request.body.model).toBe("test-model");
		if (api === "anthropic-messages") {
			expect(request.url).toBe("/v1/messages?beta=true");
			expect(request.headers["x-api-key"]).toBe("test-key");
			expect(request.body.max_tokens).toBe(64);
		} else {
			expect(request.headers.authorization).toBe("Bearer test-key");
			if (api === "openai-responses") {
				expect(request.url).toBe("/v1/responses");
				expect(request.body.max_output_tokens).toBe(64);
			} else {
				expect(request.url).toBe("/v1/chat/completions");
				expect(request.body.max_tokens ?? request.body.max_completion_tokens).toBe(64);
			}
		}
	}
});

test.each(["openai-completions", "openai-responses", "anthropic-messages"] as const)(
	"native OpenCode Go providers receive a session ID with %s",
	async (api) => {
		const config: AuxiliaryModelConfig = {
			agentDir: dir,
			providerId: "opencode-go",
			baseUrl: `${baseUrl}/v1`,
			apiKey: "test-key",
			modelId: "test-model",
			capabilities: { api },
		};
		writeProviderModelConfig(dir, config.providerId, "OpenCode Go", config);
		respond = async (response) => {
			const result = modelStream(api, "OK");
			response.writeHead(200, Object.fromEntries(result.headers));
			response.end(await result.text());
		};
		expect(await testModelConfig(config)).toMatchObject({ ok: true });
		expect(requests[0].headers["x-opencode-session"]).toMatch(/^[0-9a-f-]{36}$/);
	},
);

test.each(["provider", "model"] as const)(
	"preserves configured %s session header overrides regardless of case",
	async (level) => {
		const config: AuxiliaryModelConfig = {
			agentDir: dir,
			providerId: "opencode-go",
			baseUrl: `${baseUrl}/v1`,
			apiKey: "test-key",
			modelId: "test-model",
			capabilities: {
				api: "openai-completions",
				...(level === "model" ? { headers: { "X-OpenCode-Session": "configured-session" } } : {}),
			},
		};
		writeProviderModelConfig(dir, config.providerId, "OpenCode Go", config);
		if (level === "provider") {
			const path = modelsJsonPath(dir);
			const source = JSON.parse(readFileSync(path, "utf8")) as {
				providers: Record<string, { headers?: Record<string, string> }>;
			};
			source.providers[config.providerId].headers = { "X-OpenCode-Session": "configured-session" };
			writeFileSync(path, JSON.stringify(source));
		}
		expect(await testModelConfig(config)).toMatchObject({ ok: true });
		expect(requests[0].headers["x-opencode-session"]).toBe("configured-session");
	},
);

test("honors compatibility, default thinking, output limits, and provider headers", async () => {
	const config = configure({
		maxTokens: 32,
		reasoning: true,
		defaultThinkingLevel: "high",
		thinkingLevelMap: { high: "medium" },
		compat: { maxTokensField: "max_tokens", supportsDeveloperRole: false, supportsReasoningEffort: true },
	});
	const path = modelsJsonPath(dir);
	const source = JSON.parse(readFileSync(path, "utf8")) as {
		providers: Record<string, { headers?: Record<string, string> }>;
	};
	source.providers[config.providerId].headers = { "X-Provider-Key": "provider-header" };
	writeFileSync(path, JSON.stringify(source));
	expect(await testModelConfig(config)).toMatchObject({ ok: true });
	expect(requests[0]).toMatchObject({
		headers: { "x-provider-key": "provider-header" },
		body: { max_tokens: 32, reasoning_effort: "medium", messages: [{ role: "system" }, { role: "user" }] },
	});
	expect(requests[0].body).not.toHaveProperty("max_completion_tokens");
});

test("reloads saved credentials and protocol after a model edit", async () => {
	let config = configure();
	expect(await testModelConfig(config)).toMatchObject({ ok: true });
	updateLibraryEntry(dir, config.providerId, {
		name: "updated",
		baseUrl,
		apiKey: "updated-key",
		modelId: "updated-model",
		capabilities: { api: "anthropic-messages", headers: { "X-Probe-Key": "updated-header" } },
	});
	const saved = readProviderModelConfig(dir, config.providerId);
	if (!saved) throw new Error("Missing updated model");
	config = { ...saved, agentDir: dir, providerId: config.providerId };
	respond = async (response) => {
		const result = modelStream("anthropic-messages", "OK");
		response.writeHead(200, Object.fromEntries(result.headers));
		response.end(await result.text());
	};
	expect(await testModelConfig(config)).toMatchObject({ ok: true });
	expect(requests[1]).toMatchObject({
		url: "/v1/messages?beta=true",
		headers: { "x-api-key": "updated-key", "x-probe-key": "updated-header" },
		body: { model: "updated-model" },
	});
});

test.each([401, 403, 404, 429, 503])("reports HTTP %i from the SDK without retries", async (status) => {
	const config = configure();
	respond = async (response) => {
		response.writeHead(status, { "content-type": "application/json" });
		response.end(JSON.stringify({ error: { message: "endpoint unavailable" } }));
	};
	const result = await testModelConfig(config);
	expect(result.ok).toBe(false);
	expect(result.message).toContain(String(status));
	expect(requests).toHaveLength(1);
});

test("reports a missing model from an HTTP 404 SDK error", async () => {
	const config = configure();
	respond = async (response) => {
		response.writeHead(404, { "content-type": "application/json" });
		response.end(JSON.stringify({ error: { message: "model does not exist" } }));
	};
	expect(await testModelConfig(config)).toMatchObject({ ok: false, message: "端点可达，但模型 test-model 不存在。" });
});

test.each(["json", "empty", "interrupted", "stream-error"])("rejects an HTTP 200 %s response", async (kind) => {
	const config = configure();
	respond = async (response) => {
		if (kind === "json") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ ok: true }));
			return;
		}
		response.writeHead(200, { "content-type": "text/event-stream" });
		if (kind === "empty") response.end("data: [DONE]\n\n");
		else if (kind === "stream-error") response.end('data: {"error":{"message":"stream failed"}}\n\n');
		else {
			const result = modelStream("openai-completions", "partial");
			response.end((await result.text()).replace('"finish_reason":"stop"', '"finish_reason":null'));
		}
	};
	expect(await testModelConfig(config)).toMatchObject({ ok: false });
	expect(requests).toHaveLength(1);
});

test("accepts parsed reasoning output when the probe budget is exhausted", async () => {
	const config = configure();
	respond = async (response) => {
		const result = modelStream("openai-completions", "", "length", "thinking");
		response.writeHead(200, Object.fromEntries(result.headers));
		response.end(await result.text());
	};
	expect(await testModelConfig(config)).toMatchObject({ ok: true });
});

test("cancels a stalled stream at the test deadline", async () => {
	const config = configure();
	const controller = new AbortController();
	const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
	let started: () => void = () => {};
	const ready = new Promise<void>((resolve) => {
		started = resolve;
	});
	respond = async (response) => {
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.flushHeaders();
		started();
	};
	const pending = testModelConfig(config);
	await ready;
	controller.abort(new DOMException("deadline", "TimeoutError"));
	expect(await pending).toMatchObject({ ok: false, message: expect.stringContaining("连接超时（10s）") });
	expect(timeout).toHaveBeenCalledWith(10000);
});

test("validates required configuration before calling the SDK", async () => {
	const config = configure();
	expect(await testModelConfig({ ...config, modelId: " " })).toMatchObject({ ok: false });
	expect(await testModelConfig({ ...config, baseUrl: " " })).toMatchObject({ ok: false });
	expect(requests).toHaveLength(0);
});

test("reports transport failures instead of throwing", async () => {
	const config = configure();
	respond = async (response) => {
		response.destroy();
	};
	expect(await testModelConfig(config)).toMatchObject({ ok: false, detail: expect.any(String) });
	expect(requests).toHaveLength(1);
});

test("rejects a finished stream with neither model content nor output usage", async () => {
	const config = configure();
	respond = async (response) => {
		const result = modelStream("openai-completions", "");
		response.writeHead(200, Object.fromEntries(result.headers));
		response.end((await result.text()).replace('"completion_tokens":20', '"completion_tokens":0'));
	};
	expect(await testModelConfig(config)).toMatchObject({ ok: false, detail: "Pi SDK returned no model output." });
});

test("the settings WebSocket tests a saved model through the SDK and handles missing entries", async () => {
	const config = configure({ headers: { "X-Probe-Key": "saved-header" } });
	const consoleServer = await startSentinelServer({ cwd: dir, agentDir: dir, auth: false, port: 0 });
	const socket = new WebSocket(`${consoleServer.url.replace("http://", "ws://")}/ws`);
	try {
		await new Promise<void>((resolve, reject) => {
			socket.once("open", resolve);
			socket.once("error", reject);
		});
		for (const [id, ok] of [
			[config.providerId, true],
			["missing-model", false],
		] as const) {
			const result = new Promise<SentinelServerMessage>((resolve) => {
				const onMessage = (data: WebSocket.RawData) => {
					const message = JSON.parse(String(data)) as SentinelServerMessage;
					if (message.type !== "model_test_result") return;
					socket.off("message", onMessage);
					resolve(message);
				};
				socket.on("message", onMessage);
			});
			socket.send(JSON.stringify({ type: "test_model_entry", id }));
			expect(await result).toMatchObject({ type: "model_test_result", result: { ok } });
		}
		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({ headers: { "x-probe-key": "saved-header" }, body: { stream: true } });
	} finally {
		socket.terminate();
		consoleServer.close();
		await consoleServer.environment;
	}
});
