/**
 * The operator's changes to the dangerous-command rules, stored in
 * command-rules.json.
 *
 * The built-in rules live in `command-rules.ts`. The file holds only what
 * differs from them: a built-in rule the operator switched off, and the rules
 * the operator wrote. A rule added by a later console therefore starts out
 * enabled instead of reading as missing.
 *
 * Like the mode in gatekeeper.json it is read on every evaluation: what the
 * operator saves applies to sessions that are already running.
 */

import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { SENTINEL_RULE_LEVELS, SENTINEL_RULE_MATCHES, type SentinelCustomCommandRule } from "./protocol.ts";

export const COMMAND_RULES_CONFIG_VERSION = 1;
export const MAX_CUSTOM_COMMAND_RULES = 200;
export const MAX_COMMAND_RULE_PATTERN_CHARS = 500;

/** A built-in rule the operator switched off. Every built-in rule is on unless it is listed. */
export interface SentinelCommandRuleOverride {
	enabled: false;
}

export interface SentinelCommandRulesConfig {
	version: number;
	builtin: Record<string, SentinelCommandRuleOverride>;
	custom: SentinelCustomCommandRule[];
}

export function defaultCommandRulesConfig(): SentinelCommandRulesConfig {
	return { version: COMMAND_RULES_CONFIG_VERSION, builtin: {}, custom: [] };
}

export function commandRulesJsonPath(agentDir: string): string {
	return `${agentDir}/command-rules.json`;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
	return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : undefined;
}

function clip(value: unknown, max: number): string {
	return typeof value === "string" ? value.trim().slice(0, max) : "";
}

/** Whether a regular expression compiles. The caller decides what to do with one that does not. */
export function regexError(pattern: string): string | null {
	try {
		new RegExp(pattern);
		return null;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/** One custom rule out of an untrusted object, or null when it cannot be used. */
function normalizeCustom(raw: unknown): SentinelCustomCommandRule | null {
	const record = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
	const match = oneOf(record.match, SENTINEL_RULE_MATCHES);
	const pattern = clip(record.pattern, MAX_COMMAND_RULE_PATTERN_CHARS);
	// A rule that cannot match anything, or whose pattern is not a pattern, is not worth keeping.
	if (match === undefined || pattern === "") return null;
	if (match === "regex" && regexError(pattern) !== null) return null;
	const id = typeof record.id === "string" && record.id !== "" ? record.id : `custom-${randomUUID()}`;
	return {
		id,
		title: clip(record.title, 80) || pattern,
		match,
		pattern,
		level: oneOf(record.level, SENTINEL_RULE_LEVELS) ?? "medium",
		enabled: typeof record.enabled === "boolean" ? record.enabled : true,
	};
}

/** Coerce an untrusted object into a usable config; what cannot be used is dropped, not trusted. */
export function normalizeCommandRulesConfig(raw: unknown): SentinelCommandRulesConfig {
	const record = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
	const builtin: Record<string, SentinelCommandRuleOverride> = {};
	if (typeof record.builtin === "object" && record.builtin !== null) {
		for (const [id, value] of Object.entries(record.builtin as Record<string, unknown>)) {
			const entry = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
			// Only a rule switched off differs from the default. Anything else in the entry,
			// such as the action an earlier build stored, changes nothing and is not kept.
			if (entry.enabled === false) builtin[id] = { enabled: false };
		}
	}
	const custom = Array.isArray(record.custom)
		? record.custom
				.map(normalizeCustom)
				.filter((rule): rule is SentinelCustomCommandRule => rule !== null)
				.slice(0, MAX_CUSTOM_COMMAND_RULES)
		: [];
	return { version: COMMAND_RULES_CONFIG_VERSION, builtin, custom };
}

/** The stored changes; a missing or corrupt file reads as "nothing changed". */
export function readCommandRulesConfig(agentDir: string): SentinelCommandRulesConfig {
	const path = commandRulesJsonPath(agentDir);
	if (!existsSync(path)) return defaultCommandRulesConfig();
	try {
		return normalizeCommandRulesConfig(JSON.parse(readFileSync(path, "utf-8")));
	} catch {
		// A corrupt file must not take the rules, or the commands they watch, down.
		return defaultCommandRulesConfig();
	}
}

export function writeCommandRulesConfig(agentDir: string, config: SentinelCommandRulesConfig): void {
	const path = commandRulesJsonPath(agentDir);
	mkdirSync(dirname(path), { recursive: true });
	const normalized = normalizeCommandRulesConfig(config);
	writeFileSync(path, `${JSON.stringify(normalized, null, "\t")}\n`, { mode: 0o600 });
	try {
		chmodSync(path, 0o600);
	} catch {
		// chmod is best-effort (some filesystems reject it)
	}
}
