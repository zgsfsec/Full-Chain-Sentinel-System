/**
 * The rule-mode messages through the real server: the settings page asks for the
 * rules over the WebSocket, saves them and runs a command through them.
 *
 * What is under test is the round trip. The rules themselves are covered in
 * command-rules.test.ts and the gate in rule-mode.test.ts; here the page must get
 * an answer to each of its three requests, or it stays on "正在读取规则…".
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import WebSocket from "ws";
import type { SentinelClientMessage, SentinelCommandRules, SentinelServerMessage } from "../src/protocol.ts";
import { startSentinelServer } from "../src/server.ts";

test("the settings page can read, save and try the command rules over the WebSocket", async () => {
	const root = mkdtempSync(join(tmpdir(), "sentinel-command-rules-server-"));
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

		send({ type: "get_command_rules" });
		const read = await next("command_rules");
		const rules: SentinelCommandRules = read.rules;
		expect(rules.builtin.length).toBeGreaterThan(0);
		expect(rules.builtin.every((rule) => rule.enabled)).toBe(true);

		send({ type: "test_command_rules", command: "rm -rf /" });
		const tried = await next("command_rules_test_result");
		expect(tried.result.hits.map((hit) => hit.id)).toContain("destroy-filesystem");

		// A save is answered with the rules as they are now, which is what the page shows.
		const stored = {
			...rules,
			builtin: rules.builtin.map((rule) => (rule.id === "reverse-shell" ? { ...rule, enabled: false } : rule)),
		};
		send({ type: "save_command_rules", rules: stored });
		const saved = await next("command_rules");
		expect(saved.rules.builtin.find((rule) => rule.id === "reverse-shell")?.enabled).toBe(false);
		expect(JSON.parse(readFileSync(join(root, "command-rules.json"), "utf8")).builtin).toEqual({
			"reverse-shell": { enabled: false },
		});

		// Reading again gives the saved rules, not the shipped ones.
		send({ type: "get_command_rules" });
		const reread = await next("command_rules");
		expect(reread.rules.builtin.find((rule) => rule.id === "reverse-shell")?.enabled).toBe(false);
	} finally {
		ws.close();
		server.close();
		rmSync(root, { recursive: true, force: true });
	}
});
