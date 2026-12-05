/**
 * The vulnerability hub's retest: what a retest conversation is told, what it
 * may do with a record, and what the record keeps afterwards.
 *
 * What is pinned here: a retest conversation mounts the two read tools and the
 * report tool and nothing that writes a record; a conclusion lands on the
 * timeline with the command and output it rests on, and leaves status, severity
 * and CVSS alone; a finding outside the retest, and one in the recycle bin, is
 * refused; and the scope travels on the branch, so a reopened conversation is
 * still a retest.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test } from "vitest";
import { readSessionRetest, SESSION_RETEST_CUSTOM_TYPE } from "../src/session-retest.ts";
import { buildRetestPrompt, retestConclusionText, retestSessionName, retestStartedText } from "../src/vuln-retest.ts";
import { createVulnerabilityTools } from "../src/vuln-tool.ts";
import { VulnerabilityStore } from "../src/vulnerabilities.ts";

const roots: string[] = [];
const stores: VulnerabilityStore[] = [];

afterEach(() => {
	for (const store of stores.splice(0)) store.close();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function openStore(): VulnerabilityStore {
	const root = mkdtempSync(join(tmpdir(), "sentinel-vuln-retest-"));
	roots.push(root);
	const store = new VulnerabilityStore(join(root, "vulns.db"));
	stores.push(store);
	return store;
}

function submit(store: VulnerabilityStore, title: string): string {
	return store.create({
		projectId: "p1",
		projectName: "靶场",
		sessionId: "s1",
		source: "主代理",
		title,
		severity: "high",
		cvss: 7.5,
		target: "10.0.0.5",
		description: "描述",
		packet: "GET / HTTP/1.1",
	}).id;
}

/** The hub tools one conversation mounts, and a way to call them. */
function mount(store: VulnerabilityStore, retestIds?: readonly string[]) {
	const tools = createVulnerabilityTools({
		store,
		getProject: () => ({ id: "p1", name: "靶场" }),
		getSessionId: () => "s-retest",
		getSource: () => "主代理",
		getWorkDir: () => "/work",
		...(retestIds ? { retestIds } : {}),
	});
	const call = async (name: string, params: Record<string, unknown>) => {
		const tool = tools.find((item) => item.name === name) as ToolDefinition;
		const result = await tool.execute("call", params as never, undefined, undefined, {} as never);
		return {
			text: result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n"),
			isError: result.isError === true,
		};
	};
	return { names: tools.map((tool) => tool.name).sort(), call };
}

test("a retest conversation reads findings and reports on them, and mounts nothing that writes one", () => {
	const store = openStore();
	const id = submit(store, "后台登录处 SQL 注入");
	expect(mount(store, [id]).names).toEqual(["vuln_get", "vuln_list", "vuln_retest_report"]);
	// An ordinary conversation keeps the five tools it always had.
	expect(mount(store).names).toEqual(["vuln_delete", "vuln_get", "vuln_list", "vuln_submit", "vuln_update"]);
});

test("a reported conclusion lands on the timeline with its evidence and changes nothing else", async () => {
	const store = openStore();
	const id = submit(store, "后台登录处 SQL 注入");
	const { call } = mount(store, [id]);

	const reported = await call("vuln_retest_report", {
		id,
		result: "still_present",
		command: "sh poc.sh",
		output: "proof: sql syntax error",
		note: "POC 仍能触发报错",
	});
	expect(reported.isError).toBe(false);
	expect(reported.text).toContain("仍存在");

	const vuln = store.get(id);
	// Status, severity and CVSS are the operator's to change once the retest is done.
	expect(vuln).toMatchObject({ status: "confirmed", severity: "high", cvss: 7.5 });
	expect(vuln?.notes.at(-1)).toMatchObject({
		author: "agent",
		text: "复测结论：仍存在；命令：sh poc.sh；输出：proof: sql syntax error；说明：POC 仍能触发报错",
	});
});

test("a conclusion can only be reported for the findings of this retest, and never for a recycled one", async () => {
	const store = openStore();
	const mine = submit(store, "选中的漏洞");
	const other = submit(store, "没选中的漏洞");
	const recycled = submit(store, "回收站里的漏洞");
	store.recycle("p1", [recycled], { by: "操作员", author: "operator" });
	const { call } = mount(store, [mine, recycled]);

	const refused = await call("vuln_retest_report", {
		id: other,
		result: "fixed",
		command: "sh poc.sh",
		output: "200 OK",
	});
	expect(refused.isError).toBe(true);
	expect(refused.text).toContain("本次复测不包含");
	expect(store.get(other)?.notes.at(-1)?.text).not.toContain("复测结论");

	const gone = await call("vuln_retest_report", {
		id: recycled,
		result: "fixed",
		command: "sh poc.sh",
		output: "200 OK",
	});
	expect(gone.isError).toBe(true);
	expect(gone.text).toContain("回收站");
	expect(store.get(recycled)?.notes.at(-1)?.text).toBe("移入回收站");
});

test("the prompt names every selected finding, how to retest it, and what must stay untouched", () => {
	const store = openStore();
	const first = store.get(submit(store, "后台登录处 SQL 注入"));
	const second = store.get(submit(store, "导出接口未授权"));
	const prompt = buildRetestPrompt([first!, second!]);

	expect(prompt).toContain("漏洞复测任务：操作员选中了 2 条漏洞记录");
	expect(prompt).toContain(`${first!.label} | 高危 | CVSS 7.5 | 已确认 | 10.0.0.5 | 后台登录处 SQL 注入`);
	expect(prompt).toContain(`${second!.label} | 高危 | CVSS 7.5 | 已确认 | 10.0.0.5 | 导出接口未授权`);
	expect(prompt).toContain("vuln_get");
	expect(prompt).toContain("vuln_retest_report");
	// The operator changes the status; the agent is told so in the prompt as well.
	expect(prompt).toContain("不要修改漏洞的状态、等级或 CVSS");
	expect(prompt).toContain("状态由操作员看过你的结论后手动更改");
});

test("the conversation is named after the retest, and long evidence is cut rather than dropped", () => {
	const store = openStore();
	const only = store.get(submit(store, "一个漏洞"));
	expect(retestSessionName([only!])).toBe(`漏洞复测 ${only!.label}`);
	expect(retestSessionName([only!, only!])).toBe("漏洞复测 2 条");
	expect(retestStartedText("漏洞复测 2 条")).toBe("发起复测（对话：漏洞复测 2 条）");

	const long = "x".repeat(2500);
	const text = retestConclusionText("inconclusive", "curl -m 5 https://10.0.0.5", long, "  目标不可达  ");
	expect(text.startsWith("复测结论：无法确认；命令：curl -m 5 https://10.0.0.5；输出：")).toBe(true);
	expect(text).toContain("…（已截断）");
	expect(text.endsWith("；说明：目标不可达")).toBe(true);
});

test("the retest scope is read from the branch, so a reopened conversation is still a retest", () => {
	const entry = (data: unknown) => ({ type: "custom", customType: SESSION_RETEST_CUSTOM_TYPE, data });
	expect(readSessionRetest([])).toBeNull();
	expect(readSessionRetest([{ type: "custom", customType: "zg-preset", data: { id: "p" } }])).toBeNull();
	expect(readSessionRetest([entry({ ids: ["v1", "v2"], at: 1 })])).toEqual(["v1", "v2"]);
	// The last entry wins, and a cleared one ends the retest.
	expect(readSessionRetest([entry({ ids: ["v1"] }), entry({ ids: ["v2", "v3"] })])).toEqual(["v2", "v3"]);
	expect(readSessionRetest([entry({ ids: ["v1"] }), entry(null)])).toBeNull();
	// A malformed entry is not a scope.
	expect(readSessionRetest([entry({ ids: "v1" })])).toBeNull();
	expect(readSessionRetest([entry({ ids: [1, ""] })])).toBeNull();
});
