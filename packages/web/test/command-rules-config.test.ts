/**
 * command-rules.json: the built-in rules the operator switched off and their
 * own rules. The file is untrusted input like every other file read at run
 * time, and it must never be the reason a command, or the rules watching it,
 * stops working.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
	COMMAND_RULES_CONFIG_VERSION,
	commandRulesJsonPath,
	defaultCommandRulesConfig,
	MAX_CUSTOM_COMMAND_RULES,
	normalizeCommandRulesConfig,
	readCommandRulesConfig,
	writeCommandRulesConfig,
} from "../src/command-rules-config.ts";

let root = "";
let agentDir: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sentinel-command-rules-"));
	agentDir = join(root, "agent");
	mkdirSync(agentDir);
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

test("no file means nothing changed", () => {
	expect(readCommandRulesConfig(agentDir)).toEqual(defaultCommandRulesConfig());
	expect(defaultCommandRulesConfig()).toEqual({ version: COMMAND_RULES_CONFIG_VERSION, builtin: {}, custom: [] });
});

test("a written config reads back the same", () => {
	const config = normalizeCommandRulesConfig({
		builtin: { "cloud-metadata": { enabled: false } },
		custom: [
			{
				id: "c1",
				title: "no git push",
				match: "exact",
				pattern: "git push",
				level: "high",
				enabled: true,
			},
		],
	});
	writeCommandRulesConfig(agentDir, config);
	expect(readCommandRulesConfig(agentDir)).toEqual(config);
	// Only the operator's account may read what they wrote about their rules.
	expect(statSync(commandRulesJsonPath(agentDir)).mode & 0o777).toBe(0o600);
});

test("only a switched-off rule is written down, and the version is always the current one", () => {
	const config = normalizeCommandRulesConfig({
		builtin: { "reverse-shell": {}, "destroy-filesystem": { enabled: true } },
		custom: [],
	});
	writeCommandRulesConfig(agentDir, { ...config, version: 0 });
	const stored = JSON.parse(readFileSync(commandRulesJsonPath(agentDir), "utf-8")) as {
		version: number;
		builtin: Record<string, unknown>;
	};
	expect(stored.builtin).toEqual({});
	expect(stored.version).toBe(COMMAND_RULES_CONFIG_VERSION);
});

test("a corrupt file reads as nothing changed", () => {
	writeFileSync(commandRulesJsonPath(agentDir), "{ not json");
	expect(readCommandRulesConfig(agentDir)).toEqual(defaultCommandRulesConfig());
});

test("what cannot be used is dropped, not trusted", () => {
	const normalized = normalizeCommandRulesConfig({
		builtin: {
			"destroy-filesystem": { enabled: "false" },
			persistence: { enabled: false },
			"reverse-shell": { action: "ask" },
			"fork-bomb": {},
		},
		custom: [
			{ id: "ok", title: "t", match: "prefix", pattern: "git", level: "high", action: "block" },
			{ id: "no-pattern", title: "t", match: "prefix", pattern: "" },
			{ id: "bad-match", title: "t", match: "glob", pattern: "x" },
			{ id: "bad-regex", title: "t", match: "regex", pattern: "(" },
			{ title: "no id", match: "regex", pattern: "^x$", level: "low", action: "run" },
			"junk",
			null,
		],
	});
	expect(normalized.builtin).toEqual({ persistence: { enabled: false } });
	// The rule that arrived without an id is usable, so it stays and is given one.
	expect(normalized.custom.map((rule) => rule.id)).toEqual(["ok", expect.stringMatching(/^custom-/)]);
	expect(normalized.version).toBe(COMMAND_RULES_CONFIG_VERSION);
	// A rule that arrives without an id gets one, and unusable fields fall back.
	const given = normalizeCommandRulesConfig({ custom: [{ title: "", match: "regex", pattern: "  ^x$  " }] });
	expect(given.custom[0]?.id).toMatch(/^custom-/);
	expect(given.custom[0]).toMatchObject({
		title: "^x$",
		pattern: "^x$",
		level: "medium",
		enabled: true,
	});
	// A rule carries no action any more: what an earlier build stored for one is not kept.
	expect(given.custom[0]).not.toHaveProperty("action");
});

test("the number of custom rules is capped", () => {
	const many = Array.from({ length: MAX_CUSTOM_COMMAND_RULES + 5 }, (_, index) => ({
		id: `c${index}`,
		title: `rule ${index}`,
		match: "exact",
		pattern: `cmd ${index}`,
	}));
	expect(normalizeCommandRulesConfig({ custom: many }).custom).toHaveLength(MAX_CUSTOM_COMMAND_RULES);
});

test("writing creates the config directory when it does not exist yet", () => {
	const fresh = join(root, "missing", "agent");
	writeCommandRulesConfig(fresh, defaultCommandRulesConfig());
	expect(existsSync(commandRulesJsonPath(fresh))).toBe(true);
	expect(readCommandRulesConfig(fresh)).toEqual(defaultCommandRulesConfig());
});
