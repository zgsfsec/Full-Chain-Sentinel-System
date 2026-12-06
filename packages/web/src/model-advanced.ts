import { ProviderCompatSchema } from "@earendil-works/pi-ai/providers/compat-schema";
import { ThinkingLevelMapSchema } from "@earendil-works/pi-ai/providers/model-schema";
import { Compile } from "typebox/compile";
import type { SentinelModelCapabilities, SentinelRequestOverridesByThinkingLevel } from "./protocol.ts";

const thinkingMapValidator = Compile(ThinkingLevelMapSchema);
const compatValidator = Compile(ProviderCompatSchema);

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * Payload keys pi builds itself and never lets an override replace. Mirrors the
 * list the request layer drops; the console refuses them so a saved model cannot
 * look configured while its fields are silently ignored.
 */
const RESERVED_REQUEST_KEYS = new Set([
	"model",
	"modelId",
	"messages",
	"input",
	"contents",
	"stream",
	"tools",
	"tool_choice",
	"toolChoice",
	"system",
	"systemInstruction",
	"config",
	"additionalModelRequestFields",
	"betas",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate before either the library or models.json is written. */
export function cleanModelAdvancedSettings(raw: SentinelModelCapabilities): SentinelModelCapabilities {
	const advanced: SentinelModelCapabilities = {};
	if (raw.thinkingLevelMap !== undefined) {
		if (raw.thinkingLevelMap !== null && !thinkingMapValidator.Check(raw.thinkingLevelMap)) {
			throw new Error("Invalid thinking level map");
		}
		advanced.thinkingLevelMap = raw.thinkingLevelMap;
	}
	if (raw.compat !== undefined) {
		if (raw.compat !== null && !compatValidator.Check(raw.compat)) {
			throw new Error("Invalid model compatibility settings");
		}
		advanced.compat = raw.compat;
	}
	if (raw.requestOverridesByThinkingLevel !== undefined) {
		advanced.requestOverridesByThinkingLevel =
			raw.requestOverridesByThinkingLevel === null
				? null
				: cleanRequestOverrides(raw.requestOverridesByThinkingLevel);
	}
	return advanced;
}

function cleanRequestOverrides(raw: SentinelRequestOverridesByThinkingLevel): SentinelRequestOverridesByThinkingLevel {
	if (!isRecord(raw)) throw new Error("Invalid request overrides");
	const cleaned: SentinelRequestOverridesByThinkingLevel = {};
	for (const [level, fields] of Object.entries(raw)) {
		if (!(THINKING_LEVELS as readonly string[]).includes(level)) {
			throw new Error(`Unknown thinking level: ${level}`);
		}
		if (!isRecord(fields)) throw new Error(`Request overrides for ${level} must be an object`);
		for (const key of Object.keys(fields)) {
			if (RESERVED_REQUEST_KEYS.has(key)) {
				throw new Error(`Request field is set by pi and cannot be overridden: ${key}`);
			}
		}
		cleaned[level as (typeof THINKING_LEVELS)[number]] = { ...fields };
	}
	return cleaned;
}
