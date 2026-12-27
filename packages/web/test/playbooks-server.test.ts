/**
 * The playbook messages through the real server: the 打法库 page asks for the
 * cards over the WebSocket, adds one, switches a shipped card off, runs a piece
 * of text past the triggers and removes a card.
 *
 * What is under test is the round trip. The cards themselves are covered in
 * playbooks.test.ts and the triggers in playbook-cue.test.ts; here the page must
 * get an answer to each of its four requests, or it stays on "正在读取打法卡…",
 * and a refusal must reach it as the reason and not as silence.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import WebSocket from "ws";
import type { SentinelClientMessage, SentinelPlaybookSave, SentinelServerMessage } from "../src/protocol.ts";
import { startSentinelServer } from "../src/server.ts";

const OWN_CARD: SentinelPlaybookSave = {
	name: "SQL 注入（MySQL 报错）",
	when: "参数会进数据库查询，响应里出现数据库报错",
	tags: ["Web", "SQL 注入"],
	match: { all: ["@sql-error"], any: ["mysql"] },
	summary: "报错里带查询语句时，先确认是哪种数据库。",
	text: "# SQL 注入\n\n1. 用单引号看报错。\n2. 用报错注入取数据。",
};

const SHIRO_RESPONSE = "HTTP/1.1 200 OK\nSet-Cookie: rememberMe=deleteMe; Path=/; Max-Age=0";
const SQL_RESPONSE =
	"You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use";

test("the 打法库 page can read, add, switch off, try and remove playbook cards over the WebSocket", async () => {
	const root = mkdtempSync(join(tmpdir(), "sentinel-playbooks-server-"));
	const server = await startSentinelServer({ cwd: root, agentDir: root, host: "127.0.0.1", port: 0, auth: false });
	const ws = new WebSocket(server.url.replace("http://", "ws://").concat("/ws"));
	/** Every message that arrived and was not asked for, for the failure message. */
	const other: string[] = [];

	const send = (message: SentinelClientMessage): void => {
		ws.send(JSON.stringify(message));
	};

	/** Resolves to the next message of the type; says what came instead when none does. */
	const next = <T extends SentinelServerMessage["type"]>(
		type: T,
		timeoutMs = 15000,
	): Promise<Extract<SentinelServerMessage, { type: T }>> =>
		new Promise((resolve, reject) => {
			const onMessage = (data: WebSocket.RawData): void => {
				const message = JSON.parse(String(data)) as SentinelServerMessage;
				if (message.type !== type) {
					other.push(message.type);
					return;
				}
				ws.off("message", onMessage);
				clearTimeout(timer);
				resolve(message as Extract<SentinelServerMessage, { type: T }>);
			};
			const timer = setTimeout(() => {
				ws.off("message", onMessage);
				reject(new Error(`no ${type} within ${timeoutMs}ms; received instead: ${other.join(", ") || "nothing"}`));
			}, timeoutMs);
			ws.on("message", onMessage);
		});

	try {
		await new Promise<void>((resolve, reject) => {
			ws.once("open", () => resolve());
			ws.once("error", (error) => reject(error));
		});

		// A fresh console ships the four cards, each with its body and switched on.
		send({ type: "get_playbooks" });
		const read = await next("playbooks");
		expect(read.playbooks.map((card) => card.id)).toEqual(["fastjson", "log4j2", "shiro", "iis-aspnet-rce"]);
		expect(
			read.playbooks.every((card) => card.builtin && card.enabled && !card.textMissing && card.text.length > 0),
		).toBe(true);
		expect(Object.keys(read.playbooks[0] ?? {}).sort()).toEqual(
			[
				"builtin",
				"createdAt",
				"enabled",
				"id",
				"match",
				"name",
				"summary",
				"tags",
				"text",
				"textMissing",
				"updatedAt",
				"when",
			].sort(),
		);
		expect(read.signals.length).toBeGreaterThan(10);
		expect(read.signals.map((signal) => signal.name)).toEqual(
			expect.arrayContaining(["java-site", "json", "shiro", "sql-error"]),
		);
		expect(read.signals.every((signal) => Object.keys(signal).sort().join() === "label,name")).toBe(true);

		// The try-out names the card a response brings in, with the line that did it.
		send({ type: "test_playbooks", text: SHIRO_RESPONSE });
		const tried = await next("playbooks_test_result");
		expect(tried.result.hits.map((hit) => hit.id)).toEqual(["shiro"]);
		expect(tried.result.hits[0]?.evidence).toContain("Set-Cookie: rememberMe=deleteMe");

		// A new card is answered with the cards as they are now.
		send({ type: "save_playbook", playbook: OWN_CARD });
		const added = await next("playbooks");
		const own = added.playbooks.find((card) => !card.builtin);
		if (!own) throw new Error("the new card was not in the answer");
		expect([own.id, own.enabled]).toEqual(["sql-mysql", true]);
		// The body comes back as it is stored, which ends with one newline.
		expect(own.text).toBe(`${OWN_CARD.text}\n`);
		expect(existsSync(join(root, "playbooks", "sql-mysql.md"))).toBe(true);
		send({ type: "test_playbooks", text: SQL_RESPONSE });
		expect((await next("playbooks_test_result")).result.hits.map((hit) => hit.id)).toEqual(["sql-mysql"]);

		// The shipped Shiro card is switched off: the page sends the card back as it is, with the switch changed.
		const shiro = read.playbooks.find((card) => card.id === "shiro");
		if (!shiro) throw new Error("the shiro card was not in the answer");
		send({
			type: "save_playbook",
			playbook: {
				id: shiro.id,
				name: shiro.name,
				when: shiro.when,
				tags: shiro.tags,
				match: shiro.match,
				summary: shiro.summary,
				text: shiro.text,
				enabled: false,
			},
		});
		const switched = await next("playbooks");
		expect(switched.playbooks.find((card) => card.id === "shiro")).toMatchObject({ enabled: false, builtin: true });
		send({ type: "test_playbooks", text: SHIRO_RESPONSE });
		expect((await next("playbooks_test_result")).result.hits).toEqual([]);

		// Reading again gives what is stored: the edit and the new card are still there.
		send({ type: "get_playbooks" });
		const reread = await next("playbooks");
		expect(reread.playbooks.map((card) => `${card.id}:${card.enabled}`)).toEqual([
			"fastjson:true",
			"log4j2:true",
			"shiro:false",
			"iis-aspnet-rce:true",
			"sql-mysql:true",
		]);

		// A refusal reaches the page as the reason. A shipped card cannot be removed.
		send({ type: "delete_playbook", id: "shiro" });
		expect((await next("error")).message).toBe("内置打法卡不能删除，可以停用");
		// A trigger cannot name a signal the console does not have.
		send({ type: "save_playbook", playbook: { ...OWN_CARD, match: { all: ["@no-such-signal"], any: [] } } });
		expect((await next("error")).message).toBe(
			"触发条件「@no-such-signal」用不了：没有名为「no-such-signal」的内置信号",
		);
		// Nothing that is not shaped like a card gets stored.
		send({ type: "save_playbook", playbook: { name: 7 } as unknown as SentinelPlaybookSave });
		expect((await next("error")).message).toBe("打法卡内容不合法");
		send({ type: "delete_playbook", id: "no-such-card" });
		expect((await next("error")).message).toBe("这张打法卡不存在");
		const index = JSON.parse(readFileSync(join(root, "playbooks.json"), "utf8")) as {
			playbooks: Array<{ id: string }>;
		};
		expect(index.playbooks.map((card) => card.id)).toEqual([
			"fastjson",
			"log4j2",
			"shiro",
			"iis-aspnet-rce",
			"sql-mysql",
		]);

		// The operator's own card can be removed, body and all.
		send({ type: "delete_playbook", id: "sql-mysql" });
		const removed = await next("playbooks");
		expect(removed.playbooks.map((card) => card.id)).toEqual(["fastjson", "log4j2", "shiro", "iis-aspnet-rce"]);
		expect(existsSync(join(root, "playbooks", "sql-mysql.md"))).toBe(false);
	} finally {
		ws.close();
		server.close();
		rmSync(root, { recursive: true, force: true });
	}
});
