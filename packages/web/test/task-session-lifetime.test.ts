import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test, vi } from "vitest";
import { type MemberSessionOptions, SentinelRuntime } from "../src/sentinel-session.ts";
import { writeTestModel } from "./model-fixtures.ts";

const cleanups: (() => void)[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function setup(): { runtime: SentinelRuntime; options: MemberSessionOptions } {
	const dir = mkdtempSync(join(tmpdir(), "sentinel-task-lifetime-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const cwd = join(dir, "work");
	mkdirSync(cwd);
	writeTestModel(dir, { baseUrl: "http://127.0.0.1:1/v1", apiKey: "test", modelId: "test" });
	const runtime = new SentinelRuntime({
		cwd,
		agentDir: dir,
		activeProject: { id: "p1", name: "Project", container: "test", cwd },
		hooks: {
			onSessionEvent: () => {},
			onStateChange: () => {},
			onSubagentEvent: () => {},
			onNotifyStatus: () => {},
			onVulnChange: () => {},
			onAssetChange: () => {},
			onSessionRenamed: () => {},
			onVulnSubmitted: () => {},
			onGateDecision: () => {},
			onPocChange: () => {},
			onPocSourceChange: () => {},
			onApiModelChange: () => {},
			onDroidChange: () => {},
			onIosChange: () => {},
			onSupervisorState: () => {},
			onSupervisorEpisode: () => {},
			onSupervisorLog: () => {},
			onSupervisorAdvice: () => {},
		},
	});
	cleanups.push(() => runtime.dispose());
	return {
		runtime,
		options: {
			project: { id: "p1", name: "Project", container: "test", cwd },
			appendPrompt: "Member lifecycle test role.",
			presetId: null,
			taskTitle: "Task",
			engineId: "e1",
			memberId: "t1",
			memberRole: "executor",
			gateMode: "auto",
			memberSessionId: null,
			reopen: false,
			memberTools: [],
			onFinding: () => {},
		},
	};
}

function persistEvidence(manager: SessionManager): void {
	// SessionManager persists a new file after its first assistant response.
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "saved evidence" }],
		api: "openai-completions",
		provider: "test",
		model: "test",
		stopReason: "stop",
		timestamp: Date.now(),
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	});
}

test("a member session carries the modeling tools: a member models because its briefing says so, not because a button was pressed", async () => {
	const { runtime, options } = setup();
	const handle = await runtime.acquireMemberSession(options);
	const active = handle.session.getActiveToolNames();
	for (const name of ["api_model_read", "api_model_submit", "source_model_submit", "api_model_done"])
		expect(active).toContain(name);
	handle.release();
});

test("finished background members dispose live sessions and preserve reopenable history", async () => {
	const { runtime, options } = setup();
	for (let i = 0; i < 6; i += 1) {
		const handle = await runtime.acquireMemberSession({ ...options, memberId: `t${i}` });
		persistEvidence(handle.manager);
		const file = handle.manager.getSessionFile();
		const disposed = vi.spyOn(handle.session, "dispose");
		handle.release();
		handle.release();
		// A release ends the session once its extensions have shut down, which is a few ticks later.
		await vi.waitFor(() => expect(disposed).toHaveBeenCalledTimes(1));
		expect(file && existsSync(file)).toBe(true);
		const resumed = await runtime.acquireMemberSession({
			...options,
			reopen: true,
			memberSessionId: handle.manager.getSessionId(),
		});
		expect(resumed.session).not.toBe(handle.session);
		expect(resumed.manager.getSessionId()).toBe(handle.manager.getSessionId());
		expect(
			resumed.manager.getBranch().some((entry) => entry.type === "message" && entry.message.role === "assistant"),
		).toBe(true);
		resumed.release();
	}
});

test("a delayed release from an old member cannot dispose a continuation", async () => {
	const { runtime, options } = setup();
	const first = await runtime.acquireMemberSession(options);
	persistEvidence(first.manager);
	const resumed = await runtime.acquireMemberSession({
		...options,
		reopen: true,
		memberSessionId: first.manager.getSessionId(),
	});
	const disposed = vi.spyOn(resumed.session, "dispose");
	first.release();
	expect(disposed).not.toHaveBeenCalled();
	resumed.release();
	await vi.waitFor(() => expect(disposed).toHaveBeenCalledTimes(1));
});

test("viewed member history stays live until the operator switches away", async () => {
	const { runtime, options } = setup();
	const handle = await runtime.acquireMemberSession(options);
	persistEvidence(handle.manager);
	const file = handle.manager.getSessionFile();
	if (!file) throw new Error("missing member file");
	await runtime.switchSession(file);
	const disposed = vi.spyOn(handle.session, "dispose");
	handle.release();
	expect(disposed).not.toHaveBeenCalled();
	await runtime.newSession();
	await vi.waitFor(() => expect(disposed).toHaveBeenCalledTimes(1));
	await runtime.switchSession(file);
	expect(runtime.snapshot().messages.some((message) => JSON.stringify(message).includes("evidence"))).toBe(true);
});

test("release waits for a busy session to settle", async () => {
	const { runtime, options } = setup();
	const handle = await runtime.acquireMemberSession(options);
	let idle: () => void = () => {};
	const gate = new Promise<void>((resolve) => {
		idle = resolve;
	});
	const isIdle = vi.spyOn(handle.session, "isIdle", "get").mockReturnValue(false);
	const waiting = vi.spyOn(handle.session, "waitForIdle").mockReturnValue(gate);
	const disposed = vi.spyOn(handle.session, "dispose");
	handle.release();
	handle.release();
	expect(waiting).toHaveBeenCalledTimes(1);
	expect(disposed).not.toHaveBeenCalled();
	isIdle.mockReturnValue(true);
	idle();
	await gate;
	await vi.waitFor(() => expect(disposed).toHaveBeenCalledTimes(1));
});

test("a member with a workspace runs its session in an isolated directory and keeps it when reopened", async () => {
	const { runtime, options } = setup();
	await expect(runtime.acquireMemberSession({ ...options, workspace: "../escape" })).rejects.toThrow();
	const handle = await runtime.acquireMemberSession({ ...options, workspace: "web-1" });
	const memberCwd = join(options.project.cwd, "engines", "e1", "members", "web-1");
	expect(existsSync(memberCwd)).toBe(true);
	// The session header stays anchored at the project root so the console and
	// engine still find the session file by project session id.
	expect(handle.manager.getCwd()).toBe(options.project.cwd);
	// The member's own tools resolve relative paths inside its isolated workspace.
	const writeTool = handle.session.getToolDefinition("write");
	if (!writeTool) throw new Error("missing write tool");
	await writeTool.execute(
		"write-1",
		{ path: "probe.txt", content: "member workspace" },
		undefined,
		undefined,
		{} as never,
	);
	expect(existsSync(join(memberCwd, "probe.txt"))).toBe(true);
	expect(existsSync(join(options.project.cwd, "probe.txt"))).toBe(false);
	const id = handle.manager.getSessionId();
	persistEvidence(handle.manager);
	const disposed = vi.spyOn(handle.session, "dispose");
	handle.release();
	await vi.waitFor(() => expect(disposed).toHaveBeenCalledTimes(1));

	const resumed = await runtime.acquireMemberSession({
		...options,
		workspace: "web-1",
		reopen: true,
		memberSessionId: id,
	});
	expect(resumed.manager.getCwd()).toBe(options.project.cwd);
	// Executor members receive spawn_agent while verifiers do not.
	expect(resumed.session.getActiveToolNames()).toContain("spawn_agent");
	resumed.release();

	const forked = await runtime.acquireMemberSession({
		...options,
		memberId: "t2",
		memberRole: "verifier",
		forkFromSessionId: id,
	});
	expect(forked.manager.getSessionId()).not.toBe(id);
	expect(
		forked.manager.getBranch().some((entry) => entry.type === "message" && entry.message.role === "assistant"),
	).toBe(true);
	expect(forked.session.getActiveToolNames()).not.toContain("spawn_agent");
	forked.release();
});

test("concurrent sidebar requests share a scan without caching later refreshes", async () => {
	const { runtime } = setup();
	let finish: () => void = () => {};
	const gate = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const listing = vi.spyOn(SessionManager, "list").mockImplementation(async () => {
		await gate;
		return [];
	});
	const requests = Array.from({ length: 20 }, () => runtime.listSessions());
	expect(listing).toHaveBeenCalledTimes(1);
	finish();
	await Promise.all(requests);
	await runtime.listSessions();
	expect(listing).toHaveBeenCalledTimes(2);
});
