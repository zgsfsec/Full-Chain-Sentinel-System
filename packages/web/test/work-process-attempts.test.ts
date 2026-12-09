import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { type WorkProcessCompletion, WorkProcesses } from "../src/work-process.ts";
import type { WorkProcessSources } from "../src/work-process-source.ts";
import { WorkProcessStore } from "../src/work-process-store.ts";
import type { WorkAttempt } from "../src/work-process-types.ts";
import { workEvidence, workReply, workSnapshot } from "./work-process-fixtures.ts";

let dir: string;
const resources: WorkProcesses[] = [];
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "work-link-attempts-"));
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});
afterEach(() => {
	for (const resource of resources.splice(0)) resource.close();
	vi.useRealTimers();
	rmSync(dir, { force: true, recursive: true });
});

function harness(complete: WorkProcessCompletion) {
	const snapshot = workSnapshot();
	const sources: WorkProcessSources = {
		list: async () => [snapshot.source],
		load: async () => structuredClone(snapshot),
		original: async (_ref, entry) => ({ text: entry.text, truncated: false }),
	};
	const store = new WorkProcessStore(join(dir, "process.db"));
	const manager = new WorkProcesses(store, sources, complete);
	resources.push(manager);
	return { manager, store, sources, ref: snapshot.source };
}

describe("work-link attempt log", () => {
	test("a successful analysis leaves one row describing the call", async () => {
		const { manager, store, ref } = harness(async (input) => workReply(input));
		await manager.control(ref, "analyze");
		await vi.advanceTimersByTimeAsync(0);
		expect(store.attempts(ref)).toEqual([
			{
				at: Date.now(),
				outcome: "success",
				error: null,
				model: "test-analysis",
				batchSize: 1,
				compact: false,
				durationMs: 0,
				pending: 1,
				revision: 1,
				usage: { input: 10, output: 20, total: 30 },
			},
		]);
	});

	test("a failure keeps its reason after the next success overwrites the link's error", async () => {
		const complete = vi
			.fn<WorkProcessCompletion>()
			.mockRejectedValueOnce(new Error("Connection error. (finish_reason=error, completion_tokens=0)"))
			.mockImplementation(async (input) => workReply(input));
		const { manager, store, ref } = harness(complete);
		await manager.control(ref, "enable");
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(3000);
		expect(store.get(ref)).toMatchObject({ error: null, revision: 1 });
		expect(store.attempts(ref).map((attempt) => attempt.outcome)).toEqual(["success", "error"]);
		expect(store.attempts(ref)[1].error).toBe("Connection error. (finish_reason=error, completion_tokens=0)");
	});

	test("a refused answer is logged as refused, not as a transport failure", async () => {
		const complete = vi
			.fn<WorkProcessCompletion>()
			.mockImplementationOnce(async (input) => ({ ...workReply(input), content: '{"nodes":[],"edges":[]}' }))
			.mockImplementation(async (input) => workReply(input));
		const { manager, store, ref } = harness(complete);
		await manager.control(ref, "analyze");
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(3000);
		const refused = store.attempts(ref).find((attempt) => attempt.outcome === "refused");
		expect(refused?.error).toContain("数量无效");
		expect(refused?.model).toBe("test-analysis");
	});

	test("a truncated answer is logged with the batch it asked for, and the retry too", async () => {
		const complete = vi
			.fn<WorkProcessCompletion>()
			.mockImplementationOnce(async (input) => ({ ...workReply(input), finishReason: "length" }))
			.mockImplementation(async (input) => workReply(input));
		const { manager, store, ref, sources } = harness(complete);
		const base = await sources.load(ref);
		sources.load = async () => ({
			...structuredClone(base),
			lanes: [{ ...base.lanes[0], evidence: Array.from({ length: 4 }, (_, index) => workEvidence(`e${index}`)) }],
		});
		await manager.control(ref, "analyze");
		await vi.advanceTimersByTimeAsync(0);
		// The truncated call asked for 4, the retry for 2, and the lane's remaining
		// 2 records were analyzed by the run that followed.
		expect(store.attempts(ref).map((attempt) => [attempt.outcome, attempt.batchSize, attempt.compact])).toEqual([
			["success", 2, false],
			["success", 2, false],
			["truncated", 4, false],
		]);
		expect(store.attempts(ref)[2].error).toContain("finish_reason=length");
	});

	test("a timeout is told apart from an ordinary failure", async () => {
		const timeout = new Error("The operation was aborted due to timeout");
		timeout.name = "TimeoutError";
		const { manager, store, ref } = harness(async () => {
			throw timeout;
		});
		await manager.control(ref, "analyze");
		await vi.advanceTimersByTimeAsync(0);
		expect(store.attempts(ref)[0]).toMatchObject({ outcome: "timeout", error: timeout.message, usage: { total: 0 } });
	});

	test("a failure that never reached the model is still logged", async () => {
		const { manager, store, ref, sources } = harness(async (input) => workReply(input));
		const load = sources.load;
		let calls = 0;
		sources.load = async (target) => {
			calls += 1;
			// The control call loads the sources itself; the run's own load fails,
			// so no model call is ever made.
			if (calls === 1) return load(target);
			throw new Error("source unavailable");
		};
		await manager.control(ref, "analyze");
		await vi.advanceTimersByTimeAsync(0);
		expect(store.attempts(ref)[0]).toMatchObject({ outcome: "error", error: "source unavailable", model: null });
	});

	test("a cancelled run records that the batch was tried and dropped", async () => {
		let release: (() => void) | undefined;
		const complete = vi.fn<WorkProcessCompletion>().mockImplementation(async (input) => {
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return workReply(input);
		});
		const { manager, store, ref } = harness(complete);
		await manager.control(ref, "enable");
		await vi.advanceTimersByTimeAsync(0);
		await manager.control(ref, "pause");
		release?.();
		await vi.advanceTimersByTimeAsync(0);
		expect(store.attempts(ref)[0]).toMatchObject({ outcome: "aborted", revision: 0 });
	});

	test("only the newest attempts of a link are kept", () => {
		const store = new WorkProcessStore(join(dir, "process.db"));
		const ref = workSnapshot().source;
		const attempt = (at: number): WorkAttempt => ({
			at,
			outcome: "error",
			error: `failure ${at}`,
			model: "test-analysis",
			batchSize: 12,
			compact: false,
			durationMs: 1,
			pending: 3,
			revision: 0,
			usage: { input: 0, output: 0, total: 0 },
		});
		for (let at = 1; at <= 505; at++) store.recordAttempt(ref, attempt(at));
		const kept = store.attempts(ref, 1000);
		expect(kept).toHaveLength(500);
		expect(kept[0].at).toBe(505);
		expect(kept.at(-1)?.at).toBe(6);
		store.close();
	});

	test("deleting a link deletes its attempts", async () => {
		const { manager, store, ref } = harness(async (input) => workReply(input));
		await manager.control(ref, "analyze");
		await vi.advanceTimersByTimeAsync(0);
		expect(store.attempts(ref)).toHaveLength(1);
		manager.delete(ref);
		expect(store.attempts(ref)).toEqual([]);
	});
});
