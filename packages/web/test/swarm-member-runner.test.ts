/**
 * One wake turn of a persistent Swarm member: open or reopen the member's session,
 * stream what happened, and settle exactly once with a reason the orchestrator can
 * act on.
 *
 * Pinned here:
 * - the first wake creates a session and later wakes reopen the same one;
 * - the session is released when the turn ends, however it ends;
 * - a turn settles once: whatever the session reports afterwards is ignored;
 * - a quota or model error is named as such, so the orchestrator holds the member
 *   instead of retrying;
 * - a turn stopped by the token or time budget is reported as that, even when the
 *   session confirms the stop first.
 */

import type { AgentSessionEvent, SessionManager } from "@earendil-works/pi-coding-agent";
import { LOOP_GUARD_CUSTOM_TYPE } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { SentinelGoalUsage, SentinelSwarmMember } from "../src/protocol.ts";
import {
	type AcquireMemberSession,
	classifyModelError,
	EXECUTOR_APPEND_PROMPT,
	errorText,
	type MemberEventStep,
	parseTargetLines,
	type SwarmMemberSession,
	SwarmMemberTurnRunner,
	VERIFIER_APPEND_PROMPT,
} from "../src/swarm-member-runner.ts";

function member(options: Partial<SentinelSwarmMember> = {}): SentinelSwarmMember {
	return {
		id: "m1",
		engineId: "e1",
		role: "executor",
		name: "Recon",
		handle: "recon",
		groupName: null,
		presetId: null,
		presetName: null,
		workspace: null,
		sessionId: null,
		status: "working",
		stateReason: "working",
		stateDetail: null,
		lastPostSeq: null,
		usage: null,
		vulns: 0,
		createdAt: 1,
		updatedAt: 1,
		removedAt: null,
		...options,
	};
}

class FakeSession implements SwarmMemberSession {
	isStreaming = false;
	isIdle = true;
	messages: unknown[] = [];
	stats: ReturnType<SwarmMemberSession["getSessionStats"]> = { tokens: { input: 0, output: 0, total: 0 }, cost: 0 };
	prompts: string[] = [];
	abortCount = 0;
	onPrompt: (() => void) | undefined;
	onAbort: (() => void) | undefined;
	/** A promise `abort()` waits for, to hold an abort in flight. */
	abortGate: Promise<unknown> = Promise.resolve();
	private rejectPrompt: (error: Error) => void = () => {};
	private promptPromise: Promise<unknown> = Promise.resolve();
	private handlers = new Set<(event: AgentSessionEvent) => void>();

	subscribe(handler: (event: AgentSessionEvent) => void): () => void {
		this.handlers.add(handler);
		return () => this.handlers.delete(handler);
	}

	emit(event: unknown): void {
		for (const handler of [...this.handlers]) handler(event as AgentSessionEvent);
	}

	getSessionStats() {
		return this.stats;
	}

	/** Make the next prompt's promise reject when `fail()` is called. */
	holdPrompt(): { fail(error: Error): void } {
		this.promptPromise = new Promise((_, reject) => {
			this.rejectPrompt = reject;
		});
		return { fail: (error) => this.rejectPrompt(error) };
	}

	async prompt(text: string): Promise<unknown> {
		this.prompts.push(text);
		this.isIdle = false;
		this.isStreaming = true;
		this.onPrompt?.();
		return this.promptPromise;
	}

	async abort(): Promise<void> {
		this.abortCount += 1;
		this.onAbort?.();
		await this.abortGate;
	}
}

function manager(sessionId = "session-1"): SessionManager {
	return { getSessionId: () => sessionId } as unknown as SessionManager;
}

/** End the agent loop: append the last assistant message and report the settle. */
function settle(
	session: FakeSession,
	options: { aborted?: boolean; stopReason?: string; errorMessage?: string; text?: string } = {},
) {
	session.isIdle = true;
	session.isStreaming = false;
	session.messages.push({
		role: "assistant",
		stopReason: options.stopReason ?? (options.aborted ? "aborted" : "stop"),
		errorMessage: options.errorMessage,
		content: [{ type: "text", text: options.text ?? "done" }],
	});
	session.emit({ type: "agent_settled", aborted: options.aborted === true });
}

interface Harness {
	runner: SwarmMemberTurnRunner;
	session: FakeSession;
	events: MemberEventStep[];
	progress: SentinelGoalUsage[];
	ready: string[];
	acquires: Array<{ memberSessionId: string | null; reopen: boolean }>;
	/** The callback a finding tool calls to push the member's usage to the board. */
	finding: () => void;
	releases: number;
}

function wake(
	options: {
		who?: SentinelSwarmMember;
		tokenLimit?: number | null;
		timeLimitMin?: number | null;
		baseline?: SentinelGoalUsage;
		sessionId?: string;
	} = {},
): Harness {
	const session = new FakeSession();
	const harness: Harness = {
		runner: undefined as unknown as SwarmMemberTurnRunner,
		session,
		events: [],
		progress: [],
		ready: [],
		acquires: [],
		finding: () => {},
		releases: 0,
	};
	const acquire: AcquireMemberSession = async (input) => {
		harness.acquires.push({ memberSessionId: input.memberSessionId, reopen: input.reopen });
		harness.finding = input.onFinding;
		return { session, manager: manager(options.sessionId), release: () => void harness.releases++ };
	};
	harness.runner = new SwarmMemberTurnRunner(
		options.who ?? member(),
		acquire,
		{
			onSessionReady: (sessionId) => void harness.ready.push(sessionId),
			onEvent: (event) => void harness.events.push(event),
			onProgress: (usage) => void harness.progress.push(usage),
		},
		{ tokenLimit: options.tokenLimit ?? null, timeLimitMin: options.timeLimitMin ?? null },
		options.baseline,
	);
	return harness;
}

function statusNotes(harness: Harness): string[] {
	return harness.events.flatMap((event) => (event.kind === "status" ? [event.note ?? ""] : []));
}

afterEach(() => {
	vi.useRealTimers();
});

describe("pure helpers", () => {
	test("quota and rate-limit errors are told apart from other provider errors", () => {
		for (const message of [
			"HTTP 429 Too Many Requests",
			"quota exceeded for org",
			"Rate limit reached",
			"insufficient_quota",
			"ERROR_CODE: rate_limit_exceeded",
			"credit balance is too low",
			"Billing hard limit has been reached",
			"本轮额度已用尽",
			"请求被限流，请稍后重试",
		]) {
			expect(classifyModelError(message), message).toBe("quota_error");
		}
		for (const message of [
			"HTTP 500 Internal Server Error",
			"context length exceeded",
			"connection reset",
			"",
			"Invalid API key",
		]) {
			expect(classifyModelError(message), message).toBe("model_error");
		}
	});

	test("a 429 only counts as a quota when it is a whole number", () => {
		expect(classifyModelError("request id 14290 failed")).toBe("model_error");
	});

	test("errorText unwraps an Error and stringifies anything else", () => {
		expect(errorText(new Error("boom"))).toBe("boom");
		expect(errorText("plain")).toBe("plain");
		expect(errorText(42)).toBe("42");
	});

	test("target lines split a target from its note at the first separator", () => {
		expect(
			parseTargetLines(
				[
					"10.0.0.5",
					"  https://example.com  内网入口  ",
					"192.168.1.0/24,办公网",
					"example.org，备用域名",
					"",
					"   ",
					"no-note   ",
				].join("\n"),
			),
		).toEqual([
			{ target: "10.0.0.5" },
			{ target: "https://example.com", note: "内网入口" },
			{ target: "192.168.1.0/24", note: "办公网" },
			{ target: "example.org", note: "备用域名" },
			{ target: "no-note" },
		]);
		expect(parseTargetLines("")).toEqual([]);
	});

	test("the role prompts forbid what the runtime also enforces", () => {
		for (const prompt of [EXECUTOR_APPEND_PROMPT, VERIFIER_APPEND_PROMPT]) {
			expect(prompt).toMatch(/不能添加\/移除(?:团队)?成员/);
		}
		expect(EXECUTOR_APPEND_PROMPT).toContain("spawn_agent");
		expect(VERIFIER_APPEND_PROMPT).toContain("不能派生子代理");
		expect(EXECUTOR_APPEND_PROMPT).toContain("swarm_submit_artifact");
		expect(EXECUTOR_APPEND_PROMPT).toContain("提交成果不等于已确认");
		expect(EXECUTOR_APPEND_PROMPT).toContain("等待不消耗 token");
		expect(VERIFIER_APPEND_PROMPT).toContain("swarm_submit_review");
		expect(VERIFIER_APPEND_PROMPT).toContain("严禁复核自己提交的成果");
	});
});

describe("one wake turn", () => {
	test("the first wake creates a session, streams what happened, and settles as completed", async () => {
		const h = wake();
		h.session.stats = { tokens: { input: 300, output: 120, total: 420 }, cost: 0.02 };
		const turn = h.runner.runTurn("wake up");

		await vi.waitFor(() => expect(h.session.prompts).toEqual(["wake up"]));
		expect(h.acquires).toEqual([{ memberSessionId: null, reopen: false }]);
		expect(h.ready).toEqual(["session-1"]);
		expect(h.events[0]).toMatchObject({ kind: "status", status: "running", note: "成员 @Recon 开始本轮执行" });

		h.session.emit({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "wake up" }] } });
		h.session.emit({
			type: "message_end",
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "plan" },
					{ type: "text", text: "running curl" },
					{ type: "text", text: "   " },
				],
			},
		});
		h.session.emit({
			type: "tool_execution_start",
			toolCallId: "c1",
			toolName: "bash",
			args: { command: "curl -s https://example.com" },
		});
		h.session.emit({
			type: "tool_execution_end",
			toolCallId: "c1",
			toolName: "bash",
			result: {
				content: [
					{ type: "text", text: "200 OK" },
					{ type: "image", data: "…" },
				],
			},
		});
		h.session.emit({
			type: "tool_execution_end",
			toolCallId: "c2",
			toolName: "read",
			result: { content: [{ type: "text", text: "no such file" }] },
			isError: true,
		});

		settle(h.session);
		const outcome = await turn;

		expect(outcome).toEqual({
			kind: "completed",
			detail: undefined,
			usage: { input: 300, output: 120, total: 420, cost: 0.02 },
			sessionId: "session-1",
		});
		expect(
			h.events.slice(1).map((event) => [event.kind, event.text ?? event.toolName ?? event.status ?? ""]),
		).toEqual([
			["thinking", "plan"],
			["text", "running curl"],
			["tool_start", "bash"],
			["tool_end", "bash"],
			["tool_end", "read"],
			["status", "done"],
		]);
		expect(h.events[3]).toMatchObject({
			kind: "tool_start",
			toolCallId: "c1",
			args: { command: "curl -s https://example.com" },
		});
		expect(h.events[4]).toMatchObject({ kind: "tool_end", toolCallId: "c1", output: "200 OK" });
		expect(typeof (h.events[4] as { durationMs?: number }).durationMs).toBe("number");
		expect(h.events[5]).toMatchObject({ kind: "tool_end", toolCallId: "c2", isError: true, output: "no such file" });
		expect(statusNotes(h)).toEqual(["成员 @Recon 开始本轮执行", "本轮完成，进入等待"]);
		expect(h.releases).toBe(1);
		expect(h.runner.sessionId).toBe("session-1");
	});

	test("a later wake reopens the member's own session instead of creating a new one", async () => {
		const h = wake({ who: member({ sessionId: "session-earlier" }), sessionId: "session-earlier" });
		const turn = h.runner.runTurn("second wake");
		await vi.waitFor(() => expect(h.session.prompts).toHaveLength(1));
		expect(h.acquires).toEqual([{ memberSessionId: "session-earlier", reopen: true }]);
		settle(h.session);
		expect((await turn).sessionId).toBe("session-earlier");
	});

	test("a finding tool reports the member's session usage at that moment", async () => {
		const h = wake();
		const turn = h.runner.runTurn("wake");
		await vi.waitFor(() => expect(h.session.prompts).toHaveLength(1));
		h.session.stats = { tokens: { input: 40, output: 10, total: 50 }, cost: 0.01 };
		h.finding();
		h.session.emit({
			type: "message_end",
			message: { role: "assistant", content: [{ type: "text", text: "progress" }] },
		});
		settle(h.session);
		await turn;
		// Once for the finding, once for the assistant message.
		expect(h.progress).toEqual([
			{ input: 40, output: 10, total: 50, cost: 0.01 },
			{ input: 40, output: 10, total: 50, cost: 0.01 },
		]);
	});

	test("usage is read from the session, or from the member row before there is one", async () => {
		const h = wake({ who: member({ usage: { input: 7, output: 3, total: 10, cost: null } }) });
		expect(h.runner.currentUsage()).toEqual({ input: 7, output: 3, total: 10, cost: null });
		const turn = h.runner.runTurn("wake");
		await vi.waitFor(() => expect(h.session.prompts).toHaveLength(1));
		h.session.stats = { tokens: { input: 9, output: 1, total: 10 }, cost: undefined };
		expect(h.runner.currentUsage()).toEqual({ input: 9, output: 1, total: 10, cost: null });
		settle(h.session);
		await turn;
	});
});

describe("settling once", () => {
	test("nothing the session reports after the turn ended reaches the hooks", async () => {
		const h = wake();
		const turn = h.runner.runTurn("wake");
		await vi.waitFor(() => expect(h.session.prompts).toHaveLength(1));
		settle(h.session);
		await turn;
		const count = h.events.length;
		h.session.emit({ type: "tool_execution_start", toolCallId: "late", toolName: "bash" });
		settle(h.session);
		expect(h.events).toHaveLength(count);
		expect(h.releases).toBe(1);
	});

	test("a prompt that rejects after the turn already ended is ignored", async () => {
		const h = wake();
		const held = h.session.holdPrompt();
		const turn = h.runner.runTurn("wake");
		await vi.waitFor(() => expect(h.session.prompts).toHaveLength(1));
		settle(h.session);
		expect((await turn).kind).toBe("completed");
		held.fail(new Error("late failure"));
		await Promise.resolve();
		await Promise.resolve();
		expect(statusNotes(h)).toEqual(["成员 @Recon 开始本轮执行", "本轮完成，进入等待"]);
	});
});

describe("errors", () => {
	test("a session that cannot be opened settles with the error's class and opens nothing", async () => {
		const who = member();
		for (const [message, kind] of [
			["HTTP 429 Too Many Requests", "quota_error"],
			["model not found", "model_error"],
		] as const) {
			const events: MemberEventStep[] = [];
			let opened = 0;
			const runner = new SwarmMemberTurnRunner(
				who,
				async () => {
					throw new Error(message);
				},
				{
					onSessionReady: () => void opened++,
					onEvent: (event) => void events.push(event),
					onProgress: () => {},
				},
				{ tokenLimit: null, timeLimitMin: null },
			);
			expect(await runner.runTurn("wake")).toEqual({
				kind,
				detail: message,
				usage: { input: 0, output: 0, total: 0, cost: null },
				sessionId: null,
			});
			expect(opened).toBe(0);
			expect(events).toEqual([]);
		}
	});

	test("a failing prompt settles with the error's class", async () => {
		const h = wake();
		const held = h.session.holdPrompt();
		const turn = h.runner.runTurn("wake");
		await vi.waitFor(() => expect(h.session.prompts).toHaveLength(1));
		held.fail(new Error("insufficient_quota"));
		const outcome = await turn;
		expect(outcome.kind).toBe("quota_error");
		expect(outcome.detail).toBe("insufficient_quota");
		expect(statusNotes(h)).toEqual(["成员 @Recon 开始本轮执行", "insufficient_quota"]);
		expect(h.releases).toBe(1);
	});

	test("an assistant message that stopped with an error names quota and model errors", async () => {
		for (const [errorMessage, kind] of [
			["Rate limit reached", "quota_error"],
			["context length exceeded", "model_error"],
			[undefined, "model_error"],
		] as const) {
			const h = wake();
			const turn = h.runner.runTurn("wake");
			await vi.waitFor(() => expect(h.session.prompts).toHaveLength(1));
			settle(h.session, { stopReason: "error", errorMessage });
			const outcome = await turn;
			expect(outcome.kind).toBe(kind);
			expect(outcome.detail).toBe(errorMessage ?? "模型请求失败");
			expect(statusNotes(h)[1]).toBe(errorMessage ?? "模型请求失败");
		}
	});

	test("a prompt that fails while an abort is in flight is reported as the abort, not as a model error", async () => {
		const h = wake();
		const held = h.session.holdPrompt();
		const turn = h.runner.runTurn("wake");
		await vi.waitFor(() => expect(h.session.prompts).toHaveLength(1));
		// The session is busy and its abort is slow: it neither settles nor returns at once.
		h.session.isIdle = false;
		let finishAbort: () => void = () => {};
		h.session.abortGate = new Promise<void>((resolve) => {
			finishAbort = resolve;
		});
		const aborting = h.runner.abort("工程已暂停");
		held.fail(new Error("request aborted"));
		const outcome = await turn;
		expect(outcome.kind).toBe("aborted");
		expect(outcome.detail).toBe("工程已暂停");
		finishAbort();
		await aborting;
		expect(statusNotes(h)).toEqual(["成员 @Recon 开始本轮执行", "工程已暂停"]);
	});
});

describe("abort and budget", () => {
	test("an abort stops the session and settles with the given reason", async () => {
		const h = wake();
		const turn = h.runner.runTurn("wake");
		await vi.waitFor(() => expect(h.session.prompts).toHaveLength(1));
		h.session.isIdle = false;
		await h.runner.abort("工程已暂停");
		expect((await turn).kind).toBe("aborted");
		expect(h.session.abortCount).toBe(1);
		expect(h.releases).toBe(1);
		expect(h.runner.isCancelled).toBe(true);
		expect(statusNotes(h)[1]).toBe("工程已暂停");
	});

	test("a session idle already is not asked to abort again", async () => {
		const h = wake();
		const turn = h.runner.runTurn("wake");
		await vi.waitFor(() => expect(h.session.prompts).toHaveLength(1));
		h.session.isIdle = true;
		await h.runner.abort("停止");
		await turn;
		expect(h.session.abortCount).toBe(0);
	});

	test("a turn aborted by the runner is reported with the runner's reason even if the session settles first", async () => {
		const h = wake();
		const turn = h.runner.runTurn("wake");
		await vi.waitFor(() => expect(h.session.prompts).toHaveLength(1));
		// The session confirms the stop from inside abort(), before abort() returns.
		h.session.onAbort = () => settle(h.session, { aborted: true });
		await h.runner.abort("成员已移除");
		expect((await turn).kind).toBe("aborted");
		expect(statusNotes(h)[1]).toBe("成员已移除");
	});

	test("a turn aborted by the session itself is reported as aborted", async () => {
		const h = wake();
		const turn = h.runner.runTurn("wake");
		await vi.waitFor(() => expect(h.session.prompts).toHaveLength(1));
		settle(h.session, { aborted: true });
		const outcome = await turn;
		expect(outcome.kind).toBe("aborted");
		expect(outcome.detail).toBe("成员执行被中止");
		expect(statusNotes(h)[1]).toBe("成员执行被中止");
	});

	test("a runner aborted before its turn opens no session and reports no turn", async () => {
		const h = wake();
		await h.runner.abort("工程已终止");
		expect(await h.runner.runTurn("wake")).toEqual({
			kind: "aborted",
			detail: "工程已终止",
			usage: { input: 0, output: 0, total: 0, cost: null },
			sessionId: null,
		});
		expect(h.acquires).toEqual([]);
		expect(h.events).toEqual([]);
	});

	test("an abort that lands while the session is still being opened sends no prompt and releases the session", async () => {
		const session = new FakeSession();
		let open: (value: { session: SwarmMemberSession; manager: SessionManager; release(): void }) => void = () => {};
		let released = 0;
		const events: MemberEventStep[] = [];
		const runner = new SwarmMemberTurnRunner(
			member(),
			() =>
				new Promise((resolve) => {
					open = resolve;
				}),
			{ onSessionReady: () => {}, onEvent: (event) => void events.push(event), onProgress: () => {} },
			{ tokenLimit: null, timeLimitMin: null },
		);
		const turn = runner.runTurn("wake");
		await runner.abort("工程已暂停");
		open({ session, manager: manager(), release: () => void released++ });
		const outcome = await turn;
		expect(outcome.kind).toBe("aborted");
		expect(outcome.detail).toBe("工程已暂停");
		expect(session.prompts).toEqual([]);
		expect(released).toBe(1);
		// No turn was ever open, so nothing claims one ended.
		expect(events).toEqual([]);
	});

	test("disposing a runner mid-turn ends the turn and releases the session", async () => {
		const h = wake();
		const turn = h.runner.runTurn("wake");
		await vi.waitFor(() => expect(h.session.prompts).toHaveLength(1));
		h.runner.dispose();
		const outcome = await turn;
		expect(outcome.kind).toBe("aborted");
		expect(outcome.detail).toBe("运行器已释放");
		expect(h.releases).toBe(1);
	});

	test("spending past the member token budget for this run ends the turn as budget exhausted", async () => {
		const baseline: SentinelGoalUsage = { input: 100, output: 50, total: 150, cost: 0.01 };
		const h = wake({ tokenLimit: 1000, baseline });
		const turn = h.runner.runTurn("wake");
		await vi.waitFor(() => expect(h.session.prompts).toHaveLength(1));
		h.session.stats = { tokens: { input: 1200, output: 50, total: 1250 }, cost: 0.05 };
		settle(h.session);
		const outcome = await turn;
		expect(outcome.kind).toBe("token_budget_exhausted");
		expect(outcome.detail).toBe("超出成员 token 上限（已用 1100）");
	});

	test("spending exactly the budget is allowed", async () => {
		const h = wake({ tokenLimit: 1000, baseline: { input: 100, output: 50, total: 150, cost: null } });
		const turn = h.runner.runTurn("wake");
		await vi.waitFor(() => expect(h.session.prompts).toHaveLength(1));
		h.session.stats = { tokens: { input: 1050, output: 100, total: 1150 } };
		settle(h.session);
		expect((await turn).kind).toBe("completed");
	});

	test("local sub-agent usage counts toward the member's own token budget", async () => {
		let reportSubagent: ((usage: SentinelGoalUsage) => void) | undefined;
		const session = new FakeSession();
		const runner = new SwarmMemberTurnRunner(
			member(),
			async (input) => {
				reportSubagent = input.onSubagentUsage;
				return { session, manager: manager("session-1"), release: () => {} };
			},
			{ onSessionReady: () => {}, onEvent: () => {}, onProgress: () => {} },
			{ tokenLimit: 100, timeLimitMin: null },
		);
		const turn = runner.runTurn("wake");
		await vi.waitFor(() => expect(session.prompts).toHaveLength(1));
		session.stats = { tokens: { input: 30, output: 20, total: 50 }, cost: 0.01 };
		reportSubagent?.({ input: 40, output: 25, total: 65, cost: 0.02 });
		expect(runner.currentUsage()).toEqual({ input: 70, output: 45, total: 115, cost: 0.03 });
		settle(session);
		const outcome = await turn;
		expect(outcome.kind).toBe("token_budget_exhausted");
		expect(outcome.usage).toEqual({ input: 70, output: 45, total: 115, cost: 0.03 });
	});
});

describe("time limit", () => {
	const SETTLE_TIMEOUT = 5_000;

	test(
		"a turn that runs past the time limit is aborted and reported as budget exhausted",
		async () => {
			vi.useFakeTimers();
			const h = wake({ timeLimitMin: 5 });
			const turn = h.runner.runTurn("wake");
			await vi.advanceTimersByTimeAsync(0);
			expect(h.session.prompts).toHaveLength(1);
			h.session.isIdle = false;
			// The session confirms the stop from inside abort(), before abort() returns.
			h.session.onAbort = () => settle(h.session, { aborted: true });
			await vi.advanceTimersByTimeAsync(5 * 60_000);
			const outcome = await turn;
			expect(outcome.kind).toBe("time_limit_exhausted");
			expect(outcome.detail).toBe("超出单轮时间上限（5 分钟）");
			expect(h.session.abortCount).toBe(1);
			expect(h.releases).toBe(1);
			expect(h.runner.isCancelled).toBe(true);
			expect(statusNotes(h)).toEqual(["成员 @Recon 开始本轮执行", "超出单轮时间上限（5 分钟）"]);
		},
		SETTLE_TIMEOUT,
	);

	test(
		"a session that never confirms the stop is still settled when the time limit fires",
		async () => {
			vi.useFakeTimers();
			const h = wake({ timeLimitMin: 1 });
			const turn = h.runner.runTurn("wake");
			await vi.advanceTimersByTimeAsync(0);
			h.session.isIdle = false;
			await vi.advanceTimersByTimeAsync(60_000);
			const outcome = await turn;
			expect(outcome.kind).toBe("time_limit_exhausted");
			expect(h.session.abortCount).toBe(1);
			// A wake after the limit is refused without touching the session again.
			expect(await h.runner.runTurn("again")).toMatchObject({ kind: "time_limit_exhausted" });
			expect(h.session.prompts).toEqual(["wake"]);
		},
		SETTLE_TIMEOUT,
	);

	test(
		"a turn that ends in time leaves no timer behind",
		async () => {
			vi.useFakeTimers();
			const h = wake({ timeLimitMin: 5 });
			const turn = h.runner.runTurn("wake");
			await vi.advanceTimersByTimeAsync(0);
			expect(vi.getTimerCount()).toBe(1);
			settle(h.session);
			await turn;
			expect(vi.getTimerCount()).toBe(0);
		},
		SETTLE_TIMEOUT,
	);
});

describe("repeated output", () => {
	const CUT_MARKER = "[输出因重复被中止，尾部已截断]";
	const SETTLE_TIMEOUT = 5_000;

	/** The session reports a cut turn; the runner decides whether that ends the wake. */
	function reportCut(harness: Harness): void {
		harness.session.isIdle = true;
		harness.session.emit({ type: "agent_settled", aborted: true });
	}

	function assistantAborted(text: string) {
		return { role: "assistant", stopReason: "aborted", content: [{ type: "text", text }] };
	}

	function guardNotice(exhausted: boolean) {
		return { role: "custom", customType: LOOP_GUARD_CUSTOM_TYPE, details: { kind: "stutter", exhausted } };
	}

	// The loop guard appends an exhausted notice to the session before settled listeners
	// run; a recoverable nudge is only sent after they return.

	test(
		"output cut for repeating does not end the wake while the session recovers by itself",
		async () => {
			const h = wake();
			const turn = h.runner.runTurn("wake");
			await vi.waitFor(() => expect(h.session.prompts).toHaveLength(1));
			h.session.messages.push(
				{ role: "user", content: [{ type: "text", text: "wake" }] },
				assistantAborted(`curl -s https://example.com ${CUT_MARKER}`),
			);
			reportCut(h);
			let settledTurn = false;
			void turn.then(() => {
				settledTurn = true;
			});
			await Promise.resolve();
			expect(settledTurn).toBe(false);
			expect(h.releases).toBe(0);

			// The loop guard retried and this time the answer came through.
			h.session.messages.push(guardNotice(false));
			settle(h.session);
			expect((await turn).kind).toBe("completed");
			expect(h.releases).toBe(1);
		},
		SETTLE_TIMEOUT,
	);

	test(
		"output that kept repeating until the loop guard gave up is a model error",
		async () => {
			const h = wake();
			const turn = h.runner.runTurn("wake");
			await vi.waitFor(() => expect(h.session.prompts).toHaveLength(1));
			h.session.messages.push(assistantAborted(`same ${CUT_MARKER}`), guardNotice(true));
			reportCut(h);
			const outcome = await turn;
			expect(outcome.kind).toBe("model_error");
			expect(outcome.detail).toBe("输出重复，自动恢复次数已用尽");
			expect(h.releases).toBe(1);
		},
		SETTLE_TIMEOUT,
	);

	test(
		"an ordinary aborted turn is not mistaken for a repeated-output recovery",
		async () => {
			const h = wake();
			const turn = h.runner.runTurn("wake");
			await vi.waitFor(() => expect(h.session.prompts).toHaveLength(1));
			h.session.messages.push(assistantAborted("stopped by the operator"), guardNotice(true));
			reportCut(h);
			const outcome = await turn;
			expect(outcome.kind).toBe("aborted");
			expect(outcome.detail).toBe("成员执行被中止");
		},
		SETTLE_TIMEOUT,
	);

	test(
		"a new prompt ends the lookback, so an earlier exhausted recovery does not taint the next turn",
		async () => {
			const h = wake();
			const turn = h.runner.runTurn("wake");
			await vi.waitFor(() => expect(h.session.prompts).toHaveLength(1));
			h.session.messages.push(
				guardNotice(true),
				{ role: "user", content: [{ type: "text", text: "wake" }] },
				assistantAborted(`cut ${CUT_MARKER}`),
			);
			reportCut(h);
			let settledTurn = false;
			void turn.then(() => {
				settledTurn = true;
			});
			await Promise.resolve();
			// The exhausted notice belongs to the previous turn, so this one may still recover.
			expect(settledTurn).toBe(false);
			settle(h.session);
			expect((await turn).kind).toBe("completed");
		},
		SETTLE_TIMEOUT,
	);
});

describe("event shape", () => {
	test("every step is stamped with a time and needs only a sequence number to be stored", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(1_000);
		const h = wake();
		const turn = h.runner.runTurn("wake");
		await vi.advanceTimersByTimeAsync(0);
		settle(h.session);
		await turn;
		expect(h.events.length).toBeGreaterThan(0);
		for (const event of h.events) {
			expect(event.at).toBe(1_000);
			expect("seq" in event).toBe(false);
		}
	});
});
