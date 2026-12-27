/**
 * The playbook store and the two tools the agent reads it with.
 *
 * Two decisions are carried by these tests. A built-in card is seeded once and
 * is then the operator's: it can be rewritten or switched off, never removed,
 * because it would only come back on the next start. A switched-off card is
 * invisible everywhere at once: the supervisor stops offering it and the agent
 * can no longer read it.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test } from "vitest";
import { BUILTIN_PLAYBOOKS } from "../src/playbook-builtins.ts";
import { playbookConditionError, playbookEvidence } from "../src/playbook-cue.ts";
import { createPlaybookTools } from "../src/playbook-tool.ts";
import {
	deletePlaybook,
	enabledPlaybooks,
	ensureBuiltinPlaybooks,
	isPlaybookId,
	isPlaybookSave,
	listPlaybooks,
	PLAYBOOKS_FILE,
	playbookTextPath,
	playbookViews,
	readPlaybookText,
	savePlaybook,
	testPlaybooks,
} from "../src/playbooks.ts";
import type { SentinelPlaybookSave } from "../src/protocol.ts";

interface CallableTool {
	execute(
		toolCallId: string,
		params: never,
	): Promise<{ content?: { type: string; text?: string }[]; isError?: boolean }>;
}

/** What a tool answers, as the agent reads it. */
async function run(tool: ToolDefinition | undefined, params: unknown): Promise<{ text: string; isError: boolean }> {
	const result = await (tool as unknown as CallableTool).execute("call-1", params as never);
	return { text: (result.content ?? []).map((part) => part.text ?? "").join("\n"), isError: result.isError === true };
}

let root = "";
let dir = "";

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sentinel-playbooks-"));
	dir = join(root, "agent");
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const CARD: SentinelPlaybookSave = {
	name: "SQL 注入（MySQL 报错）",
	when: "参数会进数据库查询，响应里出现数据库报错",
	tags: ["Web", "SQL 注入"],
	match: { all: ["@sql-error"], any: ["mysql", "re:^select\\b"] },
	summary: "报错里带查询语句时，先确认是哪种数据库。",
	text: "# SQL 注入\n\n1. 用单引号看报错。\n2. 用报错注入取数据。",
};

/** Save `CARD`, fail the test on a refusal, and return what was stored. */
function createCard(): NonNullable<ReturnType<typeof savePlaybook>["playbook"]> {
	const outcome = savePlaybook(dir, CARD);
	if (!outcome.playbook) throw new Error(outcome.error);
	return outcome.playbook;
}

function tools() {
	return createPlaybookTools({ list: () => enabledPlaybooks(dir), read: (id) => readPlaybookText(dir, id) });
}

function tool(name: "playbook_search" | "playbook_read"): ToolDefinition | undefined {
	return tools().find((entry) => entry.name === name);
}

test("a fresh store gets the built-in cards once, and a later start never undoes an edit", () => {
	ensureBuiltinPlaybooks(dir);
	ensureBuiltinPlaybooks(dir);
	expect(listPlaybooks(dir).map((card) => card.id)).toEqual(BUILTIN_PLAYBOOKS.map((builtin) => builtin.id));
	for (const builtin of BUILTIN_PLAYBOOKS) {
		expect(readPlaybookText(dir, builtin.id)).toBe(`${builtin.text.trim()}\n`);
		// The method is the operator's notes; it is not written for every account on the machine.
		expect(statSync(playbookTextPath(dir, builtin.id)).mode & 0o077).toBe(0);
	}

	const shiro = listPlaybooks(dir).find((card) => card.id === "shiro");
	if (!shiro) throw new Error("the shiro card was not seeded");
	const edited = savePlaybook(dir, {
		id: shiro.id,
		name: "Shiro（改过）",
		when: shiro.when,
		tags: shiro.tags,
		match: shiro.match,
		summary: "自己写的摘要",
		text: "自己写的正文",
		enabled: false,
	});
	expect(edited.error).toBeUndefined();

	ensureBuiltinPlaybooks(dir);
	const after = listPlaybooks(dir);
	expect(after).toHaveLength(BUILTIN_PLAYBOOKS.length);
	const kept = after.find((card) => card.id === "shiro");
	expect(kept?.name).toBe("Shiro（改过）");
	expect(kept?.summary).toBe("自己写的摘要");
	expect(kept?.enabled).toBe(false);
	expect(kept?.builtin).toBe(true);
	expect(readPlaybookText(dir, "shiro")).toBe("自己写的正文\n");
});

test("every built-in card has a trigger that works, matches the response it was written for, and can be saved as it is", () => {
	/** One response that should bring each card in, and the line of it its trigger names first. */
	const RESPONSES: Array<[id: string, response: string, firstMatch: string]> = [
		[
			"fastjson",
			"HTTP/1.1 200 OK\nContent-Type: application/json;charset=UTF-8\nSet-Cookie: JSESSIONID=8E0A2B1C; Path=/; HttpOnly",
			"JSESSIONID",
		],
		[
			"log4j2",
			"HTTP/1.1 500 \nContent-Type: application/json\nSet-Cookie: JSESSIONID=8E0A2B1C\n\njava.lang.NullPointerException\n\tat org.example.web.OrderController.handle(OrderController.java:88)",
			"JSESSIONID",
		],
		["shiro", "HTTP/1.1 200 OK\nSet-Cookie: rememberMe=deleteMe; Path=/; Max-Age=0", "rememberMe=deleteMe"],
		["iis-aspnet-rce", "HTTP/1.1 200 OK\nX-Powered-By: ASP.NET\nX-AspNet-Version: 4.0.30319", "ASP.NET"],
	];
	expect(RESPONSES.map(([id]) => id).sort()).toEqual(BUILTIN_PLAYBOOKS.map((builtin) => builtin.id).sort());
	ensureBuiltinPlaybooks(dir);
	for (const card of listPlaybooks(dir)) {
		for (const line of [...card.match.all, ...card.match.any]) {
			expect(playbookConditionError(line), line).toBeNull();
		}
		const response = RESPONSES.find(([id]) => id === card.id);
		if (!response) throw new Error(`no response written for the ${card.id} card`);
		expect(playbookEvidence(card, response[1]), card.id).toContain(response[2]);
		// A plain page brings nothing in.
		expect(
			playbookEvidence(card, "HTTP/1.1 200 OK\nContent-Type: text/html\n\n<html><body>hello</body></html>"),
		).toBeNull();
		// Saving what is stored must not be refused, or the operator could not edit the card at all.
		const asStored = savePlaybook(dir, { ...card, text: readPlaybookText(dir, card.id) ?? "" });
		expect(asStored.error, card.id).toBeUndefined();
	}
});

test("each built-in card tells the agent to verify with its own callback address and to check with the operator before going further", () => {
	expect(BUILTIN_PLAYBOOKS.length).toBeGreaterThan(0);
	for (const builtin of BUILTIN_PLAYBOOKS) {
		// The hint is all the agent sees until it reads the card, so the stop has to be in the summary too.
		expect(builtin.summary, builtin.id).toContain("操作员");
		expect(builtin.text, builtin.id).toContain("回连");
		expect(builtin.text, builtin.id).toContain("操作员");
	}
});

test("a new card is stored trimmed, with its trigger lines kept in order, under an id that is a slug", () => {
	const created = savePlaybook(dir, {
		name: "  SQL 注入（MySQL 报错）  ",
		when: "  参数会进数据库查询  ",
		tags: [" Web ", "web", "", "SQL 注入"],
		match: { all: [" @sql-error ", "@sql-error", ""], any: ["MySQL"] },
		summary: "  先确认是哪种数据库。  ",
		text: "  # 正文\n第二步。  ",
	});
	const card = created.playbook;
	if (!card) throw new Error(created.error);
	expect(isPlaybookId(card.id)).toBe(true);
	expect(card.name).toBe("SQL 注入（MySQL 报错）");
	expect(card.when).toBe("参数会进数据库查询");
	expect(card.tags).toEqual(["Web", "SQL 注入"]);
	expect(card.match).toEqual({ all: ["@sql-error"], any: ["MySQL"] });
	expect(card.summary).toBe("先确认是哪种数据库。");
	expect(card.builtin).toBe(false);
	expect(card.enabled).toBe(true);
	expect(readPlaybookText(dir, card.id)).toBe("# 正文\n第二步。\n");

	// A name with no ASCII in it still needs an id the agent can type.
	const chinese = savePlaybook(dir, {
		...CARD,
		name: "越权访问",
		match: { all: ["re:^HTTP/\\d\\.\\d 403$"], any: [] },
	}).playbook;
	expect(chinese && isPlaybookId(chinese.id)).toBe(true);

	// Two cards with the same name do not share an id.
	const again = savePlaybook(dir, { ...CARD, name: "Report SSRF" }).playbook;
	const third = savePlaybook(dir, { ...CARD, name: "Report SSRF" }).playbook;
	expect(again?.id).toBe("report-ssrf");
	expect(third?.id).toBe("report-ssrf-2");
});

test("what cannot be saved, and the reason the page is given", () => {
	ensureBuiltinPlaybooks(dir);
	const REFUSED: Array<[SentinelPlaybookSave, string]> = [
		[{ ...CARD, name: "   " }, "打法卡名称不能为空"],
		[{ ...CARD, name: "名".repeat(61) }, "打法卡名称过长（最多 60 字）"],
		[{ ...CARD, when: "" }, "适用情况不能为空"],
		[{ ...CARD, tags: ["标".repeat(25)] }, "标签过长（最多 24 字）：标"],
		[{ ...CARD, match: { all: [], any: [] } }, "触发条件至少写一个"],
		[
			{ ...CARD, match: { all: Array.from({ length: 13 }, (_, index) => `k${index}`), any: [] } },
			"触发条件过多（每栏最多 12 个）",
		],
		[{ ...CARD, match: { all: ["条".repeat(201)], any: [] } }, "触发条件过长（最多 200 字）"],
		[
			{ ...CARD, match: { all: ["@no-such-signal"], any: [] } },
			"触发条件「@no-such-signal」用不了：没有名为「no-such-signal」的内置信号",
		],
		[{ ...CARD, match: { all: ["re:("], any: [] } }, "正则无法解析"],
		[{ ...CARD, summary: " " }, "摘要不能为空"],
		[{ ...CARD, text: "\n" }, "正文不能为空"],
		[{ ...CARD, id: "no-such-card" }, "这张打法卡不存在"],
	];
	for (const [input, reason] of REFUSED) {
		const outcome = savePlaybook(dir, input);
		expect(outcome.playbook, reason).toBeUndefined();
		expect(outcome.error, reason).toContain(reason);
	}
	// None of it was stored.
	expect(listPlaybooks(dir).map((card) => card.id)).toEqual(BUILTIN_PLAYBOOKS.map((builtin) => builtin.id));
});

test("the store stops at two hundred cards", () => {
	for (let index = 1; index <= 200; index += 1) {
		const outcome = savePlaybook(dir, { ...CARD, name: `Card ${index}`, match: { all: [`k${index}`], any: [] } });
		if (!outcome.playbook) throw new Error(`card ${index}: ${outcome.error}`);
	}
	const oneMore = savePlaybook(dir, { ...CARD, name: "Card 201" });
	expect(oneMore.error).toBe("打法卡最多 200 张");
	// An edit is not a new card.
	expect(savePlaybook(dir, { ...CARD, name: "Card 1（改）", id: "card-1" }).error).toBeUndefined();
});

test("a built-in card can be switched off, not removed; a card of the operator's can be removed", () => {
	ensureBuiltinPlaybooks(dir);
	expect(deletePlaybook(dir, "fastjson")).toEqual({ ok: false, error: "内置打法卡不能删除，可以停用" });
	expect(existsSync(playbookTextPath(dir, "fastjson"))).toBe(true);
	expect(deletePlaybook(dir, "no-such-card")).toEqual({ ok: false, error: "这张打法卡不存在" });

	const own = createCard();
	expect(deletePlaybook(dir, own.id)).toEqual({ ok: true });
	expect(listPlaybooks(dir).some((card) => card.id === own.id)).toBe(false);
	expect(existsSync(playbookTextPath(dir, own.id))).toBe(false);
	// Removing one card leaves the built-ins alone.
	expect(listPlaybooks(dir).map((card) => card.id)).toEqual(BUILTIN_PLAYBOOKS.map((builtin) => builtin.id));
});

/** A database error as MySQL prints it, which satisfies the sample card's whole trigger: the error, and the word `mysql`. */
const SQL_ERROR =
	"You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near 'order by 1'";

test("a switched-off card is neither matched, nor offered, nor readable, until it is switched on again", async () => {
	const card = createCard();
	// The control: switched on, this response does bring the card in.
	expect(testPlaybooks(dir, SQL_ERROR).hits.map((hit) => hit.id)).toEqual([card.id]);
	expect((await run(tool("playbook_read"), { ids: [card.id] })).isError).toBe(false);

	const switchedOff = savePlaybook(dir, { ...CARD, id: card.id, enabled: false });
	expect(switchedOff.playbook?.enabled).toBe(false);
	// The page still lists it, so it can be switched back on.
	expect(listPlaybooks(dir).map((entry) => `${entry.id}:${entry.enabled}`)).toEqual([`${card.id}:false`]);
	expect(enabledPlaybooks(dir)).toEqual([]);
	expect(testPlaybooks(dir, SQL_ERROR).hits).toEqual([]);
	expect(await run(tool("playbook_search"), {})).toEqual({ text: "打法库里没有匹配的打法卡。", isError: false });
	const unreadable = await run(tool("playbook_read"), { ids: [card.id] });
	expect(unreadable.isError).toBe(true);
	expect(unreadable.text).toContain("可能已停用");

	savePlaybook(dir, { ...CARD, id: card.id, enabled: true });
	expect(enabledPlaybooks(dir).map((entry) => entry.id)).toEqual([card.id]);
	expect(testPlaybooks(dir, SQL_ERROR).hits.map((hit) => hit.id)).toEqual([card.id]);
	expect((await run(tool("playbook_read"), { ids: [card.id] })).isError).toBe(false);
});

test("search lists the cards a keyword or a tag names, read returns a card in full", async () => {
	expect(tools().map((entry) => entry.name)).toEqual(["playbook_search", "playbook_read"]);
	const sql = createCard();
	const ssrf = savePlaybook(dir, {
		name: "Report SSRF",
		when: "参数里带网址",
		tags: ["Web"],
		match: { all: ["@url-param"], any: [] },
		summary: "看这个网址是不是服务端去取的。",
		text: "# SSRF\n\n1. 换成自己的回连域名。",
	}).playbook;
	if (!ssrf) throw new Error("the second card was not saved");

	const all = await run(tool("playbook_search"), {});
	expect(all.text.split("\n")[0]).toBe("打法库 2 张匹配（id | 名称 | 标签；下一行是适用情况）：");
	expect(all.text).toContain(
		`${sql.id} | SQL 注入（MySQL 报错） | Web,SQL 注入\n  适用：参数会进数据库查询，响应里出现数据库报错`,
	);
	expect(all.text).toContain(`${ssrf.id} | Report SSRF | Web\n  适用：参数里带网址`);
	expect(all.text.endsWith("\n\n用 playbook_read 按 id 取完整打法。")).toBe(true);

	// The keyword is matched as written, against the id, name, tags and when-line.
	const keyword = await run(tool("playbook_search"), { search: "注入" });
	expect(keyword.text).toContain("SQL 注入（MySQL 报错）");
	expect(keyword.text).not.toContain("Report SSRF");
	const byTag = await run(tool("playbook_search"), { tag: "web" });
	expect(byTag.text).toContain("2 张匹配");
	const byTagAndKeyword = await run(tool("playbook_search"), { tag: "web", search: "ssrf" });
	expect(byTagAndKeyword.text).toContain("1 张匹配");
	expect(byTagAndKeyword.text).not.toContain("SQL 注入");
	expect((await run(tool("playbook_search"), { search: "nothing-of-the-kind" })).text).toBe(
		"打法库里没有匹配的打法卡。",
	);
	expect((await run(tool("playbook_search"), { search: "not web", tag: "web" })).text).toBe(
		"打法库里没有匹配的打法卡。",
	);

	const read = await run(tool("playbook_read"), { ids: [sql.id, ssrf.id] });
	expect(read.isError).toBe(false);
	expect(
		read.text.startsWith(
			`打法卡 ${sql.id}「SQL 注入（MySQL 报错）」\n适用：参数会进数据库查询，响应里出现数据库报错\n\n报错里带查询语句时，先确认是哪种数据库。\n\n# SQL 注入\n\n1. 用单引号看报错。\n2. 用报错注入取数据。`,
		),
	).toBe(true);
	expect(read.text).toContain("\n\n---\n\n");
	expect(read.text).toContain(`打法卡 ${ssrf.id}「Report SSRF」`);
	// The body is the method, the summary is in front of it: nothing else is added.
	expect(read.text.endsWith("1. 换成自己的回连域名。")).toBe(true);
});

test("read reports the ids it could not return instead of leaving the agent to guess", async () => {
	const sql = createCard();
	const partly = await run(tool("playbook_read"), { ids: [sql.id, "no-such-card", sql.id] });
	expect(partly.isError).toBe(false);
	expect(partly.text).toContain(`打法卡 ${sql.id}`);
	expect(partly.text).toContain("未找到：no-such-card（用 playbook_search 确认 id）。");

	const none = await run(tool("playbook_read"), { ids: ["no-such-card"] });
	expect(none.isError).toBe(true);
	expect(none.text).toBe("打法库里没有 id 为 no-such-card 的打法卡（可能已停用）。");
	expect((await run(tool("playbook_read"), { ids: ["  "] })).isError).toBe(true);
});

test("a long card is cut to what one answer can carry, and a second long card is left for its own call", async () => {
	const first = savePlaybook(dir, { ...CARD, name: "Long One", text: "a".repeat(13_000) }).playbook;
	const second = savePlaybook(dir, {
		...CARD,
		name: "Long Two",
		match: { all: ["two"], any: [] },
		text: "b".repeat(13_000),
	}).playbook;
	if (!first || !second) throw new Error("the long cards were not saved");

	const one = await run(tool("playbook_read"), { ids: [first.id] });
	expect(one.isError).toBe(false);
	expect(one.text).toContain("输出已截断，共 ");
	// 12,000 characters of card, plus the line that says so.
	expect(one.text.length).toBeLessThan(12_100);

	const both = await run(tool("playbook_read"), { ids: [first.id, second.id] });
	expect(both.isError).toBe(false);
	expect(both.text).toContain(`打法卡 ${first.id}「Long One」`);
	expect(both.text).toContain(`本次未返回：${second.id}（一次能带的正文总量有限，请单独读取）。`);
	expect(both.text).not.toContain("b".repeat(100));
});

test("a card whose body file is gone is listed as such and cannot be read", async () => {
	const card = createCard();
	unlinkSync(playbookTextPath(dir, card.id));
	expect(playbookViews(dir)).toEqual([
		{ ...card, text: "", textMissing: true, match: { all: [...card.match.all], any: [...card.match.any] } },
	]);
	expect((await run(tool("playbook_read"), { ids: [card.id] })).isError).toBe(true);
	// An edit writes the body again.
	expect(savePlaybook(dir, { ...CARD, id: card.id }).error).toBeUndefined();
	expect(playbookViews(dir)[0]?.textMissing).toBe(false);
});

test("a hand-edited index cannot reach outside the cards directory, and a broken one does not lock the page", () => {
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, PLAYBOOKS_FILE),
		JSON.stringify({
			playbooks: [
				{ ...CARD, id: "../../etc/passwd" },
				{ ...CARD, id: "keepable", name: " 留得下的卡 " },
				{ ...CARD, id: 42 },
			],
		}),
	);
	expect(listPlaybooks(dir).map((card) => `${card.id}:${card.name}`)).toEqual(["keepable:留得下的卡"]);
	expect(readPlaybookText(dir, "../../etc/passwd")).toBeNull();
	expect(isPlaybookId("../x")).toBe(false);
	expect(isPlaybookId("Card")).toBe(false);
	expect(isPlaybookId("a".repeat(65))).toBe(false);

	writeFileSync(join(dir, PLAYBOOKS_FILE), "not json");
	expect(listPlaybooks(dir)).toEqual([]);
	// The console still starts, with the built-in cards written over the broken file.
	ensureBuiltinPlaybooks(dir);
	expect(listPlaybooks(dir)).toHaveLength(BUILTIN_PLAYBOOKS.length);
});

test("the try-out reports the enabled cards a text matches, with what matched, ten at most", () => {
	const sql = createCard();
	const hits = testPlaybooks(dir, SQL_ERROR);
	// The evidence is the text around the any line, the one that tells this card from any SQL error:
	// forty characters of it, on one line, marked as cut.
	expect(hits.hits).toEqual([
		{
			id: sql.id,
			name: sql.name,
			evidence: "…eck the manual that corresponds to your MySQL server version for the right syntax to…",
		},
	]);
	expect(testPlaybooks(dir, "HTTP/1.1 200 OK").hits).toEqual([]);

	for (let index = 1; index <= 12; index += 1) {
		savePlaybook(dir, { ...CARD, name: `Wide ${index}`, match: { all: ["alpha"], any: [] } });
	}
	// The sample card does not match `alpha`, so the ten are the first ten of the twelve.
	expect(testPlaybooks(dir, "alpha").hits.map((hit) => hit.name)).toEqual(
		Array.from({ length: 10 }, (_, index) => `Wide ${index + 1}`),
	);
});

test("only a message shaped like a card save is taken as one", () => {
	expect(isPlaybookSave(CARD)).toBe(true);
	expect(isPlaybookSave({ ...CARD, id: "sql" })).toBe(true);
	expect(isPlaybookSave({ ...CARD, enabled: false })).toBe(true);
	expect(isPlaybookSave({ ...CARD, match: { all: "@sql-error", any: [] } })).toBe(false);
	expect(isPlaybookSave({ ...CARD, tags: "Web" })).toBe(false);
	expect(isPlaybookSave({ ...CARD, text: undefined })).toBe(false);
	expect(isPlaybookSave({ ...CARD, id: 7 })).toBe(false);
	expect(isPlaybookSave(null)).toBe(false);
	expect(isPlaybookSave("card")).toBe(false);
});
