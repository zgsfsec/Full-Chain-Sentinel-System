/**
 * Pure helpers for a Swarm executor's private local blackboard.
 *
 * A local board is scoped to one (engine, member, assignment) triple and is
 * never broadcast, locked, scheduled, or merged into the shared blackboard.
 * It follows Cairn's fact / intent / hint primitives plus explicit dead ends:
 * - facts: confirmed, evidence-backed observations the executor may reuse.
 * - intents: unfinished exploration directions.
 * - deadEnds: tried and ruled-out paths, so a later wake or sub-agent does not
 *   repeat them.
 * - hints: lightweight leads or reminders that are not yet confirmed facts.
 *
 * Everything is bounded: per-kind item counts and a short per-item text cap.
 * Long raw logs belong in workspace files and are referenced by path from an
 * item instead of being pasted into the board or prompt.
 */

import type {
	SentinelSwarmAssignment,
	SentinelSwarmLocalBoard,
	SentinelSwarmLocalBoardItem,
	SentinelSwarmLocalBoardItemKind,
} from "./protocol.ts";

/** Row scope used to store a forked member's inherited snapshot until its first assignment. */
export const LOCAL_BOARD_FORK_SCOPE = "__fork__";

export const LOCAL_BOARD_LIMITS: Record<SentinelSwarmLocalBoardItemKind, number> = {
	fact: 100,
	intent: 40,
	dead_end: 150,
	hint: 24,
};

export const LOCAL_BOARD_MAX_ITEM_CHARS = 500;
export const LOCAL_BOARD_MAX_GOAL_CHARS = 300;
export const LOCAL_BOARD_MAX_KEY_CHARS = 64;
export const LOCAL_BOARD_MAX_ORIGIN_CHARS = 400;
export const LOCAL_BOARD_MAX_INTENT_REQUIRES = 8;

/** Prompt digest budget for the active assignment board. */
export const LOCAL_BOARD_DIGEST_MAX_CHARS = 1600;
/** Secondary-board compact lines budget appended after the primary digest. */
export const LOCAL_BOARD_SECONDARY_INDEX_MAX_CHARS = 300;
/** Hard cap for a multi-board wake section. */
export const LOCAL_BOARD_MULTI_BOARD_MAX_CHARS = LOCAL_BOARD_DIGEST_MAX_CHARS + LOCAL_BOARD_SECONDARY_INDEX_MAX_CHARS;

export type LocalBoardOverflowPolicy = "evict" | "reject";
export type LocalBoardIntentStatus = "open" | "blocked";
export type LocalBoardItemSource = "manual" | "auto" | "fork";
export type LocalBoardBatchOp = "upsert" | "remove" | "conclude";

export interface LocalBoardUpsertOptions {
	overflow?: LocalBoardOverflowPolicy;
	limits?: Partial<Record<SentinelSwarmLocalBoardItemKind, number>>;
}

export interface LocalBoardItemInput {
	kind: SentinelSwarmLocalBoardItemKind;
	key: string;
	content: string;
	status?: LocalBoardIntentStatus;
	requires?: string[];
	source?: LocalBoardItemSource;
}

export interface LocalBoardBatchInputItem {
	op?: LocalBoardBatchOp;
	kind?: SentinelSwarmLocalBoardItemKind;
	key: string;
	content?: string;
	factKey?: string;
	status?: LocalBoardIntentStatus;
	requires?: string[];
	source?: LocalBoardItemSource;
}

export interface LocalBoardBatchItemResult {
	index: number;
	ok: boolean;
	op: LocalBoardBatchOp;
	error?: string;
	changed?: boolean;
}

export interface LocalBoardEvictedItem {
	index: number;
	kind: SentinelSwarmLocalBoardItemKind;
	key: string;
}

export interface LocalBoardBatchResult {
	board: SentinelSwarmLocalBoard;
	results: LocalBoardBatchItemResult[];
	evicted: LocalBoardEvictedItem[];
	applied: number;
}

export interface LocalBoardDigestParts {
	text: string;
	included: Record<SentinelSwarmLocalBoardItemKind, string[]>;
	overflow: Record<SentinelSwarmLocalBoardItemKind, string[]>;
	chars: number;
}

export const LOCAL_BOARD_ITEM_KINDS: readonly SentinelSwarmLocalBoardItemKind[] = [
	"fact",
	"intent",
	"dead_end",
	"hint",
];

const KIND_LABELS: Record<SentinelSwarmLocalBoardItemKind, string> = {
	fact: "事实",
	intent: "待探索意图",
	dead_end: "死路",
	hint: "提示",
};

const KIND_ARRAY_KEYS: Record<SentinelSwarmLocalBoardItemKind, "facts" | "intents" | "deadEnds" | "hints"> = {
	fact: "facts",
	intent: "intents",
	dead_end: "deadEnds",
	hint: "hints",
};

export function localBoardKindLabel(kind: SentinelSwarmLocalBoardItemKind): string {
	return KIND_LABELS[kind];
}

export function localBoardItemsFor(
	board: SentinelSwarmLocalBoard,
	kind: SentinelSwarmLocalBoardItemKind,
): SentinelSwarmLocalBoardItem[] {
	return board[KIND_ARRAY_KEYS[kind]];
}

/** Validate and normalize a board item key. Keys identify update/remove targets. */
export function normalizeLocalBoardKey(raw: string): string {
	const key = raw
		.trim()
		.replace(/\s+/g, "-")
		.replace(/[\u0000-\u001f\u007f]/g, "");
	if (!key) throw new Error("key 不能为空：每条记录必须有一个稳定的短 key（如 target-host、blocked-path-1）");
	if (key.length > LOCAL_BOARD_MAX_KEY_CHARS) {
		throw new Error(`key 超过 ${LOCAL_BOARD_MAX_KEY_CHARS} 字符上限（当前 ${key.length} 字符）`);
	}
	return key;
}

/** Validate item content; long blobs are refused with an instruction to reference a workspace file. */
export function validateLocalBoardContent(raw: string): string {
	const content = raw.trim().replace(/\r\n?/g, "\n");
	if (!content) throw new Error("content 不能为空");
	if (content.length > LOCAL_BOARD_MAX_ITEM_CHARS) {
		throw new Error(
			`单条内容超过 ${LOCAL_BOARD_MAX_ITEM_CHARS} 字符上限（当前 ${content.length} 字符）。请把详细日志或大段材料写入工作区文件，只在此记录简短结论与文件路径引用（例如“详见 /work/.../evidence.txt”）。`,
		);
	}
	return content;
}

export function normalizeLocalBoardGoal(raw: string): string {
	const goal = raw.trim().replace(/\s+/g, " ");
	if (goal.length > LOCAL_BOARD_MAX_GOAL_CHARS) {
		throw new Error(`goal 超过 ${LOCAL_BOARD_MAX_GOAL_CHARS} 字符上限（当前 ${goal.length} 字符）`);
	}
	return goal;
}

function normalizeOrigin(raw: string): string {
	const origin = raw.trim().replace(/\s+/g, " ");
	return origin.length > LOCAL_BOARD_MAX_ORIGIN_CHARS
		? `${origin.slice(0, LOCAL_BOARD_MAX_ORIGIN_CHARS - 1)}…`
		: origin;
}

function normalizeLocalBoardIntentStatus(raw: string | undefined): LocalBoardIntentStatus | undefined {
	if (raw === undefined) return undefined;
	if (raw === "open" || raw === "blocked") return raw;
	throw new Error("status 必须是 open 或 blocked");
}

function normalizeLocalBoardSource(raw: string | undefined): LocalBoardItemSource | undefined {
	if (raw === undefined) return undefined;
	if (raw === "manual" || raw === "auto" || raw === "fork") return raw;
	throw new Error("source 必须是 manual、auto 或 fork");
}

/** Validate and normalize an intent's required-fact keys (max 8, deduped case-insensitively). */
export function normalizeLocalBoardRequires(raw: readonly string[] | undefined): string[] {
	if (!raw || raw.length === 0) return [];
	const keys: string[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		const key = normalizeLocalBoardKey(item);
		const lower = key.toLowerCase();
		if (seen.has(lower)) continue;
		if (keys.length >= LOCAL_BOARD_MAX_INTENT_REQUIRES) {
			throw new Error(`requires 最多 ${LOCAL_BOARD_MAX_INTENT_REQUIRES} 项（每个是 fact key）`);
		}
		seen.add(lower);
		keys.push(key);
	}
	return keys;
}

/** Deep-copy one item, cloning the intent `requires` array so fork/transfer copies stay independent. */
export function cloneLocalBoardItem(
	item: SentinelSwarmLocalBoardItem,
	options: { source?: LocalBoardItemSource } = {},
): SentinelSwarmLocalBoardItem {
	const source = options.source ?? item.source;
	return {
		...item,
		...(item.requires ? { requires: [...item.requires] } : {}),
		...(source !== undefined ? { source } : {}),
	};
}

export function normalizeStoredLocalBoardItems(
	kind: SentinelSwarmLocalBoardItemKind,
	items: readonly SentinelSwarmLocalBoardItem[],
): SentinelSwarmLocalBoardItem[] {
	if (kind !== "intent") return items.map((item) => ({ ...item }));
	return items.map((item) => ({
		...item,
		status: item.status === "blocked" ? "blocked" : "open",
		requires: Array.isArray(item.requires) ? [...item.requires] : [],
	}));
}

export function createEmptyLocalBoard(input: {
	engineId: string;
	memberId: string;
	assignmentId: string;
	goal?: string;
	origin?: string;
	now?: number;
}): SentinelSwarmLocalBoard {
	const now = input.now ?? Date.now();
	return {
		engineId: input.engineId,
		memberId: input.memberId,
		assignmentId: input.assignmentId,
		goal: input.goal?.trim().slice(0, LOCAL_BOARD_MAX_GOAL_CHARS) ?? "",
		origin: normalizeOrigin(input.origin ?? ""),
		facts: [],
		intents: [],
		deadEnds: [],
		hints: [],
		revision: 1,
		createdAt: now,
		updatedAt: now,
	};
}

/**
 * Remove any intent whose key matches `key` case-insensitively. Pure helper:
 * the caller owns the single revision bump for the whole operation.
 */
export function closeIntentByKey(
	board: SentinelSwarmLocalBoard,
	key: string,
	now = Date.now(),
): SentinelSwarmLocalBoard {
	const lower = key.trim().toLowerCase();
	const intents = board.intents.filter((item) => item.key.toLowerCase() !== lower);
	if (intents.length === board.intents.length) return board;
	return { ...board, intents, updatedAt: now };
}

/**
 * When a fact key is written, remove it from every intent's `requires` list
 * and reopen intents whose requirements are now satisfied. Pure helper.
 */
export function unblockIntentsRequiringFact(
	board: SentinelSwarmLocalBoard,
	factKey: string,
	now = Date.now(),
): SentinelSwarmLocalBoard {
	const lower = factKey.trim().toLowerCase();
	let changed = false;
	const intents = board.intents.map((item) => {
		const requires = item.requires ?? [];
		if (!requires.some((req) => req.toLowerCase() === lower)) return item;
		changed = true;
		const remaining = requires.filter((req) => req.toLowerCase() !== lower);
		return {
			...item,
			status: remaining.length === 0 ? ("open" as const) : (item.status ?? "open"),
			requires: remaining,
			updatedAt: now,
		};
	});
	return changed ? { ...board, intents, updatedAt: now } : board;
}

function applyIntentFollowups(
	board: SentinelSwarmLocalBoard,
	kind: SentinelSwarmLocalBoardItemKind,
	key: string,
	now: number,
): SentinelSwarmLocalBoard {
	let next = board;
	if (kind === "fact" || kind === "dead_end") next = closeIntentByKey(next, key, now);
	if (kind === "fact") next = unblockIntentsRequiringFact(next, key, now);
	return next;
}

interface InternalUpsertResult {
	board: SentinelSwarmLocalBoard;
	evicted: Array<{ kind: SentinelSwarmLocalBoardItemKind; key: string }>;
}

function applyUpsertToBoard(
	board: SentinelSwarmLocalBoard,
	input: LocalBoardItemInput,
	now: number,
	options: LocalBoardUpsertOptions = {},
): InternalUpsertResult {
	const kind = input.kind;
	const key = normalizeLocalBoardKey(input.key);
	const content = validateLocalBoardContent(input.content);
	const source = normalizeLocalBoardSource(input.source);
	if (kind !== "intent" && (input.status !== undefined || input.requires !== undefined)) {
		throw new Error("status/requires 仅适用于 intent 类型的条目");
	}
	const normalizedStatus = kind === "intent" ? normalizeLocalBoardIntentStatus(input.status) : undefined;
	const normalizedRequires =
		kind === "intent" && input.requires !== undefined ? normalizeLocalBoardRequires(input.requires) : undefined;
	const arrayKey = KIND_ARRAY_KEYS[kind];
	const items = board[arrayKey];
	const existingIndex = items.findIndex((item) => item.key.toLowerCase() === key.toLowerCase());
	if (existingIndex >= 0) {
		const existing = items[existingIndex] as SentinelSwarmLocalBoardItem;
		const nextItems = [...items];
		const merged: SentinelSwarmLocalBoardItem = {
			...existing,
			key,
			content,
			updatedAt: now,
			...(source ? { source } : {}),
			...(kind === "intent"
				? {
						status: normalizedStatus ?? existing.status ?? "open",
						requires: normalizedRequires ?? existing.requires ?? [],
					}
				: {}),
		};
		nextItems[existingIndex] = merged;
		const next = applyIntentFollowups(
			{ ...board, [arrayKey]: nextItems, revision: board.revision + 1, updatedAt: now },
			kind,
			key,
			now,
		);
		return { board: next, evicted: [] };
	}
	const limit = options.limits?.[kind] ?? LOCAL_BOARD_LIMITS[kind];
	const overflow = options.overflow ?? "evict";
	const nextItems = [...items];
	const evicted: Array<{ kind: SentinelSwarmLocalBoardItemKind; key: string }> = [];
	if (nextItems.length >= limit) {
		if (overflow === "reject") {
			throw new Error(
				`${KIND_LABELS[kind]}已达上限（${limit} 条）：请先 remove 旧的 ${kind} 或更新已有 key，再写入新条目。`,
			);
		}
		while (nextItems.length >= limit && nextItems.length > 0) {
			let oldestIndex = 0;
			for (let index = 1; index < nextItems.length; index += 1) {
				const candidate = nextItems[index] as SentinelSwarmLocalBoardItem;
				const oldest = nextItems[oldestIndex] as SentinelSwarmLocalBoardItem;
				if (
					candidate.updatedAt < oldest.updatedAt ||
					(candidate.updatedAt === oldest.updatedAt && candidate.createdAt < oldest.createdAt)
				) {
					oldestIndex = index;
				}
			}
			const [evictedItem] = nextItems.splice(oldestIndex, 1);
			if (evictedItem) evicted.push({ kind, key: evictedItem.key });
		}
	}
	const item: SentinelSwarmLocalBoardItem = {
		key,
		content,
		createdAt: now,
		updatedAt: now,
		...(source ? { source } : {}),
		...(kind === "intent"
			? {
					status: normalizedStatus ?? "open",
					requires: normalizedRequires ?? [],
				}
			: {}),
	};
	nextItems.push(item);
	const next = applyIntentFollowups(
		{ ...board, [arrayKey]: nextItems, revision: board.revision + 1, updatedAt: now },
		kind,
		key,
		now,
	);
	return { board: next, evicted };
}

/**
 * Upsert one item by (kind, key) on a board copy. Default v4 overflow policy
 * evicts the least-recently-updated item(s) when a new key hits the cap;
 * pass `{ overflow: "reject" }` for the legacy refuse behavior. Writing a
 * fact/dead_end auto-closes a same-key intent; writing a fact also removes
 * itself from waiting intents' `requires` and reopens fully satisfied ones.
 */
export function upsertLocalBoardItemOnBoard(
	board: SentinelSwarmLocalBoard,
	input: LocalBoardItemInput,
	now = Date.now(),
	options: LocalBoardUpsertOptions = {},
): SentinelSwarmLocalBoard {
	return applyUpsertToBoard(board, input, now, options).board;
}

/** Remove one item by (kind, key). Returns changed=false when the key was not present. */
export function removeLocalBoardItemOnBoard(
	board: SentinelSwarmLocalBoard,
	input: { kind: SentinelSwarmLocalBoardItemKind; key: string },
	now = Date.now(),
): { board: SentinelSwarmLocalBoard; changed: boolean } {
	const key = normalizeLocalBoardKey(input.key).toLowerCase();
	const arrayKey = KIND_ARRAY_KEYS[input.kind];
	const items = board[arrayKey];
	const nextItems = items.filter((item) => item.key.toLowerCase() !== key);
	if (nextItems.length === items.length) return { board, changed: false };
	return {
		board: {
			...board,
			[arrayKey]: nextItems,
			revision: board.revision + 1,
			updatedAt: now,
		},
		changed: true,
	};
}

function applyConcludeToBoard(
	board: SentinelSwarmLocalBoard,
	input: { intentKey: string; factKey?: string; content: string; source?: LocalBoardItemSource },
	now: number,
	options: LocalBoardUpsertOptions = {},
): InternalUpsertResult {
	const intentKey = normalizeLocalBoardKey(input.intentKey);
	const existing = board.intents.find((item) => item.key.toLowerCase() === intentKey.toLowerCase());
	if (!existing) {
		throw new Error(`意图 [intent:${intentKey}] 不存在：请先确认要结案的 intent key`);
	}
	const withoutIntent = removeLocalBoardItemOnBoard(board, { kind: "intent", key: existing.key }, now).board;
	const factKey = input.factKey?.trim() ? normalizeLocalBoardKey(input.factKey) : existing.key;
	const applied = applyUpsertToBoard(
		withoutIntent,
		{ kind: "fact", key: factKey, content: input.content, ...(input.source ? { source: input.source } : {}) },
		now,
		{ ...options, overflow: options.overflow ?? "evict" },
	);
	// One atomic conclude counts as one revision bump, matching batch upsert semantics.
	return {
		board: { ...applied.board, revision: board.revision + 1, updatedAt: now },
		evicted: applied.evicted,
	};
}

/**
 * Close one open intent and record its conclusion as a fact in one step.
 * Throws when the intent key is absent or the content is invalid. A full fact
 * bucket evicts the oldest fact by default instead of failing the conclude.
 */
export function concludeLocalBoardIntentOnBoard(
	board: SentinelSwarmLocalBoard,
	input: { intentKey: string; factKey?: string; content: string; source?: LocalBoardItemSource },
	now = Date.now(),
	options: LocalBoardUpsertOptions = {},
): SentinelSwarmLocalBoard {
	return applyConcludeToBoard(board, input, now, options).board;
}

/**
 * Apply a mixed batch of upsert/remove/conclude operations. Each item validates
 * independently: invalid items are skipped with a per-index error while valid
 * items apply in sequence and share one revision bump.
 */
export function applyLocalBoardBatch(
	board: SentinelSwarmLocalBoard,
	items: readonly LocalBoardBatchInputItem[],
	now = Date.now(),
	options: LocalBoardUpsertOptions = {},
): LocalBoardBatchResult {
	let working = board;
	const results: LocalBoardBatchItemResult[] = [];
	const evicted: LocalBoardEvictedItem[] = [];
	let applied = 0;
	for (const [index, raw] of items.entries()) {
		const op: LocalBoardBatchOp = raw.op ?? "upsert";
		try {
			if (op === "remove") {
				let kind = raw.kind;
				if (!kind) {
					// Batch ergonomics: when no kind is provided (not even top-level), remove the
					// first matching key in deterministic fact/intent/dead_end/hint order.
					const keyLower = normalizeLocalBoardKey(raw.key).toLowerCase();
					for (const candidate of LOCAL_BOARD_ITEM_KINDS) {
						if (working[KIND_ARRAY_KEYS[candidate]].some((item) => item.key.toLowerCase() === keyLower)) {
							kind = candidate;
							break;
						}
					}
				}
				if (!kind) {
					throw new Error(
						`remove 未找到 key「${raw.key}」（无 kind 时按 fact/intent/dead_end/hint 顺序查找）；如需指定类型请传 kind（remove 需要 kind：fact|intent|dead_end|hint）`,
					);
				}
				const result = removeLocalBoardItemOnBoard(working, { kind, key: raw.key }, now);
				working = result.board;
				results.push({ index, ok: true, op, changed: result.changed });
				if (result.changed) applied += 1;
				continue;
			}
			if (op === "conclude") {
				if (raw.kind !== undefined && raw.kind !== "intent") {
					throw new Error("conclude 仅适用于 intent 条目");
				}
				const content = raw.content?.trim() ?? "";
				if (!content) throw new Error("conclude 需要非空 content");
				const concluded = applyConcludeToBoard(
					working,
					{
						intentKey: raw.key,
						factKey: raw.factKey,
						content,
						...(raw.source ? { source: raw.source } : {}),
					},
					now,
					options,
				);
				working = concluded.board;
				for (const item of concluded.evicted) evicted.push({ index, kind: item.kind, key: item.key });
				results.push({ index, ok: true, op });
				applied += 1;
				continue;
			}
			if (!raw.kind) throw new Error("upsert 缺少 kind（fact|intent|dead_end|hint）：请在 item 或顶层 kind 指定");
			if (raw.content === undefined) throw new Error("upsert 需要非空 content");
			const result = applyUpsertToBoard(
				working,
				{
					kind: raw.kind,
					key: raw.key,
					content: raw.content,
					status: raw.status,
					requires: raw.requires,
					source: raw.source,
				},
				now,
				options,
			);
			working = result.board;
			for (const item of result.evicted) evicted.push({ index, kind: item.kind, key: item.key });
			results.push({ index, ok: true, op });
			applied += 1;
		} catch (error) {
			results.push({
				index,
				ok: false,
				op,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	if (applied > 0) working = { ...working, revision: board.revision + 1, updatedAt: now };
	return { board: working, results, evicted, applied };
}

/** Clear all items, or one kind, keeping goal/origin and bumping revision. */
export function clearLocalBoardOnBoard(
	board: SentinelSwarmLocalBoard,
	kind: SentinelSwarmLocalBoardItemKind | undefined,
	now = Date.now(),
): SentinelSwarmLocalBoard {
	const cleared = {
		...board,
		facts: kind && kind !== "fact" ? board.facts : [],
		intents: kind && kind !== "intent" ? board.intents : [],
		deadEnds: kind && kind !== "dead_end" ? board.deadEnds : [],
		hints: kind && kind !== "hint" ? board.hints : [],
		revision: board.revision + 1,
		updatedAt: now,
	};
	return cleared;
}

/** Merge source member boards into an independent fork snapshot (copy-on-write seed). */
export function buildForkLocalBoardSnapshot(input: {
	engineId: string;
	memberId: string;
	sourceMemberName: string;
	sourceBoards: readonly SentinelSwarmLocalBoard[];
	now?: number;
}): SentinelSwarmLocalBoard {
	const now = input.now ?? Date.now();
	const ordered = [...input.sourceBoards]
		.filter((board) => board.assignmentId !== LOCAL_BOARD_FORK_SCOPE)
		.sort((a, b) => a.updatedAt - b.updatedAt || a.revision - b.revision);
	const snapshot = createEmptyLocalBoard({
		engineId: input.engineId,
		memberId: input.memberId,
		assignmentId: LOCAL_BOARD_FORK_SCOPE,
		goal: "",
		origin: `fork:@${input.sourceMemberName}`,
		now,
	});
	const latestByKey = new Map<string, SentinelSwarmLocalBoardItem>();
	for (const kind of LOCAL_BOARD_ITEM_KINDS) {
		latestByKey.clear();
		for (const board of ordered) {
			for (const item of localBoardItemsFor(board, kind)) {
				const dedupe = `${kind}:${item.key.toLowerCase()}`;
				const previous = latestByKey.get(dedupe);
				if (!previous || item.updatedAt >= previous.updatedAt) {
					latestByKey.set(dedupe, cloneLocalBoardItem(item, { source: "fork" }));
				}
			}
		}
		const limit = LOCAL_BOARD_LIMITS[kind];
		const items = [...latestByKey.values()].sort((a, b) => a.updatedAt - b.updatedAt).slice(-limit);
		snapshot[KIND_ARRAY_KEYS[kind]] = items;
	}
	const goals = ordered.map((board) => board.goal.trim()).filter(Boolean);
	snapshot.goal = goals.at(-1)?.slice(0, LOCAL_BOARD_MAX_GOAL_CHARS) ?? "";
	snapshot.revision = ordered.reduce((sum, board) => sum + board.revision, 0) + 1;
	snapshot.updatedAt = now;
	return snapshot;
}

/** Default goal/origin text for a board created from an assignment. */
export function localBoardDefaultsForAssignment(
	assignment: SentinelSwarmAssignment,
	memberName: string,
): { goal: string; origin: string } {
	const goal = `[${assignment.id}] ${assignment.title}`.slice(0, LOCAL_BOARD_MAX_GOAL_CHARS);
	const lineage = assignment.sourceArtifactId
		? `，派生自成果 ${assignment.sourceArtifactId}`
		: assignment.sourceReviewId
			? `，派生自复核 ${assignment.sourceReviewId}`
			: "";
	return {
		goal,
		origin: `assignment:${assignment.id}，负责人:@${memberName}${lineage}`,
	};
}

/** Convert a forked snapshot into this assignment's independent copy. */
export function cloneForkSnapshotForAssignment(
	snapshot: SentinelSwarmLocalBoard,
	input: {
		memberId: string;
		assignmentId: string;
		goal: string;
		origin: string;
		sourceMemberName: string;
		now?: number;
	},
): SentinelSwarmLocalBoard {
	const now = input.now ?? Date.now();
	return {
		...snapshot,
		memberId: input.memberId,
		assignmentId: input.assignmentId,
		goal: input.goal.slice(0, LOCAL_BOARD_MAX_GOAL_CHARS),
		origin: normalizeOrigin(`${input.origin}；fork 继承自 @${input.sourceMemberName}（源分工快照，独立副本）`),
		facts: snapshot.facts.map((item) => cloneLocalBoardItem(item, { source: "fork" })),
		intents: snapshot.intents.map((item) => cloneLocalBoardItem(item, { source: "fork" })),
		deadEnds: snapshot.deadEnds.map((item) => cloneLocalBoardItem(item, { source: "fork" })),
		hints: snapshot.hints.map((item) => cloneLocalBoardItem(item, { source: "fork" })),
		revision: snapshot.revision + 1,
		createdAt: now,
		updatedAt: now,
	};
}

/**
 * Deep-copy a member's most recent non-empty board into a new assignment's
 * independent board (same-member carry-forward). New writes touch only the
 * copy; the source board stays unchanged.
 */
export function cloneLocalBoardForCarryForward(
	source: SentinelSwarmLocalBoard,
	input: {
		memberId: string;
		assignmentId: string;
		goal: string;
		origin: string;
		now?: number;
	},
): SentinelSwarmLocalBoard {
	const now = input.now ?? Date.now();
	const carryItems = (kind: SentinelSwarmLocalBoardItemKind, items: SentinelSwarmLocalBoardItem[]) => {
		const cloned = items.map((item) => cloneLocalBoardItem(item));
		const limit = LOCAL_BOARD_LIMITS[kind];
		if (cloned.length <= limit) return cloned;
		return [...cloned].sort((a, b) => a.updatedAt - b.updatedAt || a.createdAt - b.createdAt).slice(-limit);
	};
	const lineage = source.origin
		? `carry-forward 继承自分工 ${source.assignmentId}（源 origin: ${source.origin}）`
		: `carry-forward 继承自分工 ${source.assignmentId}`;
	return {
		engineId: source.engineId,
		memberId: input.memberId,
		assignmentId: input.assignmentId,
		goal: input.goal.slice(0, LOCAL_BOARD_MAX_GOAL_CHARS),
		origin: normalizeOrigin(`${input.origin}；${lineage}`),
		facts: carryItems("fact", source.facts),
		intents: carryItems("intent", source.intents),
		deadEnds: carryItems("dead_end", source.deadEnds),
		hints: carryItems("hint", source.hints),
		revision: source.revision + 1,
		createdAt: now,
		updatedAt: now,
	};
}

function clipText(raw: string, max: number): string {
	const text = raw.replace(/\s+/g, " ").trim();
	return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

function escapeRegExp(raw: string): string {
	return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Drop a leading label or key repeated in content so compact digest lines do
 * not spend half their budget saying `[dead_end] key: dead end: key`.
 * The key was normalized (spaces -> dashes), so compare separators loosely.
 */
function stripRepeatedKey(key: string, content: string): string {
	let rest = content.replace(/\s+/g, " ").trim();
	const keyPattern = key
		.split(/[\s-]+/)
		.filter(Boolean)
		.map(escapeRegExp)
		.join("[\\s-]+");
	if (!keyPattern) return rest;
	for (let pass = 0; pass < 3; pass += 1) {
		const before = rest;
		rest = rest.replace(
			new RegExp(
				`^(?:(?:probe|try|test|check|fact|intent|hint|dead[_ ]?end|lead)\\s*[:：\\-]?\\s*)?${keyPattern}(?:\\s*[:：,，\\-–—]|\\s+)?`,
				"i",
			),
			"",
		);
		if (rest === before) break;
	}
	return rest.trim();
}

/** Extract a trailing `=> next1, next2` leads clause when present (keep it intact). */
function extractLeads(content: string): { prefix: string; leads: string } | null {
	const index = content.lastIndexOf("=>");
	if (index < 0) return null;
	const leads = content
		.slice(index + 2)
		.replace(/\s+/g, " ")
		.trim();
	if (!leads) return null;
	return { prefix: content.slice(0, index).replace(/\s+/g, " ").trim(), leads };
}

function sortRecency(items: readonly SentinelSwarmLocalBoardItem[]): SentinelSwarmLocalBoardItem[] {
	return [...items].sort(
		(a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.key.localeCompare(b.key),
	);
}

function sortIntents(intents: readonly SentinelSwarmLocalBoardItem[]): SentinelSwarmLocalBoardItem[] {
	const open = sortRecency(intents.filter((item) => item.status !== "blocked"));
	const blocked = sortRecency(intents.filter((item) => item.status === "blocked"));
	return [...open, ...blocked];
}

function compactItemLine(kind: SentinelSwarmLocalBoardItemKind, item: SentinelSwarmLocalBoardItem): string {
	if (kind === "fact") {
		const leads = extractLeads(item.content);
		if (leads) {
			const prefix = stripRepeatedKey(item.key, leads.prefix);
			let prefixText = clipText(prefix, 96);
			let leadsText = clipText(leads.leads, 96);
			const build = (): string => `- ${item.key}${prefixText ? `: ${prefixText}` : ""} => ${leadsText}`;
			let line = build();
			if (line.length > 180) {
				const beforeLeads = `- ${item.key}${prefixText ? `: ${prefixText}` : ""} => `.length;
				if (beforeLeads + 1 <= 180) {
					leadsText = clipText(leads.leads, 180 - beforeLeads);
				} else {
					const bare = `- ${item.key} => `.length;
					prefixText = prefix ? clipText(prefix, Math.max(0, 180 - bare - 1)) : "";
					const fixed = `- ${item.key}${prefixText ? `: ${prefixText}` : ""} => `.length;
					leadsText = clipText(leads.leads, Math.max(0, 180 - fixed));
				}
				line = build();
				if (line.length > 180) line = `${line.slice(0, 179)}…`;
			}
			return line;
		}
		const rest = stripRepeatedKey(item.key, item.content);
		return rest ? `- ${item.key}: ${clipText(rest, 120)}` : `- ${item.key}`;
	}
	const rest = stripRepeatedKey(item.key, item.content);
	const maxContent = kind === "intent" ? 72 : kind === "dead_end" ? 56 : 48;
	if (kind === "intent" && item.status === "blocked") {
		const requires = item.requires && item.requires.length > 0 ? ` 需 ${item.requires.join(",")}` : "";
		const head = `- ${item.key} [阻塞${requires}]`;
		return rest ? `${head}: ${clipText(rest, maxContent)}` : head;
	}
	return rest ? `- ${item.key}: ${clipText(rest, maxContent)}` : `- ${item.key}`;
}

function clipKey(key: string, max = 28): string {
	return key.length > max ? `${key.slice(0, Math.max(0, max - 1))}…` : key;
}

function buildKeyIndexLine(keys: readonly string[], budget: number): { line: string; shown: number } {
	if (keys.length === 0 || budget <= 4) return { line: "", shown: 0 };
	const prefix = "- 键：";
	if (budget <= prefix.length + 1) return { line: "", shown: 0 };
	let line = prefix;
	let shown = 0;
	for (const key of keys) {
		const clipped = clipKey(key);
		const separator = shown > 0 ? "、" : "";
		const candidate = `${line}${separator}${clipped}`;
		const remainingAfter = keys.length - shown - 1;
		const reserve = remainingAfter > 0 ? `…(+${keys.length - shown})`.length : 0;
		if (candidate.length + reserve > budget) break;
		line = candidate;
		shown += 1;
	}
	if (shown === 0) {
		const first = clipKey(keys[0] as string);
		const room = budget - prefix.length;
		if (room <= 1) return { line: "", shown: 0 };
		line = `${prefix}${clipText(first, room)}`;
		shown = 1;
	}
	const remaining = keys.length - shown;
	if (remaining > 0) {
		const suffix = `…(+${remaining})`;
		if (line.length + suffix.length <= budget) line += suffix;
		else line = `${line.slice(0, Math.max(0, budget - suffix.length))}${suffix}`;
	}
	return { line: line.length <= budget ? line : line.slice(0, budget), shown };
}

function renderDigestSection(input: {
	title: string;
	kind: SentinelSwarmLocalBoardItemKind;
	lines: readonly string[];
	keys: readonly string[];
	budget: number;
}): { lines: string[]; included: string[]; overflow: string[] } {
	const { title, kind, lines, keys, budget } = input;
	if (lines.length === 0) return { lines: [], included: [], overflow: [] };
	if (budget <= 0) return { lines: [], included: [], overflow: [...keys] };
	const out: string[] = [];
	const included: string[] = [];
	let overflow: string[] = [];
	let used = 0;
	const push = (line: string): boolean => {
		const addition = line.length + (out.length > 0 ? 1 : 0);
		if (used + addition > budget) return false;
		out.push(line);
		used += addition;
		return true;
	};
	if (title) push(title);
	for (let index = 0; index < lines.length; index += 1) {
		if (!push(lines[index] as string)) {
			overflow = keys.slice(index);
			break;
		}
		included.push(keys[index] as string);
	}
	if (overflow.length > 0) {
		const maxPointer = `- …另有 ${keys.length} 条（local_board action=get kind=${kind}）`;
		const canFitFullPointer = budget >= maxPointer.length + (title ? title.length + 1 : 0);
		if (canFitFullPointer) {
			// Drop trailing detail lines (moving them into overflow) so the
			// actionable full pointer always fits instead of falling back.
			while (included.length > 0) {
				const pointer = `- …另有 ${overflow.length} 条（local_board action=get kind=${kind}）`;
				const addition = pointer.length + (out.length > 0 ? 1 : 0);
				if (used + addition <= budget) break;
				const removedLine = out.pop();
				const removedKey = included.pop();
				if (removedLine === undefined || removedKey === undefined) break;
				overflow.unshift(removedKey);
				used = out.reduce((sum, line) => sum + line.length, 0) + Math.max(0, out.length - 1);
			}
			push(`- …另有 ${overflow.length} 条（local_board action=get kind=${kind}）`);
		} else {
			const pointer = `- …另有 ${overflow.length} 条（local_board action=get kind=${kind}）`;
			const shortPointer = `- …另有 ${overflow.length} 条（get kind=${kind}）`;
			if (!push(pointer)) push(shortPointer);
		}
	}
	return { lines: out, included, overflow };
}

/**
 * Structured companion to `formatLocalBoardDigest`: renders the compact v4
 * prompt digest and reports which item keys made it into each section versus
 * which overflowed, so metrics and the offline bench do not parse text.
 */
export function formatLocalBoardDigestParts(
	board: SentinelSwarmLocalBoard,
	options: { mirrorPath?: string | null; maxChars?: number; assignmentTitle?: string; note?: string } = {},
): LocalBoardDigestParts {
	const maxChars = options.maxChars ?? LOCAL_BOARD_DIGEST_MAX_CHARS;
	const emptyMap = (): Record<SentinelSwarmLocalBoardItemKind, string[]> => ({
		fact: [],
		intent: [],
		dead_end: [],
		hint: [],
	});
	const allItemsEmpty =
		board.facts.length === 0 && board.intents.length === 0 && board.deadEnds.length === 0 && board.hints.length === 0;
	if (allItemsEmpty) {
		const base = "【私有小黑板】空；用 local_board（items 批量）记录 fact/dead_end/intent";
		const frame = "【私有小黑板】空";
		let text: string;
		if (options.mirrorPath) {
			const mirrorLine = `镜像:${options.mirrorPath}`;
			if (base.length + 1 + mirrorLine.length <= maxChars) text = `${base}；${mirrorLine}`;
			else if (frame.length + 1 + mirrorLine.length <= maxChars) text = `${frame}；${mirrorLine}`;
			else text = mirrorLine;
		} else {
			text = base.length <= maxChars ? base : base.slice(0, maxChars);
		}
		return { text, included: emptyMap(), overflow: emptyMap(), chars: text.length };
	}
	const titleLine = `【私有小黑板 ${board.assignmentId} · rev ${board.revision}】`;
	const noteLine = options.note ? clipText(options.note, 80) : "";
	const mirrorLine = options.mirrorPath ? `镜像:${options.mirrorPath}` : "";
	const tail = "使用：local_board（items 批量）；收尾/压缩前先刷新 fact/intent。";
	// Prefer title + note + mirror + tail; drop the note and then the title
	// before ever clipping the mirror path, which is the authoritative pointer.
	// Mirror-bearing candidates always win over a shorter title-only head, so a
	// tight budget never silently drops the mirror pointer.
	const fitsWithTail = (lines: string[]): boolean => lines.join("\n").length + 1 + tail.length <= maxChars;
	const fitsHead = (lines: string[]): boolean => lines.join("\n").length <= maxChars;
	let headLines: string[];
	if (mirrorLine) {
		const mirrorCandidates: string[][] = [];
		if (noteLine) mirrorCandidates.push([titleLine, noteLine, mirrorLine]);
		mirrorCandidates.push([titleLine, mirrorLine], [mirrorLine]);
		headLines = mirrorCandidates.find(fitsWithTail) ?? mirrorCandidates.find(fitsHead) ?? [mirrorLine];
	} else {
		const plainCandidates: string[][] = [];
		if (noteLine) plainCandidates.push([titleLine, noteLine]);
		plainCandidates.push([titleLine]);
		headLines = plainCandidates.find(fitsWithTail) ?? plainCandidates.find(fitsHead) ?? [titleLine];
	}
	const headText = headLines.join("\n");
	// Reserve separators between head, up to four section chunks, and tail.
	const available = Math.max(0, maxChars - headText.length - tail.length - 6);
	const intentsBudget = Math.min(Math.floor(available * 0.28), 360);
	const deadBudget = Math.min(Math.floor(available * 0.34), 460);
	const hintsBudget = Math.min(Math.floor(available * 0.08), 80);

	const intents = sortIntents(board.intents);
	const deadEnds = sortRecency(board.deadEnds);
	const hints = sortRecency(board.hints);
	const facts = sortRecency(board.facts);
	const factKeys = facts.map((item) => item.key);
	const included = emptyMap();
	const overflow = emptyMap();
	const addSection = (
		kind: SentinelSwarmLocalBoardItemKind,
		title: string,
		items: SentinelSwarmLocalBoardItem[],
		budget: number,
	): { chunk: string | null; length: number } => {
		if (items.length === 0) return { chunk: null, length: 0 };
		const lines = items.map((item) => compactItemLine(kind, item));
		const keys = items.map((item) => item.key);
		const rendered = renderDigestSection({ title, kind, lines, keys, budget });
		included[kind].push(...rendered.included);
		overflow[kind].push(...rendered.overflow);
		if (rendered.lines.length > 0) {
			const chunk = rendered.lines.join("\n");
			return { chunk, length: chunk.length };
		}
		return { chunk: null, length: 0 };
	};

	const intentsRendered = addSection("intent", `未完成意图(${intents.length})：`, intents, intentsBudget);
	const emptyIntentsChunk =
		intents.length === 0 && intentsBudget >= "未完成意图：暂无".length ? "未完成意图：暂无" : null;
	const deadRendered = addSection("dead_end", `已排除死路(${deadEnds.length}，勿重试)：`, deadEnds, deadBudget);
	const hintsRendered = addSection("hint", `提示/线索(${hints.length})：`, hints, hintsBudget);
	// Any budget left unused by the smaller sections rolls over to facts, so the
	// total digest budget is actually used while keeping key index ≤30% of factsBudget.
	const usedByOtherSections =
		intentsRendered.length + (emptyIntentsChunk?.length ?? 0) + deadRendered.length + hintsRendered.length;
	const factsBudget = Math.max(0, available - usedByOtherSections);
	const chunks: string[] = [];
	if (intentsRendered.chunk) chunks.push(intentsRendered.chunk);
	else if (emptyIntentsChunk) chunks.push(emptyIntentsChunk);
	if (deadRendered.chunk) chunks.push(deadRendered.chunk);
	if (facts.length > 0) {
		if (factsBudget <= 0) {
			overflow.fact.push(...factKeys);
		} else {
			const factsTitle = `已确认事实(${facts.length})：`;
			const factLines = facts.map((item) => compactItemLine("fact", item));
			if (factsTitle.length > factsBudget) {
				overflow.fact.push(...factKeys);
			} else {
				const keyIndexBudget = Math.min(Math.floor(factsBudget * 0.3), factsBudget);
				const keyIndex = buildKeyIndexLine(factKeys, keyIndexBudget);
				const sectionLines: string[] = [factsTitle];
				let used = factsTitle.length;
				if (keyIndex.line) {
					sectionLines.push(keyIndex.line);
					used += keyIndex.line.length + 1;
				}
				const detailBudget = Math.max(0, factsBudget - used - (sectionLines.length > 0 ? 1 : 0));
				const details = renderDigestSection({
					title: "",
					kind: "fact",
					lines: factLines,
					keys: factKeys,
					budget: detailBudget,
				});
				// Every key named in the compact index is visible in the digest text,
				// even when its detail line overflows; count both as included.
				const includedFactKeys = new Set<string>([...factKeys.slice(0, keyIndex.shown), ...details.included]);
				for (const key of factKeys) {
					if (includedFactKeys.has(key)) included.fact.push(key);
					else overflow.fact.push(key);
				}
				sectionLines.push(...details.lines);
				chunks.push(sectionLines.join("\n"));
			}
		}
	}
	if (hintsRendered.chunk) chunks.push(hintsRendered.chunk);

	let text = [headText, ...chunks, tail].filter(Boolean).join("\n");
	if (text.length > maxChars) {
		const bodyBudget = Math.max(0, maxChars - headText.length - tail.length - 2);
		let used = 0;
		const kept: string[] = [];
		for (const chunk of chunks) {
			const addition = chunk.length + (kept.length > 0 ? 1 : 0);
			if (used + addition <= bodyBudget) {
				kept.push(chunk);
				used += addition;
			}
		}
		text = [headText, ...kept, tail].filter(Boolean).join("\n");
		if (text.length > maxChars) text = headText.length > maxChars ? headText : text.slice(0, maxChars);
	}
	return { text, included, overflow, chars: text.length };
}

/**
 * Compact one-line digest pointer used when a member's multi-board digest
 * signature is unchanged since the last full digest injection. Keeps the full
 * mirror path intact while naming revision, counts, top intent/dead end, and
 * the other owned boards count.
 */
export function formatLocalBoardPointer(input: {
	board: SentinelSwarmLocalBoard | undefined;
	mirrorPath?: string | null;
	otherBoardsCount?: number;
}): string {
	const { board, mirrorPath, otherBoardsCount } = input;
	if (!board) {
		return `【私有小黑板 · 未变更】空${mirrorPath ? `；镜像:${mirrorPath}` : ""}`;
	}
	const topIntent = sortIntents(board.intents)[0];
	const topDeadEnd = sortRecency(board.deadEnds)[0];
	const pointerItem = (kind: SentinelSwarmLocalBoardItemKind, item: SentinelSwarmLocalBoardItem): string => {
		const rest = stripRepeatedKey(item.key, item.content);
		const meta = kind === "intent" && item.status === "blocked" ? "[阻塞]" : "";
		return `${item.key}${meta}${rest ? `: ${clipText(rest, 28)}` : ""}`;
	};
	const intentText = topIntent ? pointerItem("intent", topIntent) : "无";
	const deadText = topDeadEnd ? pointerItem("dead_end", topDeadEnd) : "无";
	const counts = `${board.facts.length}/${board.intents.length}/${board.deadEnds.length}/${board.hints.length}`;
	const extra = otherBoardsCount && otherBoardsCount > 0 ? `；另有 ${otherBoardsCount} 个分工板` : "";
	return `【私有小黑板 · 未变更】${board.assignmentId} · rev ${board.revision} · F/I/D/H=${counts}；当前意图:${intentText}；最近死路:${deadText}；完整摘要此前已注入；用 local_board 刷新${extra}${mirrorPath ? `；镜像:${mirrorPath}` : ""}`;
}

/**
 * Compact prompt digest for one assignment board (v4): recency-ordered,
 * preserving both fact values and `=>` leads, compact clipped key index,
 * blocked intents, actionable overflow pointers and a stable mirror path.
 */
export function formatLocalBoardDigest(
	board: SentinelSwarmLocalBoard,
	options: { mirrorPath?: string | null; maxChars?: number; assignmentTitle?: string; note?: string } = {},
): string {
	return formatLocalBoardDigestParts(board, options).text;
}

/** Full human-readable markdown mirror written into the member workspace. */
export function formatLocalBoardMarkdown(
	boards: readonly SentinelSwarmLocalBoard[],
	options: { memberName: string; engineName: string; assignmentTitles?: Record<string, string> } = {
		memberName: "",
		engineName: "",
	},
): string {
	const lines: string[] = [
		`# 私有小黑板（@${options.memberName}${options.engineName ? ` · ${options.engineName}` : ""}）`,
		"",
		"本文件是执行者私有小黑板的只读镜像，隔离于全局大黑板；工具与存储层仅本执行者与其本地子代理可见（文件系统权限仍受工作区/容器约束）。",
		"修改请通过 local_board 工具；直接改本文件不会写回存储。",
		"",
	];
	if (boards.length === 0) {
		lines.push("（尚无归属分工的私有小黑板记录）");
		return lines.join("\n");
	}
	for (const board of boards) {
		const title = options.assignmentTitles?.[board.assignmentId];
		lines.push(
			`## 分工 ${board.assignmentId}${title ? `「${title}」` : ""}`,
			"",
			`- revision: ${board.revision}`,
			`- updatedAt: ${new Date(board.updatedAt).toISOString()}`,
			`- goal: ${board.goal || "（未设置）"}`,
			`- origin: ${board.origin || "（无）"}`,
			"",
		);
		for (const kind of ["intent", "dead_end", "hint", "fact"] as const) {
			const items = localBoardItemsFor(board, kind);
			lines.push(`### ${KIND_LABELS[kind]}（${kind}，${items.length}）`, "");
			if (items.length === 0) {
				lines.push("（无）", "");
				continue;
			}
			for (const item of items) {
				const meta: string[] = [];
				if (item.status === "blocked") {
					meta.push(`阻塞${item.requires && item.requires.length > 0 ? ` 需 ${item.requires.join(",")}` : ""}`);
				}
				if (item.source) meta.push(item.source);
				const suffix = meta.length > 0 ? ` [${meta.join("，")}]` : "";
				lines.push(
					`- \`${item.key}\` (${new Date(item.updatedAt).toISOString()})${suffix}: ${item.content.replace(/\n/g, " ")}`,
				);
			}
			lines.push("");
		}
	}
	return lines.join("\n");
}

/** JSON mirror for tools or scripts that prefer structured data. */
export function formatLocalBoardJson(
	boards: readonly SentinelSwarmLocalBoard[],
	options: { memberName: string; engineName: string } = { memberName: "", engineName: "" },
): string {
	return JSON.stringify(
		{
			member: options.memberName,
			engine: options.engineName,
			updatedAt: boards.reduce((latest, board) => Math.max(latest, board.updatedAt), 0),
			boards: boards.map((board) => ({
				assignmentId: board.assignmentId,
				goal: board.goal,
				origin: board.origin,
				revision: board.revision,
				updatedAt: board.updatedAt,
				facts: board.facts,
				intents: board.intents,
				deadEnds: board.deadEnds,
				hints: board.hints,
			})),
		},
		null,
		2,
	);
}
