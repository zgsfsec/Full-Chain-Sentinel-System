/**
 * Playbooks (打法库): cards of know-how the supervisor points the main agent at
 * when a tool call matches the card's trigger.
 *
 * A card is stored the way a preset is. `playbooks.json` is the index: name,
 * when the card applies, its trigger and the short hint a knowledge hint
 * carries. `playbooks/<id>.md` is the body the agent reads with `playbook_read`.
 * The built-in cards are written into the store on the first start and are then
 * the operator's to edit: they know the target better than a shipped default.
 *
 * A card that is switched off is invisible to both the supervisor and the
 * agent. Nothing here reaches the project container; the body is text to read,
 * not something that runs.
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { t } from "./i18n.ts";
import { BUILTIN_PLAYBOOKS } from "./playbook-builtins.ts";
import { playbookConditionError, playbookEvidence } from "./playbook-cue.ts";
import { slugify } from "./presets.ts";
import type {
	SentinelPlaybook,
	SentinelPlaybookSave,
	SentinelPlaybookTestResult,
	SentinelPlaybookView,
} from "./protocol.ts";

/** Metadata file, next to the other console config. */
export const PLAYBOOKS_FILE = "playbooks.json";
/** Directory holding one `<id>.md` per card. */
export const PLAYBOOKS_DIR = "playbooks";

const MAX_PLAYBOOKS = 200;
const MAX_PLAYBOOK_NAME_CHARS = 60;
const MAX_PLAYBOOK_WHEN_CHARS = 200;
const MAX_PLAYBOOK_TAGS = 8;
const MAX_PLAYBOOK_TAG_CHARS = 24;
const MAX_PLAYBOOK_CONDITIONS = 12;
const MAX_PLAYBOOK_CONDITION_CHARS = 200;
const MAX_PLAYBOOK_SUMMARY_CHARS = 600;
const MAX_PLAYBOOK_TEXT_CHARS = 64 * 1024;
/** How many cards one try-out reports: a text that matches more is too broad to be useful. */
const MAX_TEST_HITS = 10;

/**
 * Playbook ids end up in file names and in the `playbook_read` calls the agent
 * writes, so they are restricted to a slug alphabet. A hand-edited
 * `playbooks.json` carrying `../` in an id must not reach outside the directory.
 */
export function isPlaybookId(value: unknown): value is string {
	return typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);
}

export function playbooksPath(agentDir: string): string {
	return join(agentDir, PLAYBOOKS_FILE);
}

export function playbooksDir(agentDir: string): string {
	return join(agentDir, PLAYBOOKS_DIR);
}

/** Body path for a card; only valid ids reach it. */
export function playbookTextPath(agentDir: string, id: string): string {
	return join(playbooksDir(agentDir), `${id}.md`);
}

/**
 * Write every built-in card the store does not have, and its body file. Called
 * once per console start. A card is only ever added: an operator's edit to a
 * shipped card is the better copy, and nothing here decides it is stale.
 */
export function ensureBuiltinPlaybooks(agentDir: string): void {
	const stored = readStored(agentDir);
	const ids = new Set(stored.map((playbook) => playbook.id));
	const missing = BUILTIN_PLAYBOOKS.filter((builtin) => !ids.has(builtin.id));
	if (missing.length === 0) return;
	const now = Date.now();
	writeStored(agentDir, [
		...stored,
		...missing.map((builtin) => ({
			id: builtin.id,
			name: builtin.name,
			when: builtin.when,
			tags: [...builtin.tags],
			match: { all: [...builtin.match.all], any: [...builtin.match.any] },
			summary: builtin.summary,
			builtin: true,
			enabled: true,
			createdAt: now,
			updatedAt: now,
		})),
	]);
	mkdirSync(playbooksDir(agentDir), { recursive: true });
	for (const builtin of missing) {
		const path = playbookTextPath(agentDir, builtin.id);
		if (existsSync(path)) continue;
		writeFileSync(path, `${builtin.text.trim()}\n`, { mode: 0o600 });
	}
}

function normalizeTags(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const tags: string[] = [];
	for (const raw of value) {
		if (typeof raw !== "string") continue;
		const tag = raw.trim();
		if (!tag || tags.some((existing) => existing.toLowerCase() === tag.toLowerCase())) continue;
		tags.push(tag);
	}
	return tags;
}

/** The lines of one trigger column: trimmed, blank ones dropped, order kept. */
function normalizeLines(value: unknown, limit: number): string[] {
	if (!Array.isArray(value)) return [];
	const lines: string[] = [];
	for (const raw of value) {
		if (typeof raw !== "string") continue;
		const line = raw.trim();
		if (!line || lines.includes(line)) continue;
		lines.push(line);
		if (lines.length >= limit) break;
	}
	return lines;
}

/** Whether what came over the wire is shaped like a card save. */
export function isPlaybookSave(value: unknown): value is SentinelPlaybookSave {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	const strings = (items: unknown): boolean => Array.isArray(items) && items.every((item) => typeof item === "string");
	if (record.id !== undefined && typeof record.id !== "string") return false;
	if (record.tags !== undefined && !strings(record.tags)) return false;
	if (record.enabled !== undefined && typeof record.enabled !== "boolean") return false;
	const match = record.match;
	return (
		typeof record.name === "string" &&
		typeof record.when === "string" &&
		typeof record.summary === "string" &&
		typeof record.text === "string" &&
		typeof match === "object" &&
		match !== null &&
		strings((match as Record<string, unknown>).all) &&
		strings((match as Record<string, unknown>).any)
	);
}

/** Coerce one stored entry; null when it has no usable identity. */
function normalizeStored(value: unknown): SentinelPlaybook | null {
	if (typeof value !== "object" || value === null) return null;
	const entry = value as Record<string, unknown>;
	if (!isPlaybookId(entry.id)) return null;
	if (typeof entry.name !== "string" || !entry.name.trim()) return null;
	const match =
		typeof entry.match === "object" && entry.match !== null ? (entry.match as Record<string, unknown>) : {};
	const createdAt = typeof entry.createdAt === "number" && Number.isFinite(entry.createdAt) ? entry.createdAt : 0;
	return {
		id: entry.id,
		name: entry.name.trim().slice(0, MAX_PLAYBOOK_NAME_CHARS),
		when: typeof entry.when === "string" ? entry.when.trim().slice(0, MAX_PLAYBOOK_WHEN_CHARS) : "",
		tags: normalizeTags(entry.tags).slice(0, MAX_PLAYBOOK_TAGS),
		// A line that does not compile is kept, so the page can show it and the
		// operator can fix it; `playbookEvidence` simply never matches on it.
		match: {
			all: normalizeLines(match.all, MAX_PLAYBOOK_CONDITIONS).map((line) =>
				line.slice(0, MAX_PLAYBOOK_CONDITION_CHARS),
			),
			any: normalizeLines(match.any, MAX_PLAYBOOK_CONDITIONS).map((line) =>
				line.slice(0, MAX_PLAYBOOK_CONDITION_CHARS),
			),
		},
		summary: typeof entry.summary === "string" ? entry.summary.trim().slice(0, MAX_PLAYBOOK_SUMMARY_CHARS) : "",
		builtin: entry.builtin === true,
		// An entry stored before cards could be switched off was never switched off.
		enabled: entry.enabled !== false,
		createdAt,
		updatedAt: typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt) ? entry.updatedAt : createdAt,
	};
}

function readStored(agentDir: string): SentinelPlaybook[] {
	const path = playbooksPath(agentDir);
	if (!existsSync(path)) return [];
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { playbooks?: unknown };
		if (!Array.isArray(parsed.playbooks)) return [];
		return parsed.playbooks.map(normalizeStored).filter((entry): entry is SentinelPlaybook => entry !== null);
	} catch {
		// A broken index must not lock the console; the cards are editable from the page.
		return [];
	}
}

function writeStored(agentDir: string, playbooks: SentinelPlaybook[]): void {
	const path = playbooksPath(agentDir);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify({ playbooks }, null, "\t")}\n`, { mode: 0o600 });
}

/** Every stored card in file order, enabled or not. Bodies are not read. */
export function listPlaybooks(agentDir: string): SentinelPlaybook[] {
	return readStored(agentDir);
}

/** The cards the supervisor may hint and the agent may read. */
export function enabledPlaybooks(agentDir: string): SentinelPlaybook[] {
	return readStored(agentDir).filter((playbook) => playbook.enabled);
}

/** The card body, or null when the id is unusable or the file is gone. */
export function readPlaybookText(agentDir: string, id: string): string | null {
	if (!isPlaybookId(id)) return null;
	const path = playbookTextPath(agentDir, id);
	if (!existsSync(path)) return null;
	try {
		return readFileSync(path, "utf8");
	} catch {
		return null;
	}
}

function viewOf(agentDir: string, playbook: SentinelPlaybook): SentinelPlaybookView {
	const text = readPlaybookText(agentDir, playbook.id);
	return { ...playbook, text: text ?? "", textMissing: text === null, match: { ...playbook.match } };
}

/** Every card with its body, for the 打法库 page. */
export function playbookViews(agentDir: string): SentinelPlaybookView[] {
	return readStored(agentDir).map((playbook) => viewOf(agentDir, playbook));
}

/** Ids are generated, never typed. A name with no ASCII in it gets a random suffix. */
function uniqueId(playbooks: readonly SentinelPlaybook[], name: string): string {
	const base = slugify(name) || `playbook-${randomUUID().slice(0, 8)}`;
	const taken = new Set(playbooks.map((playbook) => playbook.id));
	if (!taken.has(base)) return base;
	for (let suffix = 2; suffix < 1000; suffix += 1) {
		const candidate = `${base}-${suffix}`;
		if (!taken.has(candidate)) return candidate;
	}
	return `${base}-${randomUUID().slice(0, 8)}`;
}

/** What is stored of what the page sent: trimmed, blank lines dropped, within the per-list limits. */
function cleanPlaybook(
	input: SentinelPlaybookSave,
): Pick<SentinelPlaybook, "name" | "when" | "tags" | "match" | "summary"> {
	return {
		name: input.name.trim(),
		when: input.when.trim(),
		tags: normalizeTags(input.tags).slice(0, MAX_PLAYBOOK_TAGS),
		match: {
			// One line more than the limit, so `validate` can tell "too many" from "the last ones".
			all: normalizeLines(input.match.all, MAX_PLAYBOOK_CONDITIONS + 1),
			any: normalizeLines(input.match.any, MAX_PLAYBOOK_CONDITIONS + 1),
		},
		summary: input.summary.trim(),
	};
}

/** Why the card cannot be saved, or null. `clean` is what `cleanPlaybook` made of the input. */
function validate(clean: ReturnType<typeof cleanPlaybook>, text: string): string | null {
	if (!clean.name) return t("打法卡名称不能为空");
	if (clean.name.length > MAX_PLAYBOOK_NAME_CHARS)
		return t("打法卡名称过长（最多 {max} 字）", { max: MAX_PLAYBOOK_NAME_CHARS });
	if (!clean.when) return t("适用情况不能为空");
	if (clean.when.length > MAX_PLAYBOOK_WHEN_CHARS) {
		return t("适用情况过长（最多 {max} 字）", { max: MAX_PLAYBOOK_WHEN_CHARS });
	}
	const longTag = clean.tags.find((tag) => tag.length > MAX_PLAYBOOK_TAG_CHARS);
	if (longTag) return t("标签过长（最多 {max} 字）：{tag}", { max: MAX_PLAYBOOK_TAG_CHARS, tag: longTag });
	if (clean.match.all.length === 0 && clean.match.any.length === 0) return t("触发条件至少写一个");
	for (const lines of [clean.match.all, clean.match.any]) {
		if (lines.length > MAX_PLAYBOOK_CONDITIONS)
			return t("触发条件过多（每栏最多 {max} 个）", { max: MAX_PLAYBOOK_CONDITIONS });
		const long = lines.find((condition) => condition.length > MAX_PLAYBOOK_CONDITION_CHARS);
		if (long)
			return t("触发条件过长（最多 {max} 字）：{condition}", {
				max: MAX_PLAYBOOK_CONDITION_CHARS,
				condition: long.slice(0, 40),
			});
		for (const condition of lines) {
			const error = playbookConditionError(condition);
			if (error) return t("触发条件「{condition}」用不了：{error}", { condition, error });
		}
	}
	if (!clean.summary) return t("摘要不能为空");
	if (clean.summary.length > MAX_PLAYBOOK_SUMMARY_CHARS) {
		return t("摘要过长（最多 {max} 字）", { max: MAX_PLAYBOOK_SUMMARY_CHARS });
	}
	if (!text) return t("正文不能为空");
	if (text.length > MAX_PLAYBOOK_TEXT_CHARS) return t("正文过长（最多 {max} 字）", { max: MAX_PLAYBOOK_TEXT_CHARS });
	return null;
}

/** Create a card, or replace the one with `id`. The stored card is returned. */
export function savePlaybook(
	agentDir: string,
	input: SentinelPlaybookSave,
): { playbook?: SentinelPlaybook; error?: string } {
	const clean = cleanPlaybook(input);
	const text = input.text.trim();
	const error = validate(clean, text);
	if (error) return { error };

	const playbooks = readStored(agentDir);
	const existing = input.id ? playbooks.find((playbook) => playbook.id === input.id) : undefined;
	if (input.id && !existing) return { error: t("这张打法卡不存在") };
	if (!existing && playbooks.length >= MAX_PLAYBOOKS)
		return { error: t("打法卡最多 {max} 张", { max: MAX_PLAYBOOKS }) };

	const now = Date.now();
	const playbook: SentinelPlaybook = existing
		? { ...existing, ...clean, enabled: input.enabled ?? existing.enabled, updatedAt: now }
		: {
				...clean,
				id: uniqueId(playbooks, clean.name),
				builtin: false,
				enabled: input.enabled ?? true,
				createdAt: now,
				updatedAt: now,
			};

	const next = existing
		? playbooks.map((entry) => (entry.id === playbook.id ? playbook : entry))
		: [...playbooks, playbook];
	// The index first: an id with no body is listed as one whose file is missing,
	// while a body with no index entry is unreachable but harmless.
	writeStored(agentDir, next);
	mkdirSync(playbooksDir(agentDir), { recursive: true });
	writeFileSync(playbookTextPath(agentDir, playbook.id), `${text}\n`, { mode: 0o600 });
	return { playbook };
}

/** Remove a card and its body. A built-in card can be switched off, not removed. */
export function deletePlaybook(agentDir: string, id: string): { ok: boolean; error?: string } {
	const playbooks = readStored(agentDir);
	const existing = playbooks.find((playbook) => playbook.id === id);
	if (!existing) return { ok: false, error: t("这张打法卡不存在") };
	if (existing.builtin) return { ok: false, error: t("内置打法卡不能删除，可以停用") };
	writeStored(
		agentDir,
		playbooks.filter((playbook) => playbook.id !== id),
	);
	try {
		unlinkSync(playbookTextPath(agentDir, id));
	} catch {
		// The body was already gone; the index entry is what mattered.
	}
	return { ok: true };
}

/** Which enabled cards a piece of text matches, for the 打法库 page's try-out box. */
export function testPlaybooks(agentDir: string, text: string): SentinelPlaybookTestResult {
	const hits: SentinelPlaybookTestResult["hits"] = [];
	for (const playbook of enabledPlaybooks(agentDir)) {
		const evidence = playbookEvidence(playbook, text);
		if (evidence !== null) hits.push({ id: playbook.id, name: playbook.name, evidence });
		if (hits.length >= MAX_TEST_HITS) break;
	}
	return { hits };
}
