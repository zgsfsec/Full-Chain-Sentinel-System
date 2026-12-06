import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { modelsJsonPath, readProviderModelConfig } from "../src/model-config.ts";
import { addLibraryEntry, libraryView, updateLibraryEntry } from "../src/model-library.ts";
import type { SentinelModelCapabilities } from "../src/protocol.ts";
import {
	EMPTY_MODEL_THINKING,
	OFF_REQUEST_FIELD_EXAMPLES,
	offRequestFieldsError,
	offRequestFieldsText,
	parseOffRequestFields,
	requestOverridesOf,
} from "../webui/src/components/model-thinking-draft.ts";

let dir = "";
const input = { name: "Relay", baseUrl: "http://127.0.0.1:9/v1", apiKey: "", modelId: "relay-model" };

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "sentinel-request-overrides-"));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("saves declared off fields into models.json and exposes them to the console", () => {
	const capabilities: SentinelModelCapabilities = {
		reasoning: true,
		requestOverridesByThinkingLevel: { off: { enable_thinking: false }, high: { top_k: 40 } },
	};
	const entry = addLibraryEntry(dir, { ...input, capabilities });
	const written = JSON.parse(readFileSync(modelsJsonPath(dir), "utf-8")) as {
		providers: Record<string, { models: Array<Record<string, unknown>> }>;
	};
	expect(written.providers[entry.id].models[0].requestOverridesByThinkingLevel).toEqual({
		off: { enable_thinking: false },
		high: { top_k: 40 },
	});
	expect(readProviderModelConfig(dir, entry.id)?.capabilities?.requestOverridesByThinkingLevel).toEqual({
		off: { enable_thinking: false },
		high: { top_k: 40 },
	});
	expect(libraryView(dir).entries[0].requestOverridesByThinkingLevel).toEqual({
		off: { enable_thinking: false },
		high: { top_k: 40 },
	});
});

test("clears previously saved fields when the console sends null", () => {
	const entry = addLibraryEntry(dir, {
		...input,
		capabilities: { reasoning: true, requestOverridesByThinkingLevel: { off: { enable_thinking: false } } },
	});
	updateLibraryEntry(dir, entry.id, {
		...input,
		capabilities: { reasoning: true, requestOverridesByThinkingLevel: null },
	});
	expect(readProviderModelConfig(dir, entry.id)?.capabilities?.requestOverridesByThinkingLevel).toBeUndefined();
	expect(libraryView(dir).entries[0].requestOverridesByThinkingLevel).toBeUndefined();
});

test.each([
	{ raw: { off: { messages: [] } }, message: /cannot be overridden: messages/ },
	{ raw: { off: { stream: false } }, message: /cannot be overridden: stream/ },
	{ raw: { ultra: { top_k: 1 } }, message: /Unknown thinking level: ultra/ },
	{ raw: { off: "none" }, message: /must be an object/ },
])("rejects $message before writing configuration", ({ raw, message }) => {
	const entry = addLibraryEntry(dir, input);
	const before = readFileSync(modelsJsonPath(dir), "utf-8");
	expect(() =>
		updateLibraryEntry(dir, entry.id, {
			...input,
			capabilities: {
				reasoning: true,
				requestOverridesByThinkingLevel: raw,
			} as unknown as SentinelModelCapabilities,
		}),
	).toThrow(message);
	expect(readFileSync(modelsJsonPath(dir), "utf-8")).toBe(before);
});

test("turns typed JSON into the off entry and keeps other levels", () => {
	const draft = {
		...EMPTY_MODEL_THINKING,
		requestOverridesByThinkingLevel: { off: { enable_thinking: false }, high: { top_k: 40 } },
		offRequestFields: '{\n  "thinking": { "type": "disabled" }\n}',
	};
	expect(parseOffRequestFields(draft.offRequestFields)).toEqual({ fields: { thinking: { type: "disabled" } } });
	expect(requestOverridesOf(draft, { thinking: { type: "disabled" } })).toEqual({
		high: { top_k: 40 },
		off: { thinking: { type: "disabled" } },
	});
	expect(requestOverridesOf({ ...draft, offRequestFields: "" }, undefined)).toEqual({ high: { top_k: 40 } });
	expect(requestOverridesOf({ ...EMPTY_MODEL_THINKING }, undefined)).toBeNull();
});

test("reads saved off fields back into the JSON box", () => {
	expect(offRequestFieldsText({ off: { enable_thinking: false } })).toBe('{\n  "enable_thinking": false\n}');
	expect(offRequestFieldsText(undefined)).toBe("");
	expect(offRequestFieldsText({ off: {} })).toBe("");
	expect(offRequestFieldsText({ high: { top_k: 40 } })).toBe("");
});

test("reports why typed fields cannot be sent", () => {
	expect(offRequestFieldsError(parseOffRequestFields(""))).toBeNull();
	expect(offRequestFieldsError(parseOffRequestFields('{"enable_thinking": false}'))).toBeNull();
	expect(offRequestFieldsError(parseOffRequestFields("{oops"))).toContain("不是合法的 JSON");
	expect(offRequestFieldsError(parseOffRequestFields("[1]"))).toContain("必须是 JSON 对象");
	expect(offRequestFieldsError(parseOffRequestFields('{"messages": [], "tools": []}'))).toContain("messages、tools");
});

test("offers one off example per protocol family and none of them override pi's own fields", () => {
	expect(OFF_REQUEST_FIELD_EXAMPLES.length).toBeGreaterThanOrEqual(4);
	for (const example of OFF_REQUEST_FIELD_EXAMPLES) {
		expect(parseOffRequestFields(JSON.stringify(example.fields))).toEqual({ fields: example.fields });
	}
});
