import { getLanguage } from "../i18n.ts";
import type {
	SentinelBuiltinModelDefaults,
	SentinelModelCapabilities,
	SentinelRequestOverridesByThinkingLevel,
	SentinelThinkingLevel,
} from "../types.ts";

/**
 * Payload keys pi builds itself and never lets an override replace. Mirrors the
 * request layer and the server check, so the form names them instead of saving
 * fields that would be dropped on the wire.
 */
const RESERVED_REQUEST_KEYS = [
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
];

export interface ModelThinkingDraft {
	defaultThinkingLevel: SentinelThinkingLevel;
	availableThinkingLevels: SentinelThinkingLevel[];
	thinkingLevelMap?: SentinelModelCapabilities["thinkingLevelMap"];
	compat?: SentinelModelCapabilities["compat"];
	/** Every level's declared fields; the form edits the `off` entry as JSON text. */
	requestOverridesByThinkingLevel?: SentinelModelCapabilities["requestOverridesByThinkingLevel"];
	/** The `off` fields as typed, so invalid JSON stays visible until it is fixed. */
	offRequestFields: string;
}

export const EMPTY_MODEL_THINKING: ModelThinkingDraft = {
	defaultThinkingLevel: "medium",
	availableThinkingLevels: ["off", "minimal", "low", "medium", "high"],
	thinkingLevelMap: null,
	compat: null,
	requestOverridesByThinkingLevel: null,
	offRequestFields: "",
};

export const ALL_THINKING_LEVELS: SentinelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Preserve the model's reasoning capability while choosing an explicit off request. */
export function setThinkingDisabled(current: ModelThinkingDraft, disabled: boolean): ModelThinkingDraft {
	if (disabled) {
		if (!current.availableThinkingLevels.includes("off")) return current;
		return {
			...current,
			defaultThinkingLevel: "off",
			thinkingLevelMap: { ...current.thinkingLevelMap, off: current.thinkingLevelMap?.off ?? "none" },
		};
	}
	return {
		...current,
		defaultThinkingLevel: current.availableThinkingLevels.includes("medium")
			? "medium"
			: (current.availableThinkingLevels.find((level) => level !== "off") ?? "off"),
	};
}

/** Explicit nulls disable SDK defaults; extended levels require an explicit mapping. */
export function customThinkingSettings(
	current: ModelThinkingDraft,
	selected: SentinelThinkingLevel[],
): ModelThinkingDraft {
	const availableThinkingLevels = ALL_THINKING_LEVELS.filter((level) => selected.includes(level));
	const thinkingLevelMap: NonNullable<ModelThinkingDraft["thinkingLevelMap"]> = {};
	for (const level of ALL_THINKING_LEVELS) {
		thinkingLevelMap[level] = availableThinkingLevels.includes(level)
			? (current.thinkingLevelMap?.[level] ?? (level === "off" ? "none" : level))
			: null;
	}
	return {
		...current,
		availableThinkingLevels,
		thinkingLevelMap,
		defaultThinkingLevel: availableThinkingLevels.includes(current.defaultThinkingLevel)
			? current.defaultThinkingLevel
			: (availableThinkingLevels[0] ?? "off"),
	};
}

/** The catalog and the SDK, rather than a fixed UI list, define valid strengths. */
export function catalogThinkingSettings(
	defaults: SentinelBuiltinModelDefaults,
	current?: ModelThinkingDraft,
): ModelThinkingDraft {
	return {
		defaultThinkingLevel:
			current && defaults.availableThinkingLevels.includes(current.defaultThinkingLevel)
				? current.defaultThinkingLevel
				: defaults.defaultThinkingLevel,
		availableThinkingLevels: defaults.availableThinkingLevels,
		thinkingLevelMap: defaults.thinkingLevelMap,
		compat: current ? { ...defaults.compat, ...current.compat } : defaults.compat,
		// A catalog preset never declares extra request fields, so a typed one survives.
		requestOverridesByThinkingLevel: current?.requestOverridesByThinkingLevel ?? null,
		offRequestFields: current?.offRequestFields ?? "",
	};
}

/** The declared `off` fields as editable JSON text. */
export function offRequestFieldsText(
	overrides: SentinelModelCapabilities["requestOverridesByThinkingLevel"],
): string {
	const off = overrides?.off;
	return off && Object.keys(off).length > 0 ? JSON.stringify(off, null, 2) : "";
}

export type OffRequestFieldsProblem = "invalid-json" | "not-object" | "reserved";

export type OffRequestFieldsResult =
	| { fields?: Record<string, unknown>; problem?: undefined; reserved?: undefined }
	| { fields?: undefined; problem: OffRequestFieldsProblem; reserved?: string[] };

/** Parse the typed `off` fields; blank text means "no extra fields". */
export function parseOffRequestFields(text: string): OffRequestFieldsResult {
	const trimmed = text.trim();
	if (!trimmed) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return { problem: "invalid-json" };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { problem: "not-object" };
	const reserved = Object.keys(parsed).filter((key) => RESERVED_REQUEST_KEYS.includes(key));
	if (reserved.length > 0) return { problem: "reserved", reserved };
	return { fields: parsed as Record<string, unknown> };
}

/** The save-blocking reason in the operator's language; null when the text is usable. */
export function offRequestFieldsError(result: OffRequestFieldsResult): string | null {
	if (!result.problem) return null;
	const english = getLanguage() === "en";
	if (result.problem === "invalid-json") {
		return english ? "The extra request fields are not valid JSON." : "关闭思考的额外字段不是合法的 JSON。";
	}
	if (result.problem === "not-object") {
		return english ? "The extra request fields must be a JSON object." : "关闭思考的额外字段必须是 JSON 对象。";
	}
	const keys = (result.reserved ?? []).join(english ? ", " : "、");
	return english
		? `pi builds these request fields itself and they cannot be overridden: ${keys}`
		: `这些字段由 pi 自己生成，不能覆盖：${keys}`;
}

/** The declared fields for every level, with the typed `off` entry applied. */
export function requestOverridesOf(
	current: ModelThinkingDraft,
	fields?: Record<string, unknown>,
): SentinelRequestOverridesByThinkingLevel | null {
	const others = Object.fromEntries(
		Object.entries(current.requestOverridesByThinkingLevel ?? {}).filter(([level]) => level !== "off"),
	) as SentinelRequestOverridesByThinkingLevel;
	const next: SentinelRequestOverridesByThinkingLevel = { ...others, ...(fields ? { off: fields } : {}) };
	return Object.keys(next).length > 0 ? next : null;
}

export interface OffRequestFieldExample {
	zh: string;
	en: string;
	fields: Record<string, unknown>;
}

/**
 * Vendor fields that switch reasoning off, one per protocol family. pi already
 * sends the standard ones; a relay can need its own spelling or a different name.
 */
export const OFF_REQUEST_FIELD_EXAMPLES: OffRequestFieldExample[] = [
	{ zh: "通义千问（OpenAI 兼容）", en: "Qwen (OpenAI-compatible)", fields: { enable_thinking: false } },
	{
		zh: "DeepSeek / 智谱中转（OpenAI 兼容）",
		en: "DeepSeek / GLM relay (OpenAI-compatible)",
		fields: { thinking: { type: "disabled" } },
	},
	{ zh: "Anthropic 兼容", en: "Anthropic-compatible", fields: { thinking: { type: "disabled" } } },
	{ zh: "Gemini（并入 config）", en: "Gemini (merged into config)", fields: { thinkingConfig: { thinkingBudget: 0 } } },
	{
		zh: "Bedrock（并入 additionalModelRequestFields）",
		en: "Bedrock (merged into additionalModelRequestFields)",
		fields: { thinking: { type: "disabled" } },
	},
	{ zh: "Together（reasoning.enabled）", en: "Together (reasoning.enabled)", fields: { reasoning: { enabled: false } } },
];
