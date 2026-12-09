import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { type WorkProcessCompletion, WorkProcesses } from "../src/work-process.ts";
import { WorkProcessStore } from "../src/work-process-store.ts";
import type {
	WorkEvidence,
	WorkLane,
	WorkProcess,
	WorkProcessRef,
	WorkSourceSnapshot,
} from "../src/work-process-types.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const ref: WorkProcessRef = { projectId: "p1", kind: "engine", id: "e1" };

function record(id: string, ownerId: string): WorkEvidence {
	return { id, ownerId, at: 1, kind: "assistant", text: `记录 ${id}`, entryId: id, truncated: false };
}

function lanes(...owners: string[]): WorkLane[] {
	return owners.map((ownerId) => ({
		ownerId,
		parentId: `task:${ownerId}`,
		evidence: [record(`${ownerId}:e1`, ownerId)],
	}));
}

function snapshot(ownerIds: string[]): WorkSourceSnapshot {
	return {
		source: { ...ref, title: "工程", projectName: "项目", updatedAt: 1, active: false },
		nodes: [],
		edges: [],
		lanes: lanes(...ownerIds),
	};
}

function harness(ownerIds: string[], complete: WorkProcessCompletion, seed?: WorkProcess) {
	const dir = mkdtempSync(join(tmpdir(), "work-process-wait-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const store = new WorkProcessStore(join(dir, "work-process.db"));
	if (seed) store.save(seed);
	const processes = new WorkProcesses(
		store,
		{
			list: async () => [],
			load: async () => snapshot(ownerIds),
			original: async () => ({ text: "", truncated: false }),
		},
		complete,
	);
	cleanups.push(() => processes.close());
	return processes;
}

/** One node citing the whole batch is the smallest reply the analyzer accepts. */
const analyzing: WorkProcessCompletion = async (input) => {
	const batch = (JSON.parse(input) as { batchEvidenceIds: string[] }).batchEvidenceIds;
	return {
		content: JSON.stringify({
			nodes: [
				{
					id: "new-1",
					kind: "step",
					title: "步骤",
					intent: "意图",
					intentBasis: "unknown",
					quote: "",
					status: "unknown",
					actions: [],
					outcomes: [],
					evidenceIds: batch,
					confidence: 0.5,
				},
			],
			edges: [],
		}),
		reasoning: "",
		finishReason: "stop",
		rawFinishReason: "stop",
		usage: { input: 1, output: 1, total: 2 },
		model: "test-model",
	};
};

function enabledProcess(): WorkProcess {
	return {
		...ref,
		projectName: "项目",
		title: "工程",
		updatedAt: 1,
		active: false,
		enabled: true,
		running: false,
		error: null,
		retry: null,
		nodes: [],
		edges: [],
		evidence: [],
		consumed: {},
		pending: 0,
		revision: 0,
		model: null,
		usage: { input: 0, output: 0, total: 0 },
		lastAnalyzedAt: null,
	};
}

test("waiting ends once the named lanes hold nothing unconsumed", async () => {
	const processes = harness(["task-1", "task-2"], analyzing);
	await processes.control(ref, "enable");
	const result = await processes.waitForLanes(ref, ["task-1"], { deadlineAt: Date.now() + 5000, intervalMs: 50 });
	expect(result).toMatchObject({ complete: true, reason: "settled", pending: [] });
});

test("waiting stops at the deadline and reports what is still unanalyzed", async () => {
	const complete = vi.fn<WorkProcessCompletion>(async () => {
		throw new Error("模型不可用");
	});
	const processes = harness(["task-1"], complete);
	await processes.control(ref, "enable");
	const result = await processes.waitForLanes(ref, ["task-1"], { deadlineAt: Date.now() + 300, intervalMs: 50 });
	expect(result.complete).toBe(false);
	expect(result.reason).toBe("timeout");
	expect(result.pending).toEqual([{ ownerId: "task-1", pending: 1 }]);
	expect(result.error).toContain("模型不可用");
});

test("waiting is refused instead of burning the deadline when recording is off", async () => {
	const complete = vi.fn<WorkProcessCompletion>(analyzing);
	const processes = harness(["task-1"], complete);
	const result = await processes.waitForLanes(ref, ["task-1"], { deadlineAt: Date.now() + 5000, intervalMs: 50 });
	expect(result).toMatchObject({ complete: false, reason: "disabled" });
	expect(complete).not.toHaveBeenCalled();
});

test("a lane somebody is waiting for is analyzed before the others", async () => {
	const seen: string[] = [];
	const processes = harness(
		["task-a", "task-b"],
		async (input, signal) => {
			seen.push((JSON.parse(input) as { ownerId: string }).ownerId);
			return analyzing(input, signal);
		},
		// Seeded rather than enabled through `control`, which would start
		// analyzing before the waiter has said which lane it is blocked on.
		enabledProcess(),
	);
	await processes.waitForLanes(ref, ["task-b"], { deadlineAt: Date.now() + 5000, intervalMs: 50 });
	expect(seen[0]).toBe("task-b");
});

test("a lane nobody waits for does not hold the waiter back", async () => {
	const processes = harness(["task-a", "task-b"], analyzing);
	await processes.control(ref, "enable");
	const started = Date.now();
	const result = await processes.waitForLanes(ref, ["task-a"], { deadlineAt: Date.now() + 5000, intervalMs: 50 });
	expect(result.complete).toBe(true);
	// Both lanes are consumed in the end, but the waiter returned without
	// waiting for the lane it was not asked about.
	expect(Date.now() - started).toBeLessThan(4000);
});
