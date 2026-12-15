/**
 * An engine database as the release before Swarm left it: no architecture column,
 * no Swarm tables, and work recorded as one-shot tasks.
 */

import type { SentinelEngineLimits } from "../src/protocol.ts";
import { openSqliteDatabase } from "../src/sqlite.ts";

export interface LegacyEngineRow {
	id: string;
	name: string;
	status: string;
	pauseNote?: string | null;
	/** Null for a run that was still waiting to start. */
	startedAt?: number | null;
	endedAt?: number | null;
	report?: string | null;
}

export interface LegacyTaskRow {
	id: string;
	engineId: string;
	title: string;
	objective: string;
	target: string | null;
	status: string;
	vulns?: number;
}

export function writeLegacyEngineDatabase(
	path: string,
	limits: SentinelEngineLimits,
	engines: LegacyEngineRow[],
	tasks: LegacyTaskRow[] = [],
): void {
	const old = openSqliteDatabase(path);
	try {
		old.exec(`CREATE TABLE engines (
			id TEXT PRIMARY KEY, project_id TEXT NOT NULL, project_name TEXT NOT NULL, name TEXT NOT NULL,
			status TEXT NOT NULL, pause_note TEXT, targets TEXT NOT NULL, doctrines TEXT NOT NULL,
			limits TEXT NOT NULL, created_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER, report TEXT,
			supervision TEXT, sync_work_links INTEGER NOT NULL DEFAULT 0
		);
		CREATE TABLE engine_tasks (
			id TEXT PRIMARY KEY, engine_id TEXT NOT NULL, title TEXT NOT NULL, objective TEXT NOT NULL, target TEXT,
			workspace TEXT NOT NULL, status TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 1,
			criteria TEXT NOT NULL DEFAULT '[]', round_limit INTEGER NOT NULL, session_id TEXT,
			started_at INTEGER, ended_at INTEGER, summary TEXT, error TEXT, usage TEXT,
			vulns INTEGER NOT NULL DEFAULT 0, seq INTEGER NOT NULL DEFAULT 0
		);
		CREATE TABLE engine_events (
			owner_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL, payload TEXT NOT NULL,
			PRIMARY KEY (owner_id, seq)
		);`);
		const engine = old.prepare(`INSERT INTO engines VALUES (?, ?, ?, ?, ?, ?, '[]', '[]', ?, 1, ?, ?, ?, NULL, 0)`);
		for (const row of engines) {
			engine.run(
				row.id,
				"p1",
				"测试项目",
				row.name,
				row.status,
				row.pauseNote ?? null,
				JSON.stringify(limits),
				row.startedAt === null ? null : (row.startedAt ?? 2),
				row.endedAt ?? null,
				row.report ?? null,
			);
		}
		const task = old.prepare(
			`INSERT INTO engine_tasks (id, engine_id, title, objective, target, workspace, status, round_limit, seq, vulns)
			 VALUES (?, ?, ?, ?, ?, ?, ?, 3, 0, ?)`,
		);
		for (const row of tasks) {
			task.run(
				row.id,
				row.engineId,
				row.title,
				row.objective,
				row.target,
				`/work/tasks/${row.id}`,
				row.status,
				row.vulns ?? 0,
			);
		}
	} finally {
		old.close();
	}
}
