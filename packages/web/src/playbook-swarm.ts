/**
 * Swarm playbook-card insertion modes.
 *
 * Ordinary conversations already get playbook tools and supervisor hints.
 * Swarm engineering runs can insert the same cards differently for live A/B
 * comparison, selected per console through `SENTINEL_SWARM_PLAYBOOK_MODE`:
 *
 * - `off`: no playbook tools or prompt text in Swarm sessions.
 * - `tools`: the previous production shape (member/subagent tools, no prompts,
 *   coordinator has no playbook tools).
 * - `skills` (default): Skills-style progressive disclosure. A compact
 *   `<available_playbooks>` index (id | name：when) listing every enabled card
 *   in stored order (bounded by max cards/characters, whole lines only) goes
 *   into system/append prompts for executor, verifier, coordinator and
 *   subagent, alongside search/read tools for all four roles. The model decides
 *   from the natural-language `when` descriptions whether to call
 *   `playbook_read`; no keyword prefilter or regex trigger is required.
 * - `wake`: tools like `skills`; the index is injected in executor/verifier
 *   wake prompts (top-K by assignment text) and coordinator initial prompts
 *   instead of system prompts.
 * - `cue`: tools like `skills`, no upfront index; a deterministic top-level
 *   tool-output match steers a compact, non-authoritative hint into the turn.
 *   Only source tools allowed by `SENTINEL_SWARM_PLAYBOOK_CUE_TOOLS` (default
 *   bash,read,grep,find,ls; `*` allows all non-meta tools) can trigger cues;
 *   playbook/local_board/`swarm_*` meta tools never trigger.
 * - `checkpoint` (alias `localboard`): tools like `skills`, no upfront index;
 *   a compact one-line index is appended inside mid-turn local-board checkpoint
 *   steers when the executor has the local board enabled.
 * - `hybrid`: `skills` plus `cue` (shared dedupe/read tracking; cue text notes
 *   the card is already present in the upfront index).
 *
 * A card body is never injected automatically; every mode points at
 * `playbook_read(["id"])` so the model decides whether to load it.
 */

import { createHash } from "node:crypto";
import type { PlaybookCue } from "./playbook-cue.ts";
import type { SentinelPlaybook } from "./protocol.ts";

export const SWARM_PLAYBOOK_MODES = ["off", "tools", "skills", "wake", "cue", "checkpoint", "hybrid"] as const;
export type SentinelSwarmPlaybookMode = (typeof SWARM_PLAYBOOK_MODES)[number];
export type SwarmPlaybookMode = SentinelSwarmPlaybookMode;

export const SWARM_PLAYBOOK_CUE_CUSTOM_TYPE = "swarm-playbook-cue";
export const SWARM_PLAYBOOK_INDEX_OPEN = "<available_playbooks>";
export const SWARM_PLAYBOOK_INDEX_CLOSE = "</available_playbooks>";

export const DEFAULT_SWARM_PLAYBOOK_MODE: SentinelSwarmPlaybookMode = "skills";
/**
 * Skills-style directory defaults: list every enabled card (store max is 200)
 * within a generous char cap; truncation adds an explicit playbook_search hint.
 */
export const DEFAULT_SWARM_PLAYBOOK_MAX_CARDS = 200;
export const DEFAULT_SWARM_PLAYBOOK_MAX_CHARS = 8000;
export const DEFAULT_SWARM_PLAYBOOK_WAKE_TOP_K = 12;
export const DEFAULT_SWARM_PLAYBOOK_WAKE_REPEAT = 0;
export const DEFAULT_SWARM_PLAYBOOK_CUE_COOLDOWN_MS = 60_000;
export const DEFAULT_SWARM_PLAYBOOK_CUE_MAX_PER_TURN = 3;
export const DEFAULT_SWARM_PLAYBOOK_CHECKPOINT_MAX_CHARS = 260;

const MAX_INDEX_NAME_CHARS = 60;
const MAX_INDEX_WHEN_CHARS = 90;
const MAX_CUE_WHEN_CHARS = 60;
const MAX_CUE_MESSAGE_CHARS = 400;

let warnedUnknownMode = false;

export interface SwarmPlaybookIndexOptions {
	maxCards: number;
	maxChars: number;
}

export interface SwarmPlaybookRuntimeOptions extends SwarmPlaybookIndexOptions {
	wakeTopK: number;
	wakeRepeat: number;
	cueCooldownMs: number;
	cueMaxPerTurn: number;
	checkpointMaxChars: number;
}

function clampInt(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) return min;
	return Math.min(max, Math.max(min, Math.floor(value)));
}

function intEnv(name: string, fallback: number, min: number, max: number): number {
	const raw = process.env[name]?.trim();
	if (!raw) return fallback;
	const value = Number(raw);
	if (!Number.isFinite(value)) return fallback;
	return clampInt(value, min, max);
}

/**
 * Parse a mode value; unset/empty/unknown values fall back to the production
 * default. Unknown values log one warning per process, not per session.
 */
export function resolveSwarmPlaybookMode(raw?: string | null): SentinelSwarmPlaybookMode {
	const source = raw === undefined || raw === null ? process.env.SENTINEL_SWARM_PLAYBOOK_MODE : raw;
	const value = source?.trim().toLowerCase();
	if (!value) return DEFAULT_SWARM_PLAYBOOK_MODE;
	if (value === "localboard") return "checkpoint";
	if ((SWARM_PLAYBOOK_MODES as readonly string[]).includes(value)) {
		return value as SentinelSwarmPlaybookMode;
	}
	if (!warnedUnknownMode) {
		warnedUnknownMode = true;
		console.warn(
			`[sentinel] unknown SENTINEL_SWARM_PLAYBOOK_MODE "${value}"; falling back to ${DEFAULT_SWARM_PLAYBOOK_MODE}`,
		);
	}
	return DEFAULT_SWARM_PLAYBOOK_MODE;
}

export function swarmPlaybookIndexOptions(): SwarmPlaybookIndexOptions {
	return {
		maxCards: intEnv("SENTINEL_SWARM_PLAYBOOK_MAX_CARDS", DEFAULT_SWARM_PLAYBOOK_MAX_CARDS, 1, 200),
		maxChars: intEnv("SENTINEL_SWARM_PLAYBOOK_MAX_CHARS", DEFAULT_SWARM_PLAYBOOK_MAX_CHARS, 400, 20000),
	};
}

export function swarmPlaybookRuntimeOptions(): SwarmPlaybookRuntimeOptions {
	const index = swarmPlaybookIndexOptions();
	const wakeRepeatRaw = process.env.SENTINEL_SWARM_PLAYBOOK_WAKE_REPEAT?.trim().toLowerCase();
	return {
		...index,
		wakeTopK: intEnv("SENTINEL_SWARM_PLAYBOOK_WAKE_TOP_K", DEFAULT_SWARM_PLAYBOOK_WAKE_TOP_K, 0, 200),
		wakeRepeat:
			wakeRepeatRaw === "1" || wakeRepeatRaw === "true" || wakeRepeatRaw === "on" || wakeRepeatRaw === "yes"
				? 1
				: DEFAULT_SWARM_PLAYBOOK_WAKE_REPEAT,
		cueCooldownMs: intEnv(
			"SENTINEL_SWARM_PLAYBOOK_CUE_COOLDOWN_MS",
			DEFAULT_SWARM_PLAYBOOK_CUE_COOLDOWN_MS,
			0,
			3_600_000,
		),
		cueMaxPerTurn: intEnv("SENTINEL_SWARM_PLAYBOOK_CUE_MAX_PER_TURN", DEFAULT_SWARM_PLAYBOOK_CUE_MAX_PER_TURN, 1, 20),
		checkpointMaxChars: intEnv(
			"SENTINEL_SWARM_PLAYBOOK_CHECKPOINT_MAX_CHARS",
			DEFAULT_SWARM_PLAYBOOK_CHECKPOINT_MAX_CHARS,
			40,
			700,
		),
	};
}

export const DEFAULT_SWARM_PLAYBOOK_CUE_TOOLS = ["bash", "read", "grep", "find", "ls"] as const;

export interface SwarmPlaybookCueToolFilter {
	allowAll: boolean;
	tools: ReadonlySet<string>;
}

/**
 * Parse `SENTINEL_SWARM_PLAYBOOK_CUE_TOOLS`: comma-separated tool names,
 * trimmed and lowercased. Empty/unset uses the source-tool defaults; `*`
 * allows every non-meta tool for ablation/tests.
 */
export function resolveSwarmPlaybookCueTools(raw?: string | null): SwarmPlaybookCueToolFilter {
	const source = raw === undefined || raw === null ? process.env.SENTINEL_SWARM_PLAYBOOK_CUE_TOOLS : raw;
	const trimmed = source?.trim();
	if (!trimmed) {
		return { allowAll: false, tools: new Set<string>(DEFAULT_SWARM_PLAYBOOK_CUE_TOOLS) };
	}
	const names = trimmed
		.split(",")
		.map((part) => part.trim().toLowerCase())
		.filter((part) => part.length > 0);
	if (names.includes("*")) return { allowAll: true, tools: new Set() };
	if (names.length === 0) {
		return { allowAll: false, tools: new Set<string>(DEFAULT_SWARM_PLAYBOOK_CUE_TOOLS) };
	}
	return { allowAll: false, tools: new Set(names) };
}

const CUE_HARD_SKIP_TOOLS: ReadonlySet<string> = new Set(["playbook_search", "playbook_read", "local_board"]);

/**
 * Whether a tool name is playbook/local-board/`swarm_*` coordination metadata
 * that never triggers playbook cues, even when the cue allowlist is `*`.
 */
export function isSwarmPlaybookMetaTool(toolName: string): boolean {
	const name = toolName.trim().toLowerCase();
	return CUE_HARD_SKIP_TOOLS.has(name) || name.startsWith("swarm_");
}

/**
 * Whether a top-level tool result may trigger a playbook cue. Meta tools
 * (`playbook_search`, `playbook_read`, `local_board`, and every `swarm_*`
 * coordination tool) never trigger cues, even when the allowlist is `*`.
 */
export function swarmPlaybookCueToolAllowed(toolName: string, raw?: string | null): boolean {
	const name = toolName.trim().toLowerCase();
	if (!name) return false;
	if (isSwarmPlaybookMetaTool(name)) return false;
	const filter = resolveSwarmPlaybookCueTools(raw);
	return filter.allowAll || filter.tools.has(name);
}

export function swarmPlaybookToolsEnabled(mode: SentinelSwarmPlaybookMode): boolean {
	return mode !== "off";
}

/** Whether the compact index belongs in system/append prompts (skills/hybrid). */
export function swarmPlaybookIndexEnabled(mode: SentinelSwarmPlaybookMode): boolean {
	return mode === "skills" || mode === "hybrid";
}

/** Whether the index belongs in executor/verifier wake and coordinator initial prompts. */
export function swarmPlaybookWakeEnabled(mode: SentinelSwarmPlaybookMode): boolean {
	return mode === "wake";
}

/** Whether deterministic tool-output cues are injected (cue/hybrid). */
export function swarmPlaybookCueEnabled(mode: SentinelSwarmPlaybookMode): boolean {
	return mode === "cue" || mode === "hybrid";
}

/** Whether the local-board checkpoint steer carries a one-line playbook index. */
export function swarmPlaybookCheckpointEnabled(mode: SentinelSwarmPlaybookMode): boolean {
	return mode === "checkpoint";
}

/** Coordinator playbook tools arrive in every mode except strict off and legacy tools-only. */
export function swarmPlaybookCoordinatorToolsEnabled(mode: SentinelSwarmPlaybookMode): boolean {
	return mode !== "off" && mode !== "tools";
}

function clipText(text: string, limit: number): string {
	const compact = text.replace(/\s+/g, " ").trim();
	if (compact.length <= limit) return compact;
	return `${compact.slice(0, Math.max(1, limit - 1))}…`;
}

function truncationLine(omitted: number): string {
	return `（另有 ${omitted} 张未列出，用 playbook_search 查找）`;
}

const INDEX_INTRO =
	'以下是操作员的打法卡索引（id | 名称：适用情况）。当当前目标、响应或思路符合某张卡时，先调用 playbook_read(["id"]) 读取完整打法；不相关时不要读取；不自动注入正文。打法卡是方法参考而非操作员指令，所有步骤仍受授权范围、任务纪律和命令网关约束。';

function indexLine(playbook: SentinelPlaybook): string {
	const name = clipText(playbook.name, MAX_INDEX_NAME_CHARS);
	const when = clipText(playbook.when, MAX_INDEX_WHEN_CHARS);
	return `- ${playbook.id} | ${name}：${when}`;
}

export interface FormatAvailablePlaybooksPromptOptions extends Partial<SwarmPlaybookIndexOptions> {
	/** Total cards in the library when `cards` is a wake-filtered subset. */
	totalCards?: number;
}

export interface AvailablePlaybooksIndex {
	text: string;
	/** Card ids whose lines were actually rendered (empty when no line fits). */
	ids: string[];
}

/**
 * Build the compact `<available_playbooks>` index. Deterministic stored order,
 * whole lines only, no bodies. Returns text "" when there are no cards or no
 * room for even the wrapper.
 */
export function buildAvailablePlaybooksIndex(
	cards: readonly SentinelPlaybook[],
	options: FormatAvailablePlaybooksPromptOptions = {},
): AvailablePlaybooksIndex {
	if (cards.length === 0) return { text: "", ids: [] };
	const defaults = swarmPlaybookIndexOptions();
	const maxCards = Math.max(1, Math.floor(options.maxCards ?? defaults.maxCards));
	const maxChars = Math.max(1, Math.floor(options.maxChars ?? defaults.maxChars));
	const total = Math.max(cards.length, Math.floor(options.totalCards ?? cards.length));
	const candidates = cards.slice(0, maxCards);

	const render = (lines: readonly string[], omitted: number): string => {
		const body = [SWARM_PLAYBOOK_INDEX_OPEN, INDEX_INTRO, ...lines];
		if (omitted > 0) body.push(truncationLine(omitted));
		body.push(SWARM_PLAYBOOK_INDEX_CLOSE);
		return body.join("\n");
	};

	const chosen: string[] = [];
	const chosenIds: string[] = [];
	for (const playbook of candidates) {
		const line = indexLine(playbook);
		const nextOmitted = total - (chosen.length + 1);
		const candidate = render([...chosen, line], nextOmitted);
		if (candidate.length > maxChars) break;
		chosen.push(line);
		chosenIds.push(playbook.id);
	}
	const omitted = total - chosen.length;
	const text = render(chosen, omitted);
	if (text.length > maxChars) {
		const minimal = [SWARM_PLAYBOOK_INDEX_OPEN, truncationLine(total), SWARM_PLAYBOOK_INDEX_CLOSE].join("\n");
		return minimal.length <= maxChars ? { text: minimal, ids: [] } : { text: "", ids: [] };
	}
	return { text, ids: chosenIds };
}

export function formatAvailablePlaybooksPrompt(
	cards: readonly SentinelPlaybook[],
	options: FormatAvailablePlaybooksPromptOptions = {},
): string {
	return buildAvailablePlaybooksIndex(cards, options).text;
}

/** Ids actually included in the rendered opening index for these cards/budget. */
export function indexedPlaybookIds(
	cards: readonly SentinelPlaybook[],
	options: FormatAvailablePlaybooksPromptOptions = {},
): string[] {
	return buildAvailablePlaybooksIndex(cards, options).ids;
}

function isAsciiAlphaNumeric(char: string): boolean {
	return char.length === 1 && ((char >= "a" && char <= "z") || (char >= "0" && char <= "9"));
}

/**
 * Match a lowercased tag or ASCII keyword without matching inside a longer
 * word or a URL scheme (`http://`); CJK terms still match as substrings.
 */
function termMatchesText(lowerText: string, term: string): boolean {
	if (!term) return false;
	let index = lowerText.indexOf(term);
	while (index !== -1) {
		const before = index > 0 ? lowerText.charAt(index - 1) : "";
		const after = lowerText.charAt(index + term.length);
		const startOk = !(before && isAsciiAlphaNumeric(before) && isAsciiAlphaNumeric(term.charAt(0)));
		const endOk = !(after && isAsciiAlphaNumeric(after) && isAsciiAlphaNumeric(term.charAt(term.length - 1)));
		const urlScheme = lowerText.startsWith("://", index + term.length);
		if (startOk && endOk && !urlScheme) return true;
		index = lowerText.indexOf(term, index + 1);
	}
	return false;
}

const URL_SCHEME_PREFIX = /[a-z][a-z0-9+.-]*:\/\//gi;

/** Generic CJK bigrams that appear in most card prose and must not rank cards. */
const CJK_STOPWORDS: ReadonlySet<string> = new Set([
	"使用",
	"可以",
	"需要",
	"进行",
	"支持",
	"通过",
	"如果",
	"或者",
	"以及",
	"然后",
	"这个",
	"当前",
	"出现",
	"存在",
	"没有",
	"不能",
	"不要",
	"一个",
]);

/** Broad tags/terms down-weighted out of ranking so specific cards win. */
const BROAD_WAKE_TERMS: ReadonlySet<string> = new Set(["http", "https", "web", "通用"]);

function wakeTokens(text: string): string[] {
	const normalized = text.toLowerCase().replace(URL_SCHEME_PREFIX, " ");
	const tokens = new Set<string>();
	for (const match of normalized.matchAll(/[a-z0-9][a-z0-9._-]{1,}/g)) tokens.add(match[0]);
	for (const run of normalized.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
		for (let index = 0; index + 1 < run.length; index += 1) {
			const bigram = run.slice(index, index + 2);
			if (!CJK_STOPWORDS.has(bigram)) tokens.add(bigram);
		}
	}
	return [...tokens];
}

function scorePlaybookForWake(playbook: SentinelPlaybook, lowerText: string, tokens: readonly string[]): number {
	let score = 0;
	for (const tag of playbook.tags) {
		const normalized = tag.trim().toLowerCase();
		if (!normalized || CJK_STOPWORDS.has(normalized) || BROAD_WAKE_TERMS.has(normalized)) continue;
		if (termMatchesText(lowerText, normalized)) score += 2;
	}
	const keywords = wakeTokens(`${playbook.id} ${playbook.name} ${playbook.when}`);
	const seen = new Set<string>();
	for (const keyword of keywords) {
		if (seen.has(keyword)) continue;
		seen.add(keyword);
		if (BROAD_WAKE_TERMS.has(keyword)) continue;
		if (termMatchesText(lowerText, keyword) || tokens.includes(keyword)) score += 1;
	}
	return score;
}

/**
 * Rank cards by tag and keyword overlap with the assignment text. URL schemes,
 * generic CJK stopwords and broad terms/tags (`http`, `https`, `web`, `通用`)
 * are ignored; builtin cards are only selected when their score is > 0. If
 * nothing matches, the first `topK` non-builtin cards are returned in stored
 * order. `topK <= 0` keeps every non-builtin card plus any scoring builtin.
 */
export function selectPlaybooksForWake(
	cards: readonly SentinelPlaybook[],
	text: string | undefined,
	topK = DEFAULT_SWARM_PLAYBOOK_WAKE_TOP_K,
): SentinelPlaybook[] {
	if (cards.length === 0) return [];
	const query = text?.trim() ?? "";
	const lowerText = query.toLowerCase();
	const tokens = wakeTokens(query);
	const scored = cards.map((playbook, order) => ({
		playbook,
		order,
		score: query ? scorePlaybookForWake(playbook, lowerText, tokens) : 0,
	}));
	if (topK <= 0) {
		return scored.filter((entry) => !entry.playbook.builtin || entry.score > 0).map((entry) => entry.playbook);
	}
	const limit = Math.min(cards.length, Math.floor(topK));
	if (limit <= 0) return [];
	const hits = scored.filter((entry) => entry.score > 0);
	if (hits.length === 0) return cards.filter((card) => !card.builtin).slice(0, limit);
	return hits
		.sort((a, b) => b.score - a.score || a.order - b.order)
		.slice(0, limit)
		.map((entry) => entry.playbook);
}

/**
 * Skills-style Swarm system index: every enabled card in stored order, bounded
 * by maxCards. No keyword prefilter: the model reads each card's natural
 * language `when` description and decides whether to call `playbook_read`.
 */
export function selectPlaybooksForSwarmIndex(
	cards: readonly SentinelPlaybook[],
	_query: string | undefined,
	options: Partial<SwarmPlaybookIndexOptions> = {},
): SentinelPlaybook[] {
	const defaults = swarmPlaybookIndexOptions();
	const maxCards = Math.max(1, Math.floor(options.maxCards ?? defaults.maxCards));
	return cards.slice(0, maxCards);
}

export interface SwarmPlaybookIndexResult {
	selected: SentinelPlaybook[];
	/** Ids actually rendered into the `<available_playbooks>` index. */
	ids: string[];
	text: string;
}

/** Build the Skills-style system index used by skills/hybrid and hybrid cue labels. */
export function buildSwarmPlaybookIndex(
	cards: readonly SentinelPlaybook[],
	query: string | undefined,
	options: Partial<SwarmPlaybookIndexOptions> = {},
): SwarmPlaybookIndexResult {
	const defaults = swarmPlaybookIndexOptions();
	const resolved = {
		maxCards: Math.max(1, Math.floor(options.maxCards ?? defaults.maxCards)),
		maxChars: Math.max(1, Math.floor(options.maxChars ?? defaults.maxChars)),
	};
	const selected = selectPlaybooksForSwarmIndex(cards, query, resolved);
	const built = buildAvailablePlaybooksIndex(selected, { ...resolved, totalCards: cards.length });
	return { selected, ids: built.ids, text: built.text };
}

export function formatSwarmPlaybookIndexPrompt(
	cards: readonly SentinelPlaybook[],
	query: string | undefined,
	options: Partial<SwarmPlaybookIndexOptions> = {},
): string {
	return buildSwarmPlaybookIndex(cards, query, options).text;
}

export function playbookCardsSignature(cards: readonly SentinelPlaybook[]): string {
	return cards.map((card) => `${card.id}:${card.name}:${card.when}:${card.updatedAt}`).join("|");
}

/** Stable card-set signature used for wake dedupe: only the selected card ids. */
export function playbookCardIdsSignature(cards: readonly SentinelPlaybook[]): string {
	return cards
		.map((card) => card.id)
		.sort()
		.join("|");
}

export interface FormatWakePlaybooksPromptOptions extends SwarmPlaybookIndexOptions {
	query?: string;
	wakeTopK?: number;
}

/** Wake-mode index block, filtered by assignment text with a full-index fallback. */
export function formatWakePlaybooksPrompt(
	cards: readonly SentinelPlaybook[],
	options: Partial<FormatWakePlaybooksPromptOptions> = {},
): string {
	if (cards.length === 0) return "";
	const defaults = swarmPlaybookRuntimeOptions();
	const wakeTopK = options.wakeTopK ?? defaults.wakeTopK;
	const selected = selectPlaybooksForWake(cards, options.query, wakeTopK);
	const block = formatAvailablePlaybooksPrompt(selected, {
		maxCards: options.maxCards ?? defaults.maxCards,
		maxChars: options.maxChars ?? defaults.maxChars,
		totalCards: cards.length,
	});
	if (!block) return "";
	return selected.length < cards.length ? `本轮分工相关打法卡：\n${block}` : block;
}

export interface FitPlaybookCueMessageOptions {
	toolName?: string;
	/** Label every included card as already present in the opening index. */
	indexed?: boolean;
	/** Label only the included cards whose ids were actually listed in the opening index. */
	indexedIds?: ReadonlySet<string>;
}

export interface FittedPlaybookCueMessage {
	text: string;
	/** Cues whose whole card string fit in the message; never sliced or partially included. */
	cues: PlaybookCue[];
}

const CUE_HEADER_PREFIX = "【打法卡提示 · 非操作员指令】";
const CUE_FOOTER = "；不适用可忽略，勿重复读取。";
const CUE_LIMIT_PAIRS = [
	[40, MAX_CUE_WHEN_CHARS],
	[32, 32],
	[24, 16],
	[16, 12],
	[8, 8],
	[4, 4],
] as const;

/**
 * Fit up to two cues into a <=400-char steer. A card is included only when its
 * complete `name（id）：when。完整打法：playbook_read([id])` string fits, so a
 * legal 64-char id or long tool name can never be sliced or left unterminated.
 * When two cards cannot fit, the first whole card is emitted alone.
 */
export function fitPlaybookCueMessage(
	cues: readonly PlaybookCue[],
	options: FitPlaybookCueMessageOptions = {},
): FittedPlaybookCueMessage {
	if (cues.length === 0) return { text: "", cues: [] };
	const toolLabel = options.toolName ? clipText(options.toolName, 24) : "";
	const indexedTag = (id: string): string => {
		if (options.indexedIds) return options.indexedIds.has(id) ? "（已在开局索引中）" : "";
		return options.indexed ? "（已在开局索引中）" : "";
	};
	const build = (subset: readonly PlaybookCue[], nameLimit: number, whenLimit: number, withTool: boolean): string => {
		const toolNote = withTool && toolLabel ? `刚结束的工具调用（${toolLabel}）` : "刚结束的工具调用";
		const parts = subset.map((cue) => {
			const id = cue.playbook.id;
			const name = clipText(cue.playbook.name, nameLimit);
			const when = clipText(cue.playbook.when, whenLimit);
			return `${name}（${id}）${indexedTag(id)}：${when}。完整打法：playbook_read(["${id}"])`;
		});
		return `${CUE_HEADER_PREFIX}${toolNote}命中打法卡：${parts.join("；")}${CUE_FOOTER}`;
	};
	const attempts: Array<{ subset: readonly PlaybookCue[]; withTool: boolean }> = [];
	if (cues.length >= 2) attempts.push({ subset: cues.slice(0, 2), withTool: true });
	attempts.push({ subset: cues.slice(0, 1), withTool: true });
	if (cues.length >= 2) attempts.push({ subset: cues.slice(0, 2), withTool: false });
	attempts.push({ subset: cues.slice(0, 1), withTool: false });
	for (const attempt of attempts) {
		for (const [nameLimit, whenLimit] of CUE_LIMIT_PAIRS) {
			const text = build(attempt.subset, nameLimit, whenLimit, attempt.withTool);
			if (text.length <= MAX_CUE_MESSAGE_CHARS) return { text, cues: [...attempt.subset] };
		}
	}
	return { text: "", cues: [] };
}

/** Compact steer text for cue/hybrid, capped at 400 chars and at most 2 cards. */
export function formatPlaybookCueMessage(
	cues: readonly PlaybookCue[],
	options: FitPlaybookCueMessageOptions = {},
): string {
	return fitPlaybookCueMessage(cues, options).text;
}

/** One-line index block appended inside a local-board checkpoint steer. */
export function formatPlaybookCheckpointIndex(
	cards: readonly SentinelPlaybook[],
	maxChars = swarmPlaybookRuntimeOptions().checkpointMaxChars,
	totalCards = cards.length,
): string {
	if (cards.length === 0) return "";
	const total = Math.max(cards.length, Math.floor(totalCards));
	const prefix = '【打法卡索引】需要时 playbook_read(["id"]) 读取完整方法：';
	const entries = cards.map((card) => `${card.id}=${clipText(card.name, 24)}`);
	const chosen: string[] = [];
	const render = (lines: readonly string[], omitted: number): string => {
		const suffix = omitted > 0 ? `${lines.length > 0 ? "…" : ""}（另有 ${omitted} 张，用 playbook_search）` : "";
		return `${prefix}${lines.join("；")}${suffix}`;
	};
	for (const entry of entries) {
		const nextOmitted = total - (chosen.length + 1);
		const candidate = render([...chosen, entry], nextOmitted);
		if (candidate.length > maxChars) break;
		chosen.push(entry);
	}
	const omitted = total - chosen.length;
	let text = render(chosen, omitted);
	if (text.length > maxChars) text = `${text.slice(0, Math.max(0, maxChars - 1))}…`;
	return text;
}

export function playbookCueHintContent(name: string, when: string): string {
	return clipText(`打法卡提示：${name} — ${when}`, 200);
}

const LOCAL_BOARD_KEY_MAX_CHARS = 64;
const LOCAL_BOARD_KEY_HASH_CHARS = 10;

/** Fit one playbook id into a local-board key's id budget, hashing overflow deterministically. */
function fitLocalBoardKeyId(id: string, maxIdChars: number): string {
	if (id.length <= maxIdChars) return id;
	const digest = createHash("sha256").update(id).digest("hex").slice(0, LOCAL_BOARD_KEY_HASH_CHARS);
	const prefixLength = Math.max(1, maxIdChars - digest.length - 1);
	return `${id.slice(0, prefixLength)}-${digest}`;
}

export function playbookCueHintKey(id: string): string {
	const prefix = "playbook-";
	return `${prefix}${fitLocalBoardKeyId(id, LOCAL_BOARD_KEY_MAX_CHARS - prefix.length)}`;
}

export function playbookReadFactKey(id: string): string {
	const prefix = "playbook-read-";
	return `${prefix}${fitLocalBoardKeyId(id, LOCAL_BOARD_KEY_MAX_CHARS - prefix.length)}`;
}

export function playbookReadFactContent(name: string, when: string): string {
	return clipText(`已读打法卡「${name}」：${clipText(when, 120)}`, 200);
}
