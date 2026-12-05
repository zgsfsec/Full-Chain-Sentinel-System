/**
 * The vulnerability hub's retest, end to end through the runtime: the
 * conversation the console opens for the selected findings, and what that
 * conversation is allowed to do with them.
 *
 * What is pinned here: a retest opens its own conversation and starts it with
 * the selected findings; that conversation mounts the two read tools and the
 * report tool with every hub switch off, and mounts nothing that writes a
 * record; each selected finding gets a timeline entry saying the retest
 * started, and nothing else about it changes; findings that cannot be retested
 * are left out, an empty selection opens no conversation at all, and a prompt
 * the agent refuses leaves no entry claiming the retest is under way; and the
 * scope survives a reopen, because it is read back off the branch.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as sdk from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { defaultPermissions, writePermissionsConfig } from "../src/permissions.ts";
import type { SentinelVulnerability } from "../src/protocol.ts";
import { SentinelRuntime, type SentinelRuntimeHooks } from "../src/sentinel-session.ts";
import { readSessionRetest } from "../src/session-retest.ts";
import * as subagent from "../src/subagent.ts";
import { VulnerabilityStore, vulnerabilityDbPath } from "../src/vulnerabilities.ts";
import { writeTestModel } from "./model-fixtures.ts";

type Created = Awaited<ReturnType<typeof sdk.createAgentSession>>;

const HUB_TOOLS = ["vuln_get", "vuln_list", "vuln_retest_report"];
const HUB_WRITERS = ["vuln_submit", "vuln_update", "vuln_delete"];

let root: string;
let projectA: { id: string; name: string; container: string; cwd: string };
let projectB: typeof projectA;
let hooks: SentinelRuntimeHooks;
let runtime: SentinelRuntime;
const runtimes: SentinelRuntime[] = [];
const stores: VulnerabilityStore[] = [];

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "vuln-retest-runtime-"));
	projectA = { id: "a", name: "A", container: "sentinel-a", cwd: join(root, "a") };
	projectB = { id: "b", name: "B", container: "sentinel-b", cwd: join(root, "b") };
	for (const project of [projectA, projectB]) mkdirSync(project.cwd);
	writeFileSync(
		join(root, "projects.json"),
		JSON.stringify({
			projects: [projectA, projectB].map((project) => ({
				...project,
				workDir: project.cwd,
				createdAt: new Date().toISOString(),
			})),
		}),
	);
	writeTestModel(root, { baseUrl: "http://127.0.0.1:9/v1", apiKey: "fixture", modelId: "fixture" });
	// Every hub switch off, for the main agent and its sub-agents: a retest reads
	// the records it was opened for anyway, and must still get no writer.
	const permissions = defaultPermissions();
	for (const key of ["vuln_submit", "vuln_read", "vuln_update", "vuln_delete"] as const) {
		permissions.main[key] = false;
		permissions.subagent[key] = false;
	}
	writePermissionsConfig(root, permissions);
	hooks = {
		onSessionEvent: vi.fn(),
		onStateChange: vi.fn(),
		onSubagentEvent: vi.fn(),
		onNotifyStatus: vi.fn(),
		onVulnChange: vi.fn(),
		onAssetChange: vi.fn(),
		onSessionRenamed: vi.fn(),
		onVulnSubmitted: vi.fn(),
		onGateDecision: vi.fn(),
		onPocChange: vi.fn(),
		onPocSourceChange: vi.fn(),
		onApiModelChange: vi.fn(),
		onDroidChange: vi.fn(),
		onIosChange: vi.fn(),
		onSupervisorState: vi.fn(),
		onSupervisorEpisode: vi.fn(),
		onSupervisorLog: vi.fn(),
		onSupervisorAdvice: vi.fn(),
	};
	runtime = startRuntime();
});

afterEach(() => {
	for (const item of runtimes.splice(0)) item.dispose();
	for (const store of stores.splice(0)) store.close();
	vi.restoreAllMocks();
	rmSync(root, { recursive: true, force: true });
});

function startRuntime(): SentinelRuntime {
	const created = new SentinelRuntime({ cwd: projectA.cwd, agentDir: root, activeProject: projectA, hooks });
	runtimes.push(created);
	return created;
}

/** The hub's own connection to the records, so a test can seed and read them. */
function openStore(): VulnerabilityStore {
	const store = new VulnerabilityStore(vulnerabilityDbPath(root));
	stores.push(store);
	return store;
}

function submit(store: VulnerabilityStore, projectId: string, title: string): SentinelVulnerability {
	return store.create({
		projectId,
		projectName: projectId === projectA.id ? projectA.name : projectB.name,
		sessionId: "s1",
		source: "主代理",
		title,
		severity: "high",
		cvss: 7.5,
		target: "10.0.0.5",
		description: "描述",
		packet: "GET / HTTP/1.1",
	});
}

/**
 * Accept every prompt without reaching a provider: the conversation records the
 * prompt as its first user message, which is what puts the session file on
 * disk, and the SDK reports that the run has started.
 */
function acceptPrompts() {
	return vi.spyOn(sdk.AgentSession.prototype, "prompt").mockImplementation(async function (
		this: sdk.AgentSession,
		text,
		options,
	) {
		this.sessionManager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
		options?.preflightResult?.("started");
	});
}

test("a retest opens its own conversation, starts it, and mounts only the tools that cannot change a record", async () => {
	const created = vi.spyOn(sdk, "createAgentSession");
	const spawn = vi.spyOn(subagent, "createSubagentTool");
	const prompt = acceptPrompts();
	await runtime.init();
	const original = runtime.currentSessionId;
	const store = openStore();
	const vuln = submit(store, projectA.id, "后台登录处 SQL 注入");

	const started = await runtime.startVulnRetest([vuln.id]);

	expect(started).toMatchObject({ ids: [vuln.id], count: 1 });
	expect(runtime.currentSessionId).not.toBe(original);
	expect(runtime.currentSessionId).toBe(started.sessionId);
	const fresh = (await created.mock.results[1]!.value) as Created;
	expect(fresh.session.sessionManager.getSessionName()).toBe(`漏洞复测 ${vuln.label}`);
	expect(readSessionRetest(fresh.session.sessionManager.getBranch())).toEqual([vuln.id]);
	expect(hooks.onSessionRenamed).toHaveBeenCalled();

	// The switches are all off and the retest still reads and reports: what it
	// never gets is a tool that writes a record.
	const names = fresh.session.getActiveToolNames();
	expect(names).toEqual(expect.arrayContaining(HUB_TOOLS));
	for (const writer of HUB_WRITERS) expect(names).not.toContain(writer);
	expect(
		spawn.mock.calls
			.at(-1)![0]
			.createVulnTools(() => "子代理")
			.map((tool) => tool.name)
			.sort(),
	).toEqual(HUB_TOOLS);

	// The conversation's first prompt is the retest itself, and it was accepted.
	expect(prompt).toHaveBeenCalledOnce();
	expect(prompt.mock.contexts[0]).toBe(fresh.session);
	const text = prompt.mock.calls[0]![0];
	expect(text).toContain("漏洞复测任务：操作员选中了 1 条漏洞记录");
	expect(text).toContain(`${vuln.label} | 高危 | CVSS 7.5 | 已确认 | 10.0.0.5 | 后台登录处 SQL 注入`);
	expect(text).toContain("vuln_retest_report");

	// Each finding says the retest started; its status is still the operator's.
	const after = store.get(vuln.id);
	expect(after).toMatchObject({ status: "confirmed", severity: "high", cvss: 7.5 });
	expect(after?.notes.at(-1)).toMatchObject({
		author: "system",
		text: `发起复测（对话：漏洞复测 ${vuln.label}）`,
	});
	expect(hooks.onVulnChange).toHaveBeenCalled();
});

test("only findings of the active project that are not recycled are retested, and an empty selection opens no conversation", async () => {
	const created = vi.spyOn(sdk, "createAgentSession");
	const prompt = acceptPrompts();
	await runtime.init();
	const store = openStore();
	const mine = submit(store, projectA.id, "选中的漏洞");
	const other = submit(store, projectB.id, "另一个项目的漏洞");
	const recycled = submit(store, projectA.id, "回收站里的漏洞");
	store.recycle(projectA.id, [recycled.id], { by: "操作员", author: "operator" });

	const started = await runtime.startVulnRetest([mine.id, mine.id, other.id, recycled.id, "no-such-id"]);

	expect(started.ids).toEqual([mine.id]);
	expect(started.count).toBe(1);
	const text = prompt.mock.calls[0]![0];
	expect(text).toContain(mine.title);
	expect(text).not.toContain(other.title);
	expect(text).not.toContain(recycled.title);
	expect(store.get(other.id)?.notes.at(-1)?.text).not.toContain("复测");
	expect(store.get(recycled.id)?.notes.at(-1)?.text).toBe("移入回收站");

	// Nothing left that a retest may touch: no conversation is opened at all.
	const sessionsBefore = created.mock.calls.length;
	await expect(runtime.startVulnRetest([recycled.id, "no-such-id"])).rejects.toThrow("没有可以复测的漏洞记录");
	expect(created.mock.calls.length).toBe(sessionsBefore);
});

test("a prompt the agent refuses leaves no timeline entry claiming the retest started", async () => {
	vi.spyOn(sdk.AgentSession.prototype, "prompt").mockRejectedValue(new Error("没有可用的模型"));
	await runtime.init();
	const store = openStore();
	const vuln = submit(store, projectA.id, "后台登录处 SQL 注入");

	await expect(runtime.startVulnRetest([vuln.id])).rejects.toThrow("没有可用的模型");

	expect(store.get(vuln.id)?.notes.at(-1)?.text).toBe("由 主代理 提交");
	expect(hooks.onVulnChange).not.toHaveBeenCalled();
});

test("a reopened retest conversation is still limited to reading and reporting", async () => {
	const created = vi.spyOn(sdk, "createAgentSession");
	acceptPrompts();
	await runtime.init();
	const store = openStore();
	const vuln = submit(store, projectA.id, "后台登录处 SQL 注入");
	const started = await runtime.startVulnRetest([vuln.id]);

	// Another console reading the same directory holds nothing of the retest in
	// memory, so it rebuilds the conversation from its file.
	const reopened = startRuntime();
	await reopened.init();
	await reopened.switchSession(started.sessionPath);

	const session = (await created.mock.results.at(-1)!.value) as Created;
	expect(reopened.currentSessionId).toBe(started.sessionId);
	expect(readSessionRetest(session.session.sessionManager.getBranch())).toEqual([vuln.id]);
	const names = session.session.getActiveToolNames();
	expect(names).toEqual(expect.arrayContaining(HUB_TOOLS));
	for (const writer of HUB_WRITERS) expect(names).not.toContain(writer);

	// What it may still do is report a conclusion, and that is all it changes.
	const report = created.mock.calls.at(-1)![0]!.customTools!.find((tool) => tool.name === "vuln_retest_report")!;
	const reported = await report.execute(
		"retest",
		{ id: vuln.id, result: "fixed", command: "sh poc.sh", output: "200 OK" },
		undefined,
		undefined,
		{} as never,
	);
	expect(reported.isError).not.toBe(true);
	expect(store.get(vuln.id)?.notes.at(-1)).toMatchObject({
		author: "agent",
		text: "复测结论：已修复；命令：sh poc.sh；输出：200 OK",
	});
	expect(store.get(vuln.id)?.status).toBe("confirmed");
});
