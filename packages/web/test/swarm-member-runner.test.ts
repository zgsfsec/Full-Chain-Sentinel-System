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
	executorAppendPrompt,
	type LocalBoardCheckpointInput,
	type LocalBoardDigestInjectionResult,
	type MemberEventStep,
	parseTargetLines,
	type SwarmMemberRunnerHooks,
	type SwarmMemberSession,
	SwarmMemberTurnRunner,
	TEAM_EXECUTOR_APPEND_PROMPT,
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
	customMessages: Array<{
		message: { customType: string; content: string; display?: boolean; details?: unknown };
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" };
	}> = [];
	sendFailuresRemaining = 0;
	sendAttempts = 0;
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

	async sendCustomMessage(
		message: { customType: string; content: string; display?: boolean; details?: unknown },
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void> {
		this.sendAttempts += 1;
		if (this.sendFailuresRemaining > 0) {
			this.sendFailuresRemaining -= 1;
			throw new Error("custom message failed");
		}
		this.customMessages.push({ message, ...(options ? { options } : {}) });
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
		hooks?: Partial<SwarmMemberRunnerHooks>;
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
			...options.hooks,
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
		expect(EXECUTOR_APPEND_PROMPT).toContain("local_board");
		expect(EXECUTOR_APPEND_PROMPT).toContain("items");
		expect(EXECUTOR_APPEND_PROMPT).toContain("status/requires");
		expect(EXECUTOR_APPEND_PROMPT).toContain("=> next1, next2");
		expect(EXECUTOR_APPEND_PROMPT).toContain("conclude");
		expect(VERIFIER_APPEND_PROMPT).toContain("swarm_submit_review");
		expect(VERIFIER_APPEND_PROMPT).toContain("严禁复核自己提交的成果");
	});

	test("executorAppendPrompt drops the local-board paragraph when localBoard is off", () => {
		vi.stubEnv("SENTINEL_SWARM_INTENT_PROMPT", "");
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH", "off");
		try {
			expect(executorAppendPrompt(false, true)).toBe(EXECUTOR_APPEND_PROMPT);
			expect(executorAppendPrompt(true, true)).toBe(TEAM_EXECUTOR_APPEND_PROMPT);
			for (const team of [false, true]) {
				const prompt = executorAppendPrompt(team, false);
				expect(prompt).not.toContain("local_board");
				expect(prompt).not.toContain("私有小黑板");
				expect(prompt).not.toContain("local-board");
				expect(prompt).toContain("等待不消耗 token");
			}
			// explore_intents dispatch guidance is per-assignment and injected at wake,
			// never in the stable executor system prompt.
			vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH", "");
			const withDispatch = executorAppendPrompt(false, true);
			expect(withDispatch).toBe(EXECUTOR_APPEND_PROMPT);
			expect(withDispatch).not.toContain("explore_intents");
			expect(executorAppendPrompt(false, false)).not.toContain("explore_intents");
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("executorAppendPrompt removes verifier instructions when verifiers are disabled", () => {
		vi.stubEnv("SENTINEL_SWARM_INTENT_PROMPT", "");
		vi.stubEnv("SENTINEL_SWARM_INTENT_DISPATCH", "off");
		try {
			for (const team of [false, true]) {
				const prompt = executorAppendPrompt(team, true, false);
				expect(prompt).toContain("提交后由协调者确认");
				expect(prompt).toContain("收到协调者的返工要求时");
				expect(prompt).toContain("必须提供 source_artifact_id");
				expect(prompt).toContain("自动免复核");
				expect(prompt).toContain("local_board");
				expect(prompt).not.toContain("独立验证者复核");
				expect(prompt).not.toContain("收到验证者的返工要求时");
				expect(prompt).not.toContain("验证者派生");
			}
			const withoutBoard = executorAppendPrompt(false, false, false);
			expect(withoutBoard).not.toContain("local_board");
			expect(withoutBoard).not.toContain("独立验证者复核");
			expect(executorAppendPrompt(false, true, true)).toBe(EXECUTOR_APPEND_PROMPT);
			expect(executorAppendPrompt(true, true, true)).toBe(TEAM_EXECUTOR_APPEND_PROMPT);
		} finally {
			vi.unstubAllEnvs();
		}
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

	test("cumulative local sub-agent usage carries across wakes and reports to the persistence hook", async () => {
		const session = new FakeSession();
		const totals: SentinelGoalUsage[] = [];
		let report: ((usage: SentinelGoalUsage) => void) | undefined;
		const baseHooks = { onSessionReady: () => {}, onEvent: () => {}, onProgress: () => {} };
		const first = new SwarmMemberTurnRunner(
			member(),
			async (input) => {
				report = input.onSubagentUsage;
				return { session, manager: manager("session-1"), release: () => {} };
			},
			{ ...baseHooks, onSubagentUsageTotal: (usage) => void totals.push(usage) },
			{ tokenLimit: null, timeLimitMin: null },
		);
		const turn1 = first.runTurn("wake-1");
		await vi.waitFor(() => expect(session.prompts).toHaveLength(1));
		session.stats = { tokens: { input: 10, output: 10, total: 20 }, cost: 1 };
		report?.({ input: 40, output: 60, total: 100, cost: 5 });
		settle(session);
		await turn1;
		expect(first.subagentUsageTotal()).toEqual({ input: 40, output: 60, total: 100, cost: 5 });
		expect(totals.at(-1)).toEqual({ input: 40, output: 60, total: 100, cost: 5 });

		// The next wake builds a fresh runner; the persisted cumulative total restores earlier child usage.
		const second = new SwarmMemberTurnRunner(
			member({ sessionId: "session-1" }),
			async (input) => {
				report = input.onSubagentUsage;
				return { session, manager: manager("session-1"), release: () => {} };
			},
			{ ...baseHooks, onSubagentUsageTotal: (usage) => void totals.push(usage) },
			{ tokenLimit: null, timeLimitMin: null },
			undefined,
			totals.at(-1),
		);
		session.stats = { tokens: { input: 15, output: 5, total: 20 }, cost: 1 };
		const turn2 = second.runTurn("wake-2");
		await vi.waitFor(() => expect(session.prompts).toHaveLength(2));
		expect(second.currentUsage()).toEqual({ input: 55, output: 65, total: 120, cost: 6 });
		session.stats = { tokens: { input: 18, output: 12, total: 30 }, cost: 2 };
		report?.({ input: 5, output: 5, total: 10, cost: 1 });
		expect(second.currentUsage()).toEqual({ input: 63, output: 77, total: 140, cost: 8 });
		settle(session);
		const outcome = await turn2;
		expect(outcome.usage).toEqual({ input: 63, output: 77, total: 140, cost: 8 });
		expect(totals.at(-1)).toEqual({ input: 45, output: 65, total: 110, cost: 6 });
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

describe("compaction local-board digest injection", () => {
	test("re-injects changed digest with retry, delivery options, abort skip and failure reporting", async () => {
		const compactionStarts: string[] = [];
		const compactionEnds: Array<{ reason: string; aborted: boolean; durationMs: number }> = [];
		const injected: LocalBoardDigestInjectionResult[] = [];
		let digest: { text: string; signature: string } | undefined = {
			text: "【私有小黑板】fact-a",
			signature: "sig-1",
		};
		const h = wake({
			hooks: {
				onCompactionStart: (reason) => compactionStarts.push(reason),
				onCompactionEnd: (reason, aborted, durationMs) => compactionEnds.push({ reason, aborted, durationMs }),
				localBoardDigestForCompaction: () => digest,
				onLocalBoardDigestInjected: (result) => injected.push(result),
			},
		});
		h.session.sendFailuresRemaining = 1;
		const turn = h.runner.runTurn("wake up");
		await vi.waitFor(() => expect(h.session.prompts).toEqual(["wake up"]));

		h.session.emit({ type: "compaction_start", reason: "threshold" });
		h.session.emit({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: false });
		await vi.waitFor(() => expect(h.session.customMessages).toHaveLength(1));
		expect(compactionStarts).toEqual(["threshold"]);
		expect(compactionEnds).toHaveLength(1);
		expect(compactionEnds[0]).toMatchObject({ reason: "threshold", aborted: false });
		expect(compactionEnds[0]?.durationMs ?? -1).toBeGreaterThanOrEqual(0);
		expect(h.session.sendAttempts).toBe(2);
		expect(h.session.customMessages[0]).toMatchObject({
			message: { customType: "swarm-local-board-digest", content: "【私有小黑板】fact-a", display: false },
			options: { deliverAs: "steer" },
		});
		expect(injected.at(-1)).toMatchObject({ signature: "sig-1", retried: true, ok: true });

		// Idle session uses triggerTurn:false instead of steer.
		h.session.isStreaming = false;
		digest = { text: "【私有小黑板】fact-b", signature: "sig-2" };
		h.session.emit({ type: "compaction_start", reason: "threshold" });
		h.session.emit({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: false });
		await vi.waitFor(() => expect(h.session.customMessages).toHaveLength(2));
		expect(h.session.customMessages[1]?.options).toEqual({ triggerTurn: false });

		// Aborted compaction still fires the end hook but never injects.
		digest = { text: "【私有小黑板】fact-c", signature: "sig-3" };
		h.session.emit({ type: "compaction_start", reason: "threshold" });
		h.session.emit({ type: "compaction_end", reason: "overflow", aborted: true, willRetry: false });
		await Promise.resolve();
		expect(compactionEnds.at(-1)).toMatchObject({ reason: "overflow", aborted: true });
		expect(h.session.customMessages).toHaveLength(2);
		expect(injected).toHaveLength(2);

		// Two failures exhaust the single retry and report the error once.
		digest = { text: "【私有小黑板】fact-d", signature: "sig-4" };
		h.session.sendFailuresRemaining = 2;
		const attemptsBefore = h.session.sendAttempts;
		h.session.emit({ type: "compaction_start", reason: "threshold" });
		h.session.emit({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: false });
		await vi.waitFor(() => expect(injected.at(-1)?.ok).toBe(false));
		expect(h.session.sendAttempts - attemptsBefore).toBe(2);
		expect(injected.at(-1)).toMatchObject({ signature: "sig-4", retried: true, ok: false });
		expect(injected.at(-1)?.error).toContain("custom message failed");

		// Empty digest skips sending entirely.
		digest = undefined;
		h.session.emit({ type: "compaction_start", reason: "threshold" });
		h.session.emit({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: false });
		await Promise.resolve();
		expect(h.session.sendAttempts - attemptsBefore).toBe(2);

		settle(h.session);
		expect((await turn).kind).toBe("completed");
	});
});

describe("mid-turn local-board checkpoint", () => {
	function emitTool(
		session: FakeSession,
		id: string,
		options: {
			toolName?: string;
			action?: string;
			isError?: boolean;
			parentToolCallId?: string;
		} = {},
	): void {
		const toolName = options.toolName ?? "bash";
		const parent = options.parentToolCallId ? { parentToolCallId: options.parentToolCallId } : {};
		if (toolName === "local_board") {
			session.emit({
				type: "tool_execution_start",
				toolCallId: id,
				toolName,
				args: { action: options.action ?? "upsert" },
				...parent,
			});
		}
		session.emit({
			type: "tool_execution_end",
			toolCallId: id,
			toolName,
			result: { content: [] },
			isError: options.isError === true,
			...parent,
		});
	}

	async function startTurn(h: Harness): Promise<{ turn: ReturnType<SwarmMemberTurnRunner["runTurn"]> }> {
		const turn = h.runner.runTurn("wake");
		await vi.advanceTimersByTimeAsync(0);
		expect(h.session.prompts).toHaveLength(1);
		return { turn };
	}

	test("fires at 12 tool ends and not 11, injects steer with details and a status note", async () => {
		vi.useFakeTimers();
		const inputs: LocalBoardCheckpointInput[] = [];
		const h = wake({
			hooks: {
				localBoardCheckpoint: (input) => {
					inputs.push(input);
					const checkpoint = input.checkpointsSent + 1;
					return {
						text: `checkpoint-${checkpoint}`,
						signature: `sig-${checkpoint}`,
						details: { custom: checkpoint },
					};
				},
			},
		});
		const { turn } = await startTurn(h);
		for (let i = 0; i < 11; i += 1) emitTool(h.session, `c${i}`);
		expect(inputs).toHaveLength(0);
		expect(h.session.customMessages).toHaveLength(0);
		expect(statusNotes(h).some((note) => note.includes("私有小黑板检查点"))).toBe(false);

		emitTool(h.session, "c11");
		expect(inputs).toEqual([
			{
				toolEndsSinceLocalBoard: 12,
				toolEndsSinceCheckpoint: 12,
				elapsedMs: 0,
				checkpointsSent: 0,
				writesThisTurn: 0,
			},
		]);
		expect(h.session.customMessages).toHaveLength(1);
		expect(h.session.customMessages[0]).toMatchObject({
			message: {
				customType: "swarm-local-board-checkpoint",
				content: "checkpoint-1",
				display: false,
				details: { custom: 1 },
			},
			options: { deliverAs: "steer" },
		});
		expect(statusNotes(h).at(-1)).toBe("私有小黑板检查点 #1 已注入（12 次工具调用未更新）");
		settle(h.session);
		await turn;
	});

	test("time threshold needs 4 minutes and 2 tool ends; cooldown is 6 minutes; caps at 4 per turn", async () => {
		vi.useFakeTimers();
		const inputs: LocalBoardCheckpointInput[] = [];
		const h = wake({
			hooks: {
				localBoardCheckpoint: (input) => {
					inputs.push(input);
					const checkpoint = input.checkpointsSent + 1;
					return { text: `cp-${checkpoint}`, signature: `sig-${checkpoint}` };
				},
			},
		});
		const { turn } = await startTurn(h);
		await vi.advanceTimersByTimeAsync(4 * 60_000);
		emitTool(h.session, "t1");
		expect(inputs).toHaveLength(0);
		emitTool(h.session, "t2");
		expect(inputs).toHaveLength(1);
		expect(inputs[0]).toMatchObject({
			toolEndsSinceLocalBoard: 2,
			toolEndsSinceCheckpoint: 2,
			elapsedMs: 240_000,
			checkpointsSent: 0,
		});
		// Cooldown: 12 more tool ends right away do not inject again.
		for (let i = 0; i < 12; i += 1) emitTool(h.session, `cool-${i}`);
		expect(inputs).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(6 * 60_000);
		emitTool(h.session, "after-cooldown");
		expect(inputs).toHaveLength(2);
		expect(inputs[1]).toMatchObject({ checkpointsSent: 1, boardSignature: "sig-1" });

		// Two more checkpoints reach the per-turn max of 4; a fifth is refused.
		for (let k = 0; k < 2; k += 1) {
			await vi.advanceTimersByTimeAsync(6 * 60_000);
			for (let i = 0; i < 12; i += 1) emitTool(h.session, `more-${k}-${i}`);
		}
		expect(inputs.map((input) => input.checkpointsSent)).toEqual([0, 1, 2, 3]);
		await vi.advanceTimersByTimeAsync(6 * 60_000);
		for (let i = 0; i < 12; i += 1) emitTool(h.session, `extra-${i}`);
		expect(inputs).toHaveLength(4);
		expect(h.session.customMessages).toHaveLength(4);
		settle(h.session);
		await turn;
	});

	test("successful local_board resets unupdated count and counts writes; errors count as ends; nested events are ignored", async () => {
		vi.useFakeTimers();
		const inputs: LocalBoardCheckpointInput[] = [];
		const h = wake({
			hooks: {
				localBoardCheckpoint: (input) => {
					inputs.push(input);
					const checkpoint = input.checkpointsSent + 1;
					return { text: `cp-${checkpoint}`, signature: `sig-${checkpoint}` };
				},
			},
		});
		const { turn } = await startTurn(h);
		// Nested local_board write (parentToolCallId) is ignored entirely.
		emitTool(h.session, "nested-lb", {
			toolName: "local_board",
			action: "upsert",
			parentToolCallId: "parent-1",
		});
		for (let i = 0; i < 5; i += 1) emitTool(h.session, `n${i}`);
		emitTool(h.session, "lb-write", { toolName: "local_board", action: "upsert" });
		for (let i = 0; i < 7; i += 1) emitTool(h.session, `m${i}`);
		expect(inputs).toHaveLength(1);
		expect(inputs[0]).toMatchObject({
			toolEndsSinceLocalBoard: 7,
			toolEndsSinceCheckpoint: 12,
			writesThisTurn: 1,
		});

		// An errored local_board call counts as a tool end, does not reset or count as a write.
		// After the 6 minute cooldown the wall-clock watchdog fires with those 3 tool ends counted.
		emitTool(h.session, "e1");
		emitTool(h.session, "e2");
		emitTool(h.session, "lb-error", { toolName: "local_board", action: "upsert", isError: true });
		expect(inputs).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(6 * 60_000);
		expect(inputs).toHaveLength(2);
		expect(inputs[1]).toMatchObject({
			toolEndsSinceLocalBoard: 3,
			toolEndsSinceCheckpoint: 3,
			writesThisTurn: 1,
		});
		settle(h.session);
		await turn;
	});

	test("skips sends without a hook, while non-streaming, settled/cancelled, or without sendCustomMessage", async () => {
		vi.useFakeTimers();
		const plain = wake();
		const { turn: plainTurn } = await startTurn(plain);
		for (let i = 0; i < 12; i += 1) emitTool(plain.session, `p${i}`);
		expect(plain.session.customMessages).toHaveLength(0);
		settle(plain.session);
		await plainTurn;

		const streaming = wake({
			hooks: { localBoardCheckpoint: () => ({ text: "cp", signature: "s" }) },
		});
		streaming.session.isStreaming = false;
		const { turn: streamingTurn } = await startTurn(streaming);
		streaming.session.isStreaming = false;
		for (let i = 0; i < 12; i += 1) emitTool(streaming.session, `s${i}`);
		expect(streaming.session.customMessages).toHaveLength(0);
		streaming.session.isStreaming = true;
		emitTool(streaming.session, "s-ready");
		expect(streaming.session.customMessages).toHaveLength(1);
		settle(streaming.session);
		await streamingTurn;

		const noMethod = wake({
			hooks: { localBoardCheckpoint: () => ({ text: "cp", signature: "s" }) },
		});
		const { turn: noMethodTurn } = await startTurn(noMethod);
		(noMethod.session as unknown as { sendCustomMessage?: unknown }).sendCustomMessage = undefined;
		for (let i = 0; i < 12; i += 1) emitTool(noMethod.session, `x${i}`);
		expect(noMethod.session.customMessages).toHaveLength(0);
		settle(noMethod.session);
		await noMethodTurn;

		const cancelled = wake({
			hooks: { localBoardCheckpoint: () => ({ text: "cp", signature: "s" }) },
		});
		const { turn: cancelledTurn } = await startTurn(cancelled);
		await cancelled.runner.abort("stop");
		for (let i = 0; i < 12; i += 1) emitTool(cancelled.session, `z${i}`);
		expect(cancelled.session.customMessages).toHaveLength(0);
		await cancelledTurn;

		const settled = wake({
			hooks: { localBoardCheckpoint: () => ({ text: "cp", signature: "s" }) },
		});
		const { turn: settledTurn } = await startTurn(settled);
		settle(settled.session);
		await settledTurn;
		for (let i = 0; i < 12; i += 1) emitTool(settled.session, `q${i}`);
		expect(settled.session.customMessages).toHaveLength(0);
	});

	test("swallows a rejected checkpoint send", async () => {
		vi.useFakeTimers();
		const h = wake({
			hooks: { localBoardCheckpoint: () => ({ text: "cp", signature: "s" }) },
		});
		const { turn } = await startTurn(h);
		h.session.sendFailuresRemaining = 1;
		for (let i = 0; i < 12; i += 1) emitTool(h.session, `r${i}`);
		await Promise.resolve();
		expect(h.session.sendAttempts).toBe(1);
		expect(h.session.customMessages).toHaveLength(0);
		expect(statusNotes(h).at(-1)).toBe("私有小黑板检查点 #1 已注入（12 次工具调用未更新）");
		settle(h.session);
		await turn;
	});

	test("wall-clock watchdog fires after 6 minutes even with zero tool ends, respects cooldown/cap, and clears on settle", async () => {
		vi.useFakeTimers();
		const inputs: LocalBoardCheckpointInput[] = [];
		const h = wake({
			hooks: {
				localBoardCheckpoint: (input) => {
					inputs.push(input);
					const checkpoint = input.checkpointsSent + 1;
					return { text: `cp-${checkpoint}`, signature: `sig-${checkpoint}` };
				},
			},
		});
		const { turn } = await startTurn(h);
		// A single long/hung tool: no tool ends at all.
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		expect(inputs).toHaveLength(0);
		expect(h.session.customMessages).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(inputs).toHaveLength(1);
		expect(inputs[0]).toMatchObject({
			toolEndsSinceLocalBoard: 0,
			toolEndsSinceCheckpoint: 0,
			elapsedMs: 6 * 60_000,
			checkpointsSent: 0,
		});
		expect(h.session.customMessages).toHaveLength(1);
		expect(h.session.customMessages[0]?.message.details).toMatchObject({
			kind: "mid-turn-local-board-checkpoint",
			checkpoint: 1,
			toolEnds: 0,
			elapsedMs: 6 * 60_000,
			reason: "wall_clock",
		});
		expect(h.session.customMessages[0]?.options).toEqual({ deliverAs: "steer" });
		expect(statusNotes(h).at(-1)).toBe("私有小黑板检查点 #1 已注入（0 次工具调用未更新）");

		// Cooldown: at 6 minutes after the first checkpoint the next watchdog tick fires.
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		expect(inputs).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(inputs).toHaveLength(2);
		expect(inputs[1]?.checkpointsSent).toBe(1);

		// Settling clears the watchdog interval: advancing far past the cap never fires again.
		settle(h.session);
		await turn;
		await vi.advanceTimersByTimeAsync(30 * 60_000);
		expect(inputs).toHaveLength(2);
		expect(h.session.customMessages).toHaveLength(2);
	});

	test("time threshold still needs 4 minutes and 2 tool ends (watchdog does not fire at 4 minutes with 0 tools)", async () => {
		vi.useFakeTimers();
		const inputs: LocalBoardCheckpointInput[] = [];
		const h = wake({
			hooks: {
				localBoardCheckpoint: (input) => {
					inputs.push(input);
					return { text: `cp-${input.checkpointsSent + 1}`, signature: `sig-${input.checkpointsSent + 1}` };
				},
			},
		});
		const { turn } = await startTurn(h);
		await vi.advanceTimersByTimeAsync(4 * 60_000);
		expect(inputs).toHaveLength(0);
		emitTool(h.session, "one");
		expect(inputs).toHaveLength(0);
		// Two completed tool ends at >=4 minutes satisfy the time trigger.
		emitTool(h.session, "two");
		expect(inputs).toHaveLength(1);
		expect(inputs[0]).toMatchObject({ toolEndsSinceLocalBoard: 2, toolEndsSinceCheckpoint: 2 });
		settle(h.session);
		await turn;
	});

	test("a successful compaction digest updates the boardSignature passed to the next checkpoint", async () => {
		vi.useFakeTimers();
		const inputs: LocalBoardCheckpointInput[] = [];
		const h = wake({
			hooks: {
				localBoardDigestForCompaction: () => ({ text: "digest-1", signature: "sig-digest" }),
				localBoardCheckpoint: (input) => {
					inputs.push(input);
					const checkpoint = input.checkpointsSent + 1;
					return { text: `cp-${checkpoint}`, signature: `sig-cp-${checkpoint}` };
				},
			},
		});
		const { turn } = await startTurn(h);
		h.session.emit({ type: "compaction_start", reason: "threshold" });
		h.session.emit({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: false });
		await vi.advanceTimersByTimeAsync(0);
		expect(h.session.customMessages.some((item) => item.message.customType === "swarm-local-board-digest")).toBe(
			true,
		);
		for (let i = 0; i < 12; i += 1) emitTool(h.session, `c${i}`);
		expect(inputs).toHaveLength(1);
		expect(inputs[0]?.boardSignature).toBe("sig-digest");

		await vi.advanceTimersByTimeAsync(6 * 60_000);
		for (let i = 0; i < 2; i += 1) emitTool(h.session, `c2-${i}`);
		expect(inputs).toHaveLength(2);
		expect(inputs[1]?.boardSignature).toBe("sig-cp-1");
		settle(h.session);
		await turn;
	});
});

describe("playbook cue hook", () => {
	test("receives tool start args, skips nested tool events and delivers a steer custom message", async () => {
		const inputs: Array<{ toolName: string; args: unknown; result: unknown; cuesSentThisTurn: number }> = [];
		const h = wake({
			hooks: {
				playbookCue: (input) => {
					inputs.push(input);
					return {
						text: `cue-${input.cuesSentThisTurn}`,
						details: { cards: ["jwt-auth-audit"] },
					};
				},
			},
		});
		const turn = h.runner.runTurn("wake");
		await vi.waitFor(() => expect(h.session.prompts).toHaveLength(1));
		h.session.isStreaming = true;

		h.session.emit({
			type: "tool_execution_start",
			toolCallId: "c1",
			toolName: "bash",
			args: { command: "curl target" },
		});
		h.session.emit({
			type: "tool_execution_end",
			toolCallId: "c1",
			toolName: "bash",
			result: { content: [{ type: "text", text: "probe-cue-jwt" }] },
			isError: false,
		});
		expect(inputs).toHaveLength(1);
		expect(inputs[0]).toMatchObject({
			toolName: "bash",
			args: { command: "curl target" },
			cuesSentThisTurn: 0,
		});
		expect(h.session.customMessages).toHaveLength(1);
		expect(h.session.customMessages[0]?.message).toMatchObject({
			customType: "swarm-playbook-cue",
			content: "cue-0",
			display: false,
			details: { cards: ["jwt-auth-audit"] },
		});
		expect(h.session.customMessages[0]?.options).toEqual({ deliverAs: "steer" });

		// Nested sub-agent tool events are ignored before the hook is called.
		h.session.emit({
			type: "tool_execution_start",
			toolCallId: "p1",
			toolName: "bash",
			args: { command: "nested" },
			parentToolCallId: "parent",
		});
		h.session.emit({
			type: "tool_execution_end",
			toolCallId: "p1",
			toolName: "bash",
			result: { content: [{ type: "text", text: "probe-cue-spa" }] },
			isError: false,
			parentToolCallId: "parent",
		});
		expect(inputs).toHaveLength(1);
		expect(h.session.customMessages).toHaveLength(1);

		// Non-streaming sessions do not receive cues.
		h.session.isStreaming = false;
		h.session.emit({
			type: "tool_execution_start",
			toolCallId: "c2",
			toolName: "bash",
			args: {},
		});
		h.session.emit({
			type: "tool_execution_end",
			toolCallId: "c2",
			toolName: "bash",
			result: { content: [{ type: "text", text: "probe-cue-zip" }] },
			isError: false,
		});
		expect(inputs).toHaveLength(1);
		expect(h.session.customMessages).toHaveLength(1);

		// A rejected send is swallowed and the running count still advances.
		h.session.isStreaming = true;
		h.session.sendFailuresRemaining = 1;
		h.session.emit({
			type: "tool_execution_start",
			toolCallId: "c3",
			toolName: "bash",
			args: {},
		});
		h.session.emit({
			type: "tool_execution_end",
			toolCallId: "c3",
			toolName: "bash",
			result: { content: [{ type: "text", text: "probe-cue-zip" }] },
			isError: false,
		});
		expect(inputs).toHaveLength(2);
		expect(h.session.customMessages).toHaveLength(1);

		// Sessions without sendCustomMessage are safe (no throw).
		(h.session as unknown as { sendCustomMessage?: unknown }).sendCustomMessage = undefined;
		h.session.emit({
			type: "tool_execution_start",
			toolCallId: "c4",
			toolName: "bash",
			args: {},
		});
		h.session.emit({
			type: "tool_execution_end",
			toolCallId: "c4",
			toolName: "bash",
			result: { content: [{ type: "text", text: "probe-cue-log4j" }] },
			isError: false,
		});
		expect(inputs).toHaveLength(2);
		expect(h.session.customMessages).toHaveLength(1);

		settle(h.session);
		await turn;
	});

	test("skips parent codemode cues when nested playbook/local-board/swarm meta tools ran", async () => {
		const inputs: string[] = [];
		const h = wake({
			hooks: {
				playbookCue: (input) => {
					inputs.push(input.toolName);
					return { text: `cue-${inputs.length}` };
				},
			},
		});
		const turn = h.runner.runTurn("wake");
		await vi.waitFor(() => expect(h.session.prompts).toHaveLength(1));
		h.session.isStreaming = true;
		const emitStart = (toolCallId: string, toolName: string, parentToolCallId?: string) =>
			h.session.emit({
				type: "tool_execution_start",
				toolCallId,
				toolName,
				args: {},
				...(parentToolCallId ? { parentToolCallId } : {}),
			});
		const emitEnd = (toolCallId: string, toolName: string, parentToolCallId?: string) =>
			h.session.emit({
				type: "tool_execution_end",
				toolCallId,
				toolName,
				result: { content: [{ type: "text", text: "probe-cue-jwt" }] },
				isError: false,
				...(parentToolCallId ? { parentToolCallId } : {}),
			});

		for (const [parentId, nestedTool] of [
			["cm-read", "playbook_read"],
			["cm-search", "playbook_search"],
			["cm-local", "local_board"],
			["cm-board", "swarm_read_board"],
		] as const) {
			emitStart(parentId, "codemode");
			emitStart(`${parentId}-nested`, nestedTool, parentId);
			emitEnd(`${parentId}-nested`, nestedTool, parentId);
			emitEnd(parentId, "codemode");
		}
		expect(inputs).toHaveLength(0);
		expect(h.session.customMessages).toHaveLength(0);

		// Non-meta nested tools do not suppress the parent codemode cue.
		emitStart("cm-bash", "codemode");
		emitStart("cm-bash-nested", "bash", "cm-bash");
		emitEnd("cm-bash-nested", "bash", "cm-bash");
		emitEnd("cm-bash", "codemode");
		expect(inputs).toEqual(["codemode"]);
		expect(h.session.customMessages).toHaveLength(1);

		settle(h.session);
		await turn;
	});
});
