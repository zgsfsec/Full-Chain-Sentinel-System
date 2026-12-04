import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
	ANSWER_TIMEOUT_MS,
	askGuard,
	GuardError,
	readJsonObject,
	resolveGuardModel,
} from "../src/container-security-decision.ts";
import { addLibraryEntry, setLibraryRole } from "../src/model-library.ts";
import { modelStream } from "./model-stream-fixtures.ts";

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "sentinel-guard-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

/** A model endpoint that answers every chat completion with `reply`, and keeps what it was asked. */
async function replyServer(
	reply: string,
	finishReason = "stop",
): Promise<{
	baseUrl: string;
	requests: { path: string; body: Record<string, unknown> }[];
	close: () => Promise<void>;
}> {
	const requests: { path: string; body: Record<string, unknown> }[] = [];
	const server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(Buffer.from(chunk));
		requests.push({
			path: request.url ?? "",
			body: JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>,
		});
		const result = modelStream("openai-completions", reply, finishReason);
		response.writeHead(result.status, Object.fromEntries(result.headers));
		response.end(await result.text());
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing server address");
	return {
		baseUrl: `http://127.0.0.1:${address.port}`,
		requests,
		close: async () => {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

function addModel(name: string, baseUrl: string, modelId: string): string {
	return addLibraryEntry(dir, {
		name,
		baseUrl,
		apiKey: "test-key",
		modelId,
		capabilities: { api: "openai-completions", contextWindow: 128000, maxTokens: 8000 },
	}).id;
}

test("the JSON object in a model's answer, wherever in its text it put it", () => {
	expect(readJsonObject('{"label":"expected"}')).toEqual({ label: "expected" });
	expect(readJsonObject('结论如下：\n```json\n{"label":"noise","hackback":0}\n```')).toEqual({
		label: "noise",
		hackback: 0,
	});
	// What is inside is for the caller to check: a string where a score belongs is read, not repaired.
	expect(readJsonObject('{"scores":{"p01":0.1,"p02":"x"}}')).toEqual({ scores: { p01: 0.1, p02: "x" } });
	// Nothing to read is an error, never an empty verdict.
	for (const text of ["", "I cannot tell.", "[1,2,3]", "{not json}", "{"]) {
		expect(() => readJsonObject(text)).toThrow(GuardError);
		expect(() => readJsonObject(text)).toThrow("容器守护模型没有按要求回答一个 JSON 对象。");
	}
});

test("a question that is not answered in time is named as such", async () => {
	const question = { system: "s", input: "i", maxTokens: 10 };
	expect(await askGuard(async () => '{"ok":true}', question)).toBe('{"ok":true}');
	// The caller gets the deadline signal.
	let seen: AbortSignal | undefined;
	await askGuard(async (_question, { signal }) => {
		seen = signal;
		return "ok";
	}, question);
	expect(seen).toBeInstanceOf(AbortSignal);

	const hanging = async (_question: unknown, { signal }: { signal: AbortSignal }) =>
		new Promise<string>((_resolve, reject) => {
			signal.addEventListener("abort", () => {
				reject(signal.reason);
			});
		});
	// The deadline is the module's; the test shortens it.
	await expect(askGuard(hanging as never, question, 20)).rejects.toThrow("容器守护模型没有在规定时间内回答。");
	await expect(askGuard(hanging as never, question, 20)).rejects.toBeInstanceOf(GuardError);
	// Any other failure is the caller's own, unchanged.
	await expect(
		askGuard(async () => {
			throw new Error("模型调用失败：quota");
		}, question),
	).rejects.toThrow("模型调用失败：quota");
	expect(ANSWER_TIMEOUT_MS).toBe(90_000);
});

test("the model behind the guard role: none until the role has one, then named by its entry and model", async () => {
	// The role follows the main model by default, and there is none yet.
	expect(resolveGuardModel(dir)).toBeNull();

	const endpoint = await replyServer('{"label":"expected","hackback":0.02,"behaviour":0.02}');
	// The first model of a library becomes the main model, so the role follows it.
	const id = addModel("Guardian", `${endpoint.baseUrl}/v1`, "guard-model");
	expect(resolveGuardModel(dir)).toEqual({
		ident: `${id}/guard-model`,
		label: "guard-model（跟随主模型）",
		ask: expect.any(Function),
	});
	setLibraryRole(dir, "guard", id);
	expect(resolveGuardModel(dir)).toMatchObject({ ident: `${id}/guard-model`, label: "Guardian guard-model" });
	// Pointed at the role itself, it stays when the main model is cleared.
	setLibraryRole(dir, "main", null);
	expect(resolveGuardModel(dir)?.label).toBe("Guardian guard-model");
	await endpoint.close();
});

test("a model that spent its output budget on thinking is named as such", async () => {
	// The output stopped at its budget before any text came out.
	const endpoint = await replyServer("", "length");
	setLibraryRole(dir, "guard", addModel("Guardian", `${endpoint.baseUrl}/v1`, "guard-model"));
	const guard = resolveGuardModel(dir);
	if (!guard) throw new Error("Missing guard model");
	await expect(
		guard.ask({ system: "s", input: "i", maxTokens: 8000 }, { signal: new AbortController().signal }),
	).rejects.toThrow("把输出额度都用在思考上");
	await endpoint.close();
});

test("asks the model once, in JSON mode, without deliberation, within the output budget it was given", async () => {
	const endpoint = await replyServer('{"label":"expected","hackback":0.02,"behaviour":0.02}');
	setLibraryRole(dir, "guard", addModel("Guardian", `${endpoint.baseUrl}/v1`, "guard-model"));
	const guard = resolveGuardModel(dir);
	if (!guard) throw new Error("Missing guard model");
	const answer = await guard.ask(
		{ system: "What is asked", input: "The account", maxTokens: 900 },
		{ signal: new AbortController().signal },
	);
	expect(answer).toBe('{"label":"expected","hackback":0.02,"behaviour":0.02}');
	expect(endpoint.requests).toHaveLength(1);
	expect(endpoint.requests[0]?.path).toBe("/v1/chat/completions");
	expect(endpoint.requests[0]?.body).toMatchObject({
		model: "guard-model",
		response_format: { type: "json_object" },
		messages: [
			{ role: "system", content: "What is asked" },
			{ role: "user", content: "The account" },
		],
	});
	// The budget is the question's, not the model's; the field is the provider's.
	expect(endpoint.requests[0]?.body.max_tokens ?? endpoint.requests[0]?.body.max_completion_tokens).toBe(900);
	// A classifier wants the answer, not the deliberation.
	expect(endpoint.requests[0]?.body).not.toHaveProperty("reasoning_effort");
	expect(endpoint.requests[0]?.body).not.toHaveProperty("enable_thinking");
	await endpoint.close();
});
