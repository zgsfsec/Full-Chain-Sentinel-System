/** The global supervision audit: sessions, episodes, logs, advice, and cascade. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type {
	SentinelSupervisorAdvice,
	SentinelSupervisorAuditItem,
	SentinelSupervisorEpisode,
} from "../src/protocol.ts";
import { openSqliteDatabase } from "../src/sqlite.ts";
import { SupervisorStore } from "../src/supervisor-store.ts";

let root = "";
let store: SupervisorStore;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sentinel-supervisor-store-"));
	store = new SupervisorStore(join(root, "supervisor.db"));
});

afterEach(() => {
	store.close();
	rmSync(root, { recursive: true, force: true });
});

function session(overrides: Partial<SentinelSupervisorAuditItem> = {}): SentinelSupervisorAuditItem {
	return {
		sessionId: "s1",
		sessionPath: "/tmp/s1.jsonl",
		sessionName: "测试会话",
		projectId: "p1",
		projectName: "项目一",
		engineId: null,
		taskId: null,
		mode: "observe",
		delivery: "confirm",
		strategy: "steady",
		strategyCustomId: null,
		strategyName: "稳健交付",
		strategyInstructions: "",
		strategyNote: "",
		status: "running",
		armedAt: 1000,
		startedAt: 1100,
		endedAt: null,
		updatedAt: 2000,
		episodeCount: 1,
		callCount: 20,
		phase: "vuln_mapping",
		intent: "测 SQLi",
		progress: "stalled",
		adviceCount: 0,
		usage: { input: 10, output: 5, total: 15 },
		lastError: null,
		...overrides,
	};
}

function episode(overrides: Partial<SentinelSupervisorEpisode> = {}): SentinelSupervisorEpisode {
	return {
		id: "ep1",
		sessionId: "s1",
		seq: 1,
		at: 1500,
		trigger: "batch",
		phase: "vuln_mapping",
		intent: "测 SQLi",
		actions: [],
		outcomes: [],
		tested: [],
		deadEnds: [],
		newEvidence: [],
		openQuestions: [],
		nextCandidates: [],
		duplicateSignals: [],
		progress: "stalled",
		confidence: 0.7,
		advice: null,
		model: "stub",
		usage: { input: 10, output: 5, total: 15 },
		error: null,
		durationMs: 100,
		...overrides,
	};
}

function advice(overrides: Partial<SentinelSupervisorAdvice> = {}): SentinelSupervisorAdvice {
	return {
		id: "adv1",
		sessionId: "s1",
		episodeId: "ep1",
		at: 1600,
		delivery: "confirm",
		status: "pending",
		text: "建议",
		sentAt: null,
		...overrides,
	};
}

describe("SupervisorStore", () => {
	test("lists and paginates sessions with project/search filters", () => {
		store.upsertSession(session());
		store.upsertSession(
			session({
				sessionId: "s2",
				sessionName: "另一个",
				projectId: "p2",
				updatedAt: 3000,
				mode: "intervene",
				progress: "looping",
				strategy: "offensive",
				strategyCustomId: "custom-1",
				strategyName: "红队专用",
				strategyInstructions: "优先横向",
				strategyNote: "优先横向",
			}),
		);
		store.insertAdvice(advice());
		const all = store.listSessions({ page: 1, pageSize: 10 });
		expect(all.total).toBe(2);
		expect(all.stats).toEqual({
			total: 2,
			advancing: 0,
			stalled: 1,
			looping: 1,
			stopped: 0,
			pendingAdvice: 1,
		});
		expect(store.listSessions({ projectId: "p2" }).items.map((item) => item.sessionId)).toEqual(["s2"]);
		expect(store.listSessions({ search: "另一个" }).items.map((item) => item.sessionId)).toEqual(["s2"]);
		expect(store.listSessions({ mode: "intervene" }).items.map((item) => item.sessionId)).toEqual(["s2"]);
		expect(store.listSessions({ progress: "stalled" }).items.map((item) => item.sessionId)).toEqual(["s1"]);
		expect(store.listSessions({ strategy: "offensive" }).items.map((item) => item.sessionId)).toEqual(["s2"]);
		expect(store.listSessions({ customStrategyId: "custom-1" }).items.map((item) => item.sessionId)).toEqual(["s2"]);
		expect(store.getDetail("s2")?.session.strategyName).toBe("红队专用");
		expect(store.getDetail("s2")?.session.strategyInstructions).toBe("优先横向");
	});

	test("stores episodes, logs and advice and returns a detail", () => {
		store.upsertSession(session());
		store.insertEpisode({ episode: episode(), calls: [] });
		store.appendLog("s1", { at: 1700, kind: "episode", text: "完成" });
		store.insertAdvice(advice());
		const detail = store.getDetail("s1");
		expect(detail?.episodes).toHaveLength(1);
		expect(detail?.logs[0]?.text).toBe("完成");
		expect(detail?.advice[0]?.status).toBe("pending");
		store.setAdviceStatus("adv1", "sent", 1800);
		expect(store.getAdvice("adv1")?.status).toBe("sent");
	});

	test("filters the audit by the engineering provenance", () => {
		store.upsertSession(session({ sessionId: "s1", engineId: "eng-1", taskId: "task-1" }));
		store.upsertSession(session({ sessionId: "s2", engineId: "eng-1", taskId: "task-2", updatedAt: 3000 }));
		store.upsertSession(session({ sessionId: "s3", engineId: "eng-2", taskId: "task-1", updatedAt: 4000 }));

		expect(store.listSessions({ engineId: "eng-1" }).items.map((item) => item.sessionId)).toEqual(["s2", "s1"]);
		expect(store.listSessions({ taskId: "task-1" }).items.map((item) => item.sessionId)).toEqual(["s3", "s1"]);
		expect(store.listSessions({ engineId: "eng-1", taskId: "task-1" }).items.map((item) => item.sessionId)).toEqual([
			"s1",
		]);
		expect(store.listSessions({ engineId: "eng-2" }).items.map((item) => item.sessionId)).toEqual(["s3"]);
		expect(store.getDetail("s1")?.session.engineId).toBe("eng-1");
		expect(store.getDetail("s1")?.session.taskId).toBe("task-1");
	});

	test("migrates a supervisor.db created before strategy columns existed", () => {
		const legacyPath = join(root, "legacy.db");
		const legacy = openSqliteDatabase(legacyPath);
		legacy.exec(`CREATE TABLE supervisor_sessions (
			session_id TEXT PRIMARY KEY,
			session_path TEXT,
			session_name TEXT NOT NULL,
			project_id TEXT,
			project_name TEXT,
			mode TEXT NOT NULL,
			delivery TEXT NOT NULL,
			status TEXT NOT NULL,
			armed_at INTEGER NOT NULL,
			started_at INTEGER,
			ended_at INTEGER,
			phase TEXT NOT NULL DEFAULT 'unknown',
			intent TEXT NOT NULL DEFAULT '',
			progress TEXT NOT NULL DEFAULT 'unknown',
			episode_count INTEGER NOT NULL DEFAULT 0,
			call_count INTEGER NOT NULL DEFAULT 0,
			advice_count INTEGER NOT NULL DEFAULT 0,
			tokens_input INTEGER NOT NULL DEFAULT 0,
			tokens_output INTEGER NOT NULL DEFAULT 0,
			tokens_total INTEGER NOT NULL DEFAULT 0,
			last_error TEXT,
			updated_at INTEGER NOT NULL
		)`);
		legacy.close();
		const migrated = new SupervisorStore(legacyPath);
		migrated.upsertSession(session({ sessionId: "legacy" }));
		expect(migrated.getDetail("legacy")?.session.strategy).toBe("steady");
		migrated.close();
	});

	test("migrates a supervisor.db created before the engineering provenance existed", () => {
		const legacyPath = join(root, "legacy-provenance.db");
		const legacy = openSqliteDatabase(legacyPath);
		// The schema as it looked after the strategy columns but before the
		// engine and task provenance.
		legacy.exec(`CREATE TABLE supervisor_sessions (
			session_id TEXT PRIMARY KEY,
			session_path TEXT,
			session_name TEXT NOT NULL,
			project_id TEXT,
			project_name TEXT,
			mode TEXT NOT NULL,
			delivery TEXT NOT NULL,
			strategy TEXT NOT NULL DEFAULT 'steady',
			strategy_custom_id TEXT,
			strategy_name TEXT NOT NULL DEFAULT '',
			strategy_instructions TEXT NOT NULL DEFAULT '',
			strategies TEXT NOT NULL DEFAULT '[]',
			strategy_note TEXT NOT NULL DEFAULT '',
			status TEXT NOT NULL,
			armed_at INTEGER NOT NULL,
			started_at INTEGER,
			ended_at INTEGER,
			phase TEXT NOT NULL DEFAULT 'unknown',
			intent TEXT NOT NULL DEFAULT '',
			progress TEXT NOT NULL DEFAULT 'unknown',
			episode_count INTEGER NOT NULL DEFAULT 0,
			call_count INTEGER NOT NULL DEFAULT 0,
			advice_count INTEGER NOT NULL DEFAULT 0,
			tokens_input INTEGER NOT NULL DEFAULT 0,
			tokens_output INTEGER NOT NULL DEFAULT 0,
			tokens_total INTEGER NOT NULL DEFAULT 0,
			last_error TEXT,
			updated_at INTEGER NOT NULL
		)`);
		legacy.close();

		const migrated = new SupervisorStore(legacyPath);
		migrated.upsertSession(session({ sessionId: "legacy", engineId: "eng-1", taskId: "task-1" }));
		const detail = migrated.getDetail("legacy");
		expect(detail?.session.engineId).toBe("eng-1");
		expect(detail?.session.taskId).toBe("task-1");
		expect(migrated.listSessions({ engineId: "eng-1" }).items.map((item) => item.sessionId)).toEqual(["legacy"]);
		expect(migrated.listSessions({ taskId: "task-1" }).items.map((item) => item.sessionId)).toEqual(["legacy"]);
		migrated.close();
	});

	test("deleting a project deletes its supervision sessions", () => {
		store.upsertSession(session());
		store.upsertSession(session({ sessionId: "s2", projectId: "p2" }));
		store.deleteProject("p1");
		expect(store.getDetail("s1")).toBeNull();
		expect(store.getDetail("s2")).not.toBeNull();
	});
});
