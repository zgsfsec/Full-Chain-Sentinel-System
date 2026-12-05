/**
 * Task-level supervision inside an engineering run: the engine switch arms a
 * worker session that already carries its objective, the audit keeps the
 * 工程/任务 provenance, and the hourly budget bounds what the run spends on the
 * observer model.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test } from "vitest";
import { addLibraryEntry, setLibraryRole } from "../src/model-library.ts";
import type { SentinelSupervisorCall, SentinelSupervisorStrategyEntry } from "../src/protocol.ts";
import { Supervisor } from "../src/supervisor.ts";
import { SUPERVISOR_DEFAULTS, writeSupervisorConfig } from "../src/supervisor-config.ts";
import { SupervisorStore } from "../src/supervisor-store.ts";

interface FakeEntry {
	type: string;
	customType?: string;
	data?: unknown;
	message?: { role?: string; toolCallId?: string; content?: unknown };
}

function fakeManager(entries: FakeEntry[], sessionId: string): SessionManager {
	return {
		getBranch: () => entries,
		getEntries: () => entries,
		getSessionId: () => sessionId,
		getSessionFile: () => `/tmp/${sessionId}.jsonl`,
		getSessionName: () => "任务会话",
		appendCustomEntry: (customType: string, data?: unknown) => {
			entries.push({ type: "custom", customType, data });
			return "entry";
		},
	} as unknown as SessionManager;
}

/** A worker session that already carries the task objective. */
function workerEntries(): FakeEntry[] {
	return [
		{ type: "custom", customType: "other", data: { ignored: true } },
		{ type: "message", message: { role: "user", content: "对 10.0.0.1 做 Web 侦察" } },
	];
}

function call(index: number): SentinelSupervisorCall {
	return {
		callId: `call-${index}`,
		at: 1_700_000_000_000 + index,
		tool: "bash",
		args: `curl http://target/api/item?id=${index}`,
		status: "ok",
		durationMs: 10,
		outputBytes: 100,
		outputHash: `hash-${index}`,
		outputHead: `HTTP/1.1 200 OK ${index}`,
		outputTail: "",
		httpStatus: 200,
		newEndpoints: [`http://target/api/item${index}`],
		newParams: [],
		newEvidence: true,
		signals: ["http:200"],
	};
}

const aggressive: SentinelSupervisorStrategyEntry[] = [
	{ strategy: "offensive", customStrategyId: null, name: "红队推进", instructions: "优先横向" },
];

let root = "";
let agentDir = "";
let store: SupervisorStore;
let supervisor: Supervisor;
let modelCalls = 0;

function attachWorker(sessionId: string, engineId: string | null, taskId: string | null): FakeEntry[] {
	const entries = workerEntries();
	supervisor.attach({
		sessionId,
		manager: fakeManager(entries, sessionId),
		projectId: "p1",
		projectName: "项目一",
		engineId,
		taskId,
	});
	return entries;
}

/** Observe `count` calls with one fingerprint, which is what the duplicate trigger reads. */
function observeBatch(sessionId: string, fingerprint: string, from: number, count: number): void {
	for (let index = 0; index < count; index += 1) {
		supervisor.observe(sessionId, { record: call(from + index), fingerprint });
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sentinel-supervisor-engine-"));
	agentDir = join(root, "agent");
	addLibraryEntry(agentDir, { name: "主模型", baseUrl: "http://main/v1", apiKey: "", modelId: "main-model" });
	const supervisorEntry = addLibraryEntry(agentDir, {
		name: "监督模型",
		baseUrl: "http://supervisor/v1",
		apiKey: "",
		modelId: "supervisor-model",
	});
	setLibraryRole(agentDir, "supervisor", supervisorEntry.id);
	store = new SupervisorStore(join(root, "supervisor.db"));
	modelCalls = 0;
	supervisor = new Supervisor({
		agentDir,
		store,
		hooks: {
			onState: () => {},
			onEpisode: () => {},
			onLog: () => {},
			onAdvice: () => {},
			onSendAdvice: () => {},
		},
	});
	supervisor.call = async () => {
		modelCalls += 1;
		return {
			raw: JSON.stringify({
				phase: "vuln_mapping",
				intent: "枚举接口",
				actions: [],
				outcomes: [],
				tested: [],
				deadEnds: [],
				newEvidence: [],
				openQuestions: [],
				nextCandidates: [],
				duplicateSignals: [],
				progress: "advancing",
				confidence: 0.8,
				advice: { needed: false, reason: "", doNotRepeat: [], nextActions: [] },
			}),
			usage: { input: 10, output: 10, total: 20 },
			model: "supervisor-model",
		};
	};
});

afterEach(() => {
	supervisor.close();
	rmSync(root, { recursive: true, force: true });
});

test("armTask starts a worker session that already carries its objective", () => {
	attachWorker("e1", "eng-1", "task-1");

	const view = supervisor.armTask("e1", "observe", "auto", []);

	expect(view.status).toBe("running");
	expect(view.startedAt).not.toBeNull();
	expect(view.endedAt).toBeNull();
	expect(supervisor.statusOf("e1")).toBe("running");
	// The composer path still refuses a conversation that already started.
	expect(() => supervisor.arm("e1", "observe", "auto")).toThrow(/开始对话前/);
});

test("re-arming a running task session only changes the mode and the strategies", async () => {
	attachWorker("e1", "eng-1", "task-1");
	supervisor.armTask("e1", "observe", "confirm", []);
	observeBatch("e1", "same", 0, 3);
	await sleep(20);

	const before = supervisor.view("e1");
	expect(before?.episodeCount).toBe(1);
	expect(before?.callCount).toBe(3);
	expect(before?.state.phase).toBe("vuln_mapping");

	const after = supervisor.armTask("e1", "intervene", "auto", aggressive);

	expect(after.mode).toBe("intervene");
	expect(after.delivery).toBe("auto");
	expect(after.strategy).toBe("offensive");
	expect(after.strategyName).toBe("红队推进");
	// The collected state survives: only the mode and the strategies changed.
	expect(after.episodeCount).toBe(1);
	expect(after.callCount).toBe(3);
	expect(after.state.phase).toBe("vuln_mapping");
});

test("a stopped task session is armed again, while the composer path refuses it", () => {
	attachWorker("e1", "eng-1", "task-1");
	supervisor.armTask("e1", "observe", "auto", []);
	supervisor.stop("e1");
	expect(supervisor.statusOf("e1")).toBe("stopped");

	expect(() => supervisor.arm("e1", "observe", "auto")).toThrow(/已停止/);

	const view = supervisor.armTask("e1", "observe", "auto", []);
	expect(view.status).toBe("running");
	expect(view.endedAt).toBeNull();
});

test("the audit keeps the engine and task provenance, and a reopened session restores it", () => {
	const entries = attachWorker("e1", "eng-1", "task-1");
	supervisor.armTask("e1", "observe", "auto", []);

	const view = supervisor.view("e1");
	expect(view?.engineId).toBe("eng-1");
	expect(view?.taskId).toBe("task-1");
	const detail = store.getDetail("e1");
	expect(detail?.session.engineId).toBe("eng-1");
	expect(detail?.session.taskId).toBe("task-1");

	// The worker session is reopened as a plain conversation; the provenance
	// comes back from the persisted state.
	supervisor.detach("e1");
	supervisor.attach({
		sessionId: "e1",
		manager: fakeManager(entries, "e1"),
		projectId: "p1",
		projectName: "项目一",
	});

	const reopened = supervisor.view("e1");
	expect(reopened?.engineId).toBe("eng-1");
	expect(reopened?.taskId).toBe("task-1");
});

test("the engine's hourly budget bounds the task analyses, but a manual one always runs", async () => {
	writeSupervisorConfig(agentDir, { ...SUPERVISOR_DEFAULTS, engineTaskEpisodesPerHour: 1 });
	attachWorker("e1", "eng-1", "task-1");
	supervisor.armTask("e1", "observe", "auto", []);

	// The first batch spends the engine's only analysis of this hour.
	observeBatch("e1", "same", 0, 3);
	await sleep(20);
	expect(modelCalls).toBe(1);

	// The next batch would need another analysis, so the observer degrades to
	// collecting only.
	observeBatch("e1", "other", 10, 3);
	await sleep(20);
	expect(modelCalls).toBe(1);
	expect(store.listLogs("e1").some((log) => log.kind === "budget")).toBe(true);

	// An operator asking for an analysis now still gets one.
	supervisor.runNow("e1");
	await sleep(20);
	expect(modelCalls).toBe(2);
});

test("sessionsOfEngine lists only the sessions of that run", () => {
	attachWorker("e1", "eng-1", "task-1");
	attachWorker("e2", "eng-2", "task-2");
	attachWorker("e3", null, null);

	expect(supervisor.sessionsOfEngine("eng-1")).toEqual(["e1"]);
	expect(supervisor.sessionsOfEngine("eng-2")).toEqual(["e2"]);
	expect(supervisor.sessionsOfEngine("eng-missing")).toEqual([]);
});
