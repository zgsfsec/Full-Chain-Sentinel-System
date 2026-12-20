/**
 * The playbook library's agent-facing tools: search and read, nothing else.
 *
 * The cards live in the config directory and never enter the project container.
 * What the agent gets back from `playbook_read` is text to follow, so both tool
 * descriptions say a card is a method, not something that runs from here: its
 * steps still go through the agent's own tools and gates, and the step that
 * would affect the target is one to clear with the operator first.
 */

import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { SentinelPlaybook } from "./protocol.ts";

/** Longest tool output handed back for one card. */
const MAX_TOOL_OUTPUT = 12000;

/**
 * Ceiling for one batched `playbook_read`. A card runs a few thousand
 * characters; two full cards are already a slice of context, and a model that
 * needs a third can ask again.
 */
const MAX_BATCH_OUTPUT = 24000;

/** Ids one `playbook_read` call is meant to carry; the schema states the same limit. */
const MAX_BATCH_IDS = 2;

/** Cards one search answer lists; the library is small and a longer list is not read. */
const MAX_SEARCH_RESULTS = 20;

function clip(text: string): string {
	if (text.length <= MAX_TOOL_OUTPUT) return text;
	return `${text.slice(0, MAX_TOOL_OUTPUT)}\n…（输出已截断，共 ${text.length} 字符）`;
}

const searchSchema = Type.Object({
	search: Type.Optional(
		Type.String({
			description:
				"One case-insensitive substring matched against the card's id, name, tags and the line saying when it applies, e.g. 'fastjson', 'deserialization' or 'Java'. Not a natural-language query.",
		}),
	),
	tag: Type.Optional(Type.String({ description: "Exact tag match, e.g. 'Java' or 'RCE'" })),
});

const readSchema = Type.Object({
	ids: Type.Array(Type.String({ minLength: 1 }), {
		minItems: 1,
		maxItems: MAX_BATCH_IDS,
		description: `Card ids from <available_playbooks>, playbook_search or a 【知识库提示】, e.g. ["fastjson"]. One call reads up to ${MAX_BATCH_IDS}.`,
	}),
});

/** What the tools read: the enabled cards, read fresh each call so an edit applies at once. */
export interface PlaybookToolSource {
	/** Enabled cards, in the stored order; bodies are not read. */
	list(): SentinelPlaybook[];
	/** The body of one card, or null when its file is gone. */
	read(id: string): string | null;
	/** Called after a successful read with the ids actually returned (best-effort; errors are swallowed). */
	onRead?(ids: string[]): void;
}

interface SearchDetails {
	ok: boolean;
	count: number;
}

interface ReadDetails {
	ok: boolean;
	/** Ids whose card is in this answer. */
	ids: string[];
	/** Ids that are not in the library, or are switched off. */
	missing: string[];
	/** Ids that exist but did not fit in this answer's output budget. */
	omitted: string[];
}

export function createPlaybookTools(source: PlaybookToolSource): ToolDefinition[] {
	const search = defineTool({
		name: "playbook_search",
		label: "Search playbooks",
		description:
			"Search the operator's playbook cards (打法卡) by keyword or tag, and get back card ids with the line saying when each applies. Use it when a target's responses point at a product, a framework or a class of vulnerability and you want the operator's method for it, and when a 【知识库提示】 names a card. A card is a method to carry out with your own tools, not something that runs from here. Read a card with playbook_read.",
		promptSnippet: "Search the operator's playbook cards for one that matches what the target shows",
		promptGuidelines: [
			"When a target's responses point at a product, framework or vulnerability class, or a 【知识库提示】 names a card, read the card with playbook_read before working out an approach from scratch",
			"A card's verify step is where to stop: going past it towards exploitation is the operator's call, and every step still goes through your own tools and approvals",
		],
		parameters: searchSchema,
		async execute(_toolCallId, params): Promise<AgentToolResult<SearchDetails>> {
			const needle = params.search?.trim().toLocaleLowerCase() ?? "";
			const tag = params.tag?.trim().toLocaleLowerCase() ?? "";
			const matches = source
				.list()
				.filter((playbook) => {
					if (tag && !playbook.tags.some((item) => item.toLocaleLowerCase() === tag)) return false;
					if (!needle) return true;
					return [playbook.id, playbook.name, playbook.when, ...playbook.tags]
						.join("\n")
						.toLocaleLowerCase()
						.includes(needle);
				})
				.slice(0, MAX_SEARCH_RESULTS);
			if (matches.length === 0) {
				return { content: [{ type: "text", text: "打法库里没有匹配的打法卡。" }], details: { ok: true, count: 0 } };
			}
			const lines = matches.map((playbook) => {
				const tags = playbook.tags.length > 0 ? ` | ${playbook.tags.join(",")}` : "";
				return `${playbook.id} | ${playbook.name}${tags}\n  适用：${playbook.when}`;
			});
			return {
				content: [
					{
						type: "text",
						text: `打法库 ${matches.length} 张匹配（id | 名称 | 标签；下一行是适用情况）：\n${lines.join("\n")}\n\n用 playbook_read 按 id 取完整打法。`,
					},
				],
				details: { ok: true, count: matches.length },
			};
		},
	});

	const read = defineTool({
		name: "playbook_read",
		label: "Read playbooks",
		description: `Read playbook cards in full, by id: when the card applies, a short summary, and the method. Pass up to ${MAX_BATCH_IDS} ids to get them in one call; ids that are not in the library are reported back by name. A card is a method to carry out with your own tools — nothing runs from the library — and its steps still go through your own commands and approvals.`,
		promptSnippet: "Read one or more playbook cards in full",
		promptGuidelines: [`Read up to ${MAX_BATCH_IDS} cards in one playbook_read call instead of one call per card`],
		parameters: readSchema,
		async execute(_toolCallId, params): Promise<AgentToolResult<ReadDetails>> {
			const ids = [...new Set(params.ids.map((id) => id.trim()).filter((id) => id.length > 0))];
			if (ids.length === 0) {
				return {
					content: [{ type: "text", text: "没有给出有效的打法卡 id。" }],
					details: { ok: false, ids: [], missing: [], omitted: [] },
					isError: true,
				};
			}
			const byId = new Map(source.list().map((playbook) => [playbook.id, playbook]));
			const missing: string[] = [];
			const omitted: string[] = [];
			const returned: string[] = [];
			const sections: string[] = [];
			let used = 0;
			for (const id of ids) {
				const playbook = byId.get(id);
				const text = playbook ? source.read(id) : null;
				// A card whose body file is gone is as unreadable as one that does not exist.
				if (!playbook || text === null) {
					missing.push(id);
					continue;
				}
				const section = clip(
					`打法卡 ${playbook.id}「${playbook.name}」\n适用：${playbook.when}\n\n${playbook.summary}\n\n${text.trim()}`,
				);
				if (used + section.length > MAX_BATCH_OUTPUT) {
					omitted.push(playbook.id);
					continue;
				}
				used += section.length;
				returned.push(playbook.id);
				sections.push(section);
			}
			if (sections.length === 0) {
				const text =
					missing.length > 0
						? `打法库里没有 id 为 ${missing.join("、")} 的打法卡（可能已停用）。`
						: "本次没有可返回的打法卡：单次可读的正文总量有限，请减少 id 数量后重试。";
				return {
					content: [{ type: "text", text }],
					details: { ok: false, ids: [], missing, omitted },
					isError: true,
				};
			}
			const notes: string[] = [];
			if (missing.length > 0) notes.push(`未找到：${missing.join("、")}（用 playbook_search 确认 id）。`);
			if (omitted.length > 0)
				notes.push(`本次未返回：${omitted.join("、")}（一次能带的正文总量有限，请单独读取）。`);
			if (returned.length > 0 && source.onRead) {
				try {
					source.onRead(returned);
				} catch {
					// Read tracking is advisory; never fail the read tool.
				}
			}
			return {
				content: [{ type: "text", text: [sections.join("\n\n---\n\n"), ...notes].join("\n\n") }],
				details: { ok: true, ids: returned, missing, omitted },
			};
		},
	});

	return [search, read];
}
