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
	fact: 20,
	intent: 20,
	dead_end: 15,
	hint: 10,
};

export const LOCAL_BOARD_MAX_ITEM_CHARS = 500;
export const LOCAL_BOARD_MAX_GOAL_CHARS = 300;
export const LOCAL_BOARD_MAX_KEY_CHARS = 64;
export const LOCAL_BOARD_MAX_ORIGIN_CHARS = 400;

/** Prompt digest budget (~1-1.5k chars) so wake and system prompts stay compact. */
export const LOCAL_BOARD_DIGEST_MAX_CHARS = 1400;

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

/** Upsert one item by (kind, key) on a board copy. Refuses growth past the per-kind limit. */
export function upsertLocalBoardItemOnBoard(
	board: SentinelSwarmLocalBoard,
	input: { kind: SentinelSwarmLocalBoardItemKind; key: string; content: string },
	now = Date.now(),
): SentinelSwarmLocalBoard {
	const key = normalizeLocalBoardKey(input.key);
	const content = validateLocalBoardContent(input.content);
	const arrayKey = KIND_ARRAY_KEYS[input.kind];
	const items = board[arrayKey];
	const existingIndex = items.findIndex((item) => item.key.toLowerCase() === key.toLowerCase());
	if (existingIndex >= 0) {
		const existing = items[existingIndex] as SentinelSwarmLocalBoardItem;
		const nextItems = [...items];
		nextItems[existingIndex] = { ...existing, key, content, updatedAt: now };
		return {
			...board,
			[arrayKey]: nextItems,
			revision: board.revision + 1,
			updatedAt: now,
		};
	}
	const limit = LOCAL_BOARD_LIMITS[input.kind];
	if (items.length >= limit) {
		throw new Error(
			`${KIND_LABELS[input.kind]}已达上限（${limit} 条）：请先 remove 旧的 ${input.kind} 或更新已有 key，再写入新条目。`,
		);
	}
	const item: SentinelSwarmLocalBoardItem = { key, content, createdAt: now, updatedAt: now };
	return {
		...board,
		[arrayKey]: [...items, item],
		revision: board.revision + 1,
		updatedAt: now,
	};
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

/**
 * Close one open intent and record its conclusion as a fact in one step.
 * Throws when the intent key is absent or when the fact cannot be written
 * (invalid content, fact cap reached); callers run it in a transaction so a
 * failure leaves the intent and fact buckets untouched.
 */
export function concludeLocalBoardIntentOnBoard(
	board: SentinelSwarmLocalBoard,
	input: { intentKey: string; factKey?: string; content: string },
	now = Date.now(),
): SentinelSwarmLocalBoard {
	const intentKey = normalizeLocalBoardKey(input.intentKey);
	const existing = board.intents.find((item) => item.key.toLowerCase() === intentKey.toLowerCase());
	if (!existing) {
		throw new Error(`意图 [intent:${intentKey}] 不存在：请先确认要结案的 intent key`);
	}
	const withoutIntent = removeLocalBoardItemOnBoard(board, { kind: "intent", key: existing.key }, now).board;
	const factKey = input.factKey?.trim() ? normalizeLocalBoardKey(input.factKey) : existing.key;
	const withFact = upsertLocalBoardItemOnBoard(
		withoutIntent,
		{ kind: "fact", key: factKey, content: input.content },
		now,
	);
	// One atomic conclude counts as one revision bump, matching batch upsert semantics.
	return { ...withFact, revision: board.revision + 1, updatedAt: now };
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
					latestByKey.set(dedupe, { ...item });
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
	const inheritedGoal = snapshot.goal.trim();
	return {
		...snapshot,
		memberId: input.memberId,
		assignmentId: input.assignmentId,
		goal: inheritedGoal ? inheritedGoal.slice(0, LOCAL_BOARD_MAX_GOAL_CHARS) : input.goal,
		origin: normalizeOrigin(`${input.origin}；fork 继承自 @${input.sourceMemberName}（独立副本）`),
		facts: snapshot.facts.map((item) => ({ ...item })),
		intents: snapshot.intents.map((item) => ({ ...item })),
		deadEnds: snapshot.deadEnds.map((item) => ({ ...item })),
		hints: snapshot.hints.map((item) => ({ ...item })),
		revision: snapshot.revision + 1,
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

function compactItemLine(
	kind: SentinelSwarmLocalBoardItemKind,
	item: SentinelSwarmLocalBoardItem,
	maxContent: number,
): string {
	const leads = kind === "fact" ? extractLeads(item.content) : null;
	if (leads) {
		return `- ${item.key} => ${clipText(leads.leads, maxContent)}`;
	}
	const rest = stripRepeatedKey(item.key, item.content);
	return rest ? `- ${item.key}: ${clipText(rest, maxContent)}` : `- ${item.key}`;
}

function renderDigestSection(
	title: string,
	lines: readonly string[],
	budget: number,
	keys?: readonly string[],
): string[] {
	if (lines.length === 0 || budget <= 0) return [];
	const out = [title];
	let used = title.length;
	let rendered = 0;
	let overflow = 0;
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index] as string;
		if (used + line.length + 1 > budget) {
			overflow = lines.length - index;
			break;
		}
		out.push(line);
		used += line.length + 1;
		rendered += 1;
	}
	if (overflow > 0) {
		// Low-budget sections still show compact keys when no full item line fits.
		if (rendered === 0 && keys && keys.length > 0) {
			const room = budget - used;
			const prefix = "- 键：";
			if (room > prefix.length + 2) {
				let keyText = "";
				for (const key of keys) {
					const candidate = keyText ? `${keyText}、${key}` : key;
					if (prefix.length + candidate.length > room - 1) break;
					keyText = candidate;
				}
				if (keyText) {
					const suffix = keyText.length < keys.join("、").length ? "…" : "";
					out.push(`${prefix}${keyText}${suffix}`.slice(0, room));
					rendered += 1;
				}
			}
		}
		if (rendered === 0) return [];
		out.push(`- …另有 ${overflow} 条见镜像`);
	}
	return out;
}

/**
 * Compact prompt digest (bounded ~1-1.5k chars). The header, mirror path and
 * usage line are reserved first so they are never truncated; each section then
 * gets its own budget with an explicit overflow pointer instead of cutting off
 * later sections. Facts keep a compact key index + each fact's `=> leads`
 * tail so a compacted executor still knows which nodes were confirmed and
 * where to go next. Full snapshot lives in the workspace mirror file.
 */
export function formatLocalBoardDigest(
	board: SentinelSwarmLocalBoard,
	options: { mirrorPath?: string | null; maxChars?: number; assignmentTitle?: string; note?: string } = {},
): string {
	const maxChars = options.maxChars ?? LOCAL_BOARD_DIGEST_MAX_CHARS;
	const mirrorLine = options.mirrorPath ? `完整快照镜像：${options.mirrorPath}` : "";
	const head: string[] = [
		`【执行者私有小黑板（隔离，仅本执行者与本分工可见）】分工 ${board.assignmentId}${options.assignmentTitle ? `「${clipText(options.assignmentTitle, 40)}」` : ""} · rev ${board.revision}`,
	];
	if (options.note) head.push(clipText(options.note, 180));
	if (board.goal.trim()) head.push(`目标：${clipText(board.goal, 120)}`);
	if (board.origin.trim()) head.push(`来源：${clipText(board.origin, 80)}`);
	// Mirror path is always emitted in the head so budget pressure cannot drop it.
	if (mirrorLine) head.push(mirrorLine);
	const tail = "使用：local_board 读写（可 items 批量）；长日志写文件引用路径；收尾/压缩前先刷新 fact/intent。";
	const headText = head.join("\n");
	const intentKeys = board.intents.map((item) => item.key);
	const deadKeys = board.deadEnds.map((item) => item.key);
	const hintKeys = board.hints.map((item) => item.key);
	const factKeys = board.facts.map((item) => item.key);
	// Very small budgets drop note/goal/origin before they could truncate the
	// mirror path or usage line, but still keep a compact key line when room allows.
	const minimalHead = [`【私有小黑板】${board.assignmentId}`, mirrorLine].filter(Boolean).join("\n");
	if (headText.length + tail.length + 4 > maxChars) {
		const allKeys = [...intentKeys, ...deadKeys, ...factKeys, ...hintKeys];
		const roomForKeys = maxChars - minimalHead.length - tail.length - 2;
		let keysLine = "";
		if (roomForKeys > 6 && allKeys.length > 0) {
			const prefix = "键：";
			let keyText = "";
			for (const key of allKeys) {
				const candidate = keyText ? `${keyText}、${key}` : key;
				if (prefix.length + candidate.length > roomForKeys - 1) break;
				keyText = candidate;
			}
			if (keyText) {
				const suffix = keyText.length < allKeys.join("、").length ? "…" : "";
				keysLine = `${prefix}${keyText}${suffix}`;
			}
		}
		const withKeys = [minimalHead, keysLine, tail].filter(Boolean).join("\n");
		if (withKeys.length <= maxChars) return withKeys;
		const minimal = [minimalHead, tail].join("\n");
		if (minimal.length <= maxChars) return minimal;
		if (mirrorLine && mirrorLine.length <= maxChars) {
			return `${mirrorLine}\n${tail}`.slice(0, maxChars);
		}
		return (mirrorLine || tail).slice(0, Math.max(0, maxChars));
	}
	// Reserve room for section overflow pointers so the final assembly can never
	// cut the head (mirror path) or tail (usage) off; keep a share available for
	// sections when the budget is small.
	const available = maxChars - headText.length - tail.length - 2;
	const sectionBudget = Math.max(0, available - Math.min(180, Math.floor(available * 0.25)));

	const intentLines = board.intents.map((item) => compactItemLine("intent", item, 88));
	const deadLines = board.deadEnds.map((item) => compactItemLine("dead_end", item, 64));
	const hintLines = board.hints.map((item) => compactItemLine("hint", item, 60));
	const factLines = board.facts.map((item) => compactItemLine("fact", item, 72));

	const intentsBudget = Math.min(Math.floor(sectionBudget * 0.3), 360);
	const deadBudget = Math.min(Math.floor(sectionBudget * 0.34), 420);
	const hintsBudget = Math.min(Math.floor(sectionBudget * 0.1), 100);
	const factsBudget = Math.max(0, sectionBudget - intentsBudget - deadBudget - hintsBudget);

	const sectionChunks: string[] = [];
	const pushChunk = (lines: string[]): void => {
		if (lines.length === 0) return;
		sectionChunks.push(lines.join("\n"));
	};

	if (board.intents.length > 0) {
		pushChunk(renderDigestSection(`未完成意图(${board.intents.length})：`, intentLines, intentsBudget, intentKeys));
	} else if (intentsBudget >= 30) {
		pushChunk(["未完成意图：暂无（如仍有未探索方向，请用 local_board 写入 intent）"]);
	}
	pushChunk(renderDigestSection(`已排除死路(${board.deadEnds.length}，勿重试)：`, deadLines, deadBudget, deadKeys));
	if (board.facts.length > 0 && factsBudget > 0) {
		const factsHeader = `已确认事实(${board.facts.length})：`;
		const factSectionLines = [factsHeader];
		let used = factsHeader.length;
		// Compact key index first: every key stays visible even if detail lines overflow.
		const keyIndexLine = `- 键：${factKeys.join("、")}`;
		if (used + keyIndexLine.length + 1 <= factsBudget) {
			factSectionLines.push(keyIndexLine);
			used += keyIndexLine.length + 1;
		}
		const detailBudget = Math.max(0, factsBudget - used);
		const details = renderDigestSection("", factLines, detailBudget, factKeys).filter(Boolean);
		factSectionLines.push(...details);
		if (factSectionLines.length > 1) pushChunk(factSectionLines);
	}
	pushChunk(renderDigestSection(`提示/线索(${board.hints.length})：`, hintLines, hintsBudget, hintKeys));

	const body = sectionChunks.join("\n");
	const assembled = [headText, body, tail].filter(Boolean).join("\n");
	if (assembled.length <= maxChars) return assembled;
	// Last-resort guard: keep head + tail and as many whole sections as fit; never drop the mirror path.
	const bodyBudget = maxChars - headText.length - tail.length - 2;
	if (bodyBudget <= 0) return [headText, tail].join("\n").slice(0, Math.max(0, maxChars));
	let used = 0;
	const kept: string[] = [];
	for (const chunk of sectionChunks) {
		const addition = chunk.length + (kept.length > 0 ? 1 : 0);
		if (used + addition <= bodyBudget) {
			kept.push(chunk);
			used += addition;
		}
	}
	return [headText, kept.join("\n"), tail].filter(Boolean).join("\n");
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
				lines.push(
					`- \`${item.key}\` (${new Date(item.updatedAt).toISOString()}): ${item.content.replace(/\n/g, " ")}`,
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
			updatedAt: Date.now(),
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
