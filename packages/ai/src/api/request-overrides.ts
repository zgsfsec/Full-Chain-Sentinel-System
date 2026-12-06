/**
 * Model-declared request fields for one pi thinking level.
 *
 * An endpoint can need a field pi does not know about to turn reasoning off, and
 * the field differs per protocol. `requestOverridesByThinkingLevel` lets a model
 * declare those fields per level; every adapter applies them through the shared
 * `onPayload` hook, so no adapter needs its own merge. Only the simple requests
 * apply them, because only they carry a pi thinking level.
 */

import type { Api, Model, ModelThinkingLevel, RequestOverrides } from "../types.ts";

/**
 * Payload keys pi builds itself. Overriding them would drop the conversation,
 * the tools or the streaming mode, so they are never replaced.
 */
const RESERVED_KEYS = new Set([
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

/** The fields declared for `level`, without the keys pi never lets an override replace. */
export function resolveRequestOverrides(model: Model<Api>, level: ModelThinkingLevel): RequestOverrides | undefined {
	const declared = model.requestOverridesByThinkingLevel?.[level];
	if (!isRecord(declared)) return undefined;
	const entries = Object.entries(declared).filter(([key]) => !RESERVED_KEYS.has(key));
	return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/**
 * Where an override lands for each payload shape: Google's SDK parameters keep
 * generation settings under `config`, Bedrock passes model-specific fields through
 * `additionalModelRequestFields`, and every other adapter sends the payload as the
 * request body.
 */
function mergeTarget(payload: Record<string, unknown>, api: Api): { key?: string; target: Record<string, unknown> } {
	if (api === "google-generative-ai" || api === "google-vertex") {
		return { key: "config", target: isRecord(payload.config) ? payload.config : {} };
	}
	if (api === "bedrock-converse-stream") {
		return {
			key: "additionalModelRequestFields",
			target: isRecord(payload.additionalModelRequestFields) ? payload.additionalModelRequestFields : {},
		};
	}
	return { target: payload };
}

/** A copy of `payload` with `overrides` merged into the place this protocol reads them from. */
export function applyRequestOverrides(payload: unknown, model: Model<Api>, overrides: RequestOverrides): unknown {
	if (!isRecord(payload)) return payload;
	const { key, target } = mergeTarget(payload, model.api);
	const merged = { ...target, ...overrides };
	return key === undefined ? merged : { ...payload, [key]: merged };
}

/**
 * The `onPayload` hook with the overrides applied after the caller's own hook, so
 * declared fields always reach the wire.
 */
export function withRequestOverrides(
	onPayload: ((payload: unknown, model: Model<Api>) => unknown | undefined | Promise<unknown | undefined>) | undefined,
	model: Model<Api>,
	overrides: RequestOverrides,
): (payload: unknown, payloadModel: Model<Api>) => Promise<unknown> {
	return async (payload, payloadModel) => {
		const next = await onPayload?.(payload, payloadModel);
		return applyRequestOverrides(next === undefined ? payload : next, model, overrides);
	};
}
