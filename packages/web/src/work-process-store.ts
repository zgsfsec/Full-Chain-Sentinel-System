import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { openSqliteDatabase, type SqliteDatabase } from "./sqlite.ts";
import type { WorkAttempt, WorkProcess, WorkProcessRef, WorkRevision } from "./work-process-types.ts";

export function workProcessKey(ref: WorkProcessRef): string {
	return JSON.stringify([ref.projectId, ref.kind, ref.id]);
}

/**
 * Attempt rows kept per link. The log answers "what went wrong lately", not
 * "forever": a link that retries every minute would otherwise grow the file
 * without bound, and the rows that matter are the recent ones.
 */
const ATTEMPT_HISTORY = 500;

/** Each analysis commits its graph, source cursor, and revision atomically. */
export class WorkProcessStore {
	private readonly db: SqliteDatabase;

	constructor(path: string) {
		mkdirSync(dirname(path), { recursive: true });
		this.db = openSqliteDatabase(path);
		this.db.exec(`PRAGMA journal_mode=WAL;
			CREATE TABLE IF NOT EXISTS work_processes (
				key TEXT PRIMARY KEY, project_id TEXT NOT NULL, payload TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS work_process_project ON work_processes(project_id);
			CREATE TABLE IF NOT EXISTS work_process_revisions (
				key TEXT NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL,
				PRIMARY KEY (key, revision)
			);
			CREATE TABLE IF NOT EXISTS work_process_watchers (
				key TEXT PRIMARY KEY, project_id TEXT NOT NULL, kind TEXT NOT NULL, source_id TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS work_process_attempts (
				id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL, at INTEGER NOT NULL,
				outcome TEXT NOT NULL, error TEXT, model TEXT, batch_size INTEGER NOT NULL,
				compact INTEGER NOT NULL, duration_ms INTEGER NOT NULL, pending INTEGER NOT NULL,
				revision INTEGER NOT NULL, usage TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS work_process_attempt_key ON work_process_attempts(key, id DESC);`);
	}

	get(ref: WorkProcessRef): WorkProcess | null {
		const row = this.db.prepare("SELECT payload FROM work_processes WHERE key = ?").get(workProcessKey(ref)) as
			| { payload: string }
			| undefined;
		return row ? (JSON.parse(row.payload) as WorkProcess) : null;
	}

	list(projectId?: string): WorkProcess[] {
		const rows = (
			projectId
				? this.db.prepare("SELECT payload FROM work_processes WHERE project_id = ?").all(projectId)
				: this.db.prepare("SELECT payload FROM work_processes").all()
		) as { payload: string }[];
		return rows.map((row) => JSON.parse(row.payload) as WorkProcess);
	}

	watchers(): WorkProcessRef[] {
		const rows = this.db.prepare("SELECT project_id, kind, source_id FROM work_process_watchers").all() as {
			project_id: string;
			kind: WorkProcessRef["kind"];
			source_id: string;
		}[];
		return rows.map((row) => ({ projectId: row.project_id, kind: row.kind, id: row.source_id }));
	}

	save(process: WorkProcess, revision?: WorkRevision): void {
		const key = workProcessKey(process);
		this.db.exec("BEGIN IMMEDIATE");
		try {
			this.db
				.prepare("INSERT OR REPLACE INTO work_processes VALUES (?, ?, ?)")
				.run(key, process.projectId, JSON.stringify(process));
			if ((process.enabled && !process.error) || process.retry) {
				this.db
					.prepare("INSERT OR REPLACE INTO work_process_watchers VALUES (?, ?, ?, ?)")
					.run(key, process.projectId, process.kind, process.id);
			} else {
				this.db.prepare("DELETE FROM work_process_watchers WHERE key = ?").run(key);
			}
			if (revision) {
				this.db
					.prepare("INSERT OR REPLACE INTO work_process_revisions VALUES (?, ?, ?)")
					.run(key, revision.revision, JSON.stringify(revision));
			}
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	revisions(ref: WorkProcessRef, nodeId: string): WorkRevision[] {
		const rows = this.db
			.prepare("SELECT payload FROM work_process_revisions WHERE key = ? ORDER BY revision DESC")
			.all(workProcessKey(ref)) as { payload: string }[];
		return rows
			.map((row) => JSON.parse(row.payload) as WorkRevision)
			.filter((revision) => revision.nodes.some((node) => node.id === nodeId));
	}

	/** Newest first, so a reader sees the latest attempt without paging. */
	attempts(ref: WorkProcessRef, limit = 100): WorkAttempt[] {
		const rows = this.db
			.prepare(
				`SELECT at, outcome, error, model, batch_size, compact, duration_ms, pending, revision, usage
				FROM work_process_attempts WHERE key = ? ORDER BY id DESC LIMIT ?`,
			)
			.all(workProcessKey(ref), limit) as {
			at: number;
			outcome: WorkAttempt["outcome"];
			error: string | null;
			model: string | null;
			batch_size: number;
			compact: number;
			duration_ms: number;
			pending: number;
			revision: number;
			usage: string;
		}[];
		return rows.map((row) => ({
			at: row.at,
			outcome: row.outcome,
			error: row.error,
			model: row.model,
			batchSize: row.batch_size,
			compact: row.compact === 1,
			durationMs: row.duration_ms,
			pending: row.pending,
			revision: row.revision,
			usage: JSON.parse(row.usage) as WorkAttempt["usage"],
		}));
	}

	/**
	 * Appends one attempt and drops the oldest beyond the kept history. Kept out
	 * of `save` on purpose: a log row describes a call that already happened, so
	 * it must survive even when the analysis it belongs to changes nothing.
	 */
	recordAttempt(ref: WorkProcessRef, attempt: WorkAttempt): void {
		const key = workProcessKey(ref);
		this.db
			.prepare(
				`INSERT INTO work_process_attempts
				(key, at, outcome, error, model, batch_size, compact, duration_ms, pending, revision, usage)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				key,
				attempt.at,
				attempt.outcome,
				attempt.error,
				attempt.model,
				attempt.batchSize,
				attempt.compact ? 1 : 0,
				attempt.durationMs,
				attempt.pending,
				attempt.revision,
				JSON.stringify(attempt.usage),
			);
		this.db
			.prepare(
				`DELETE FROM work_process_attempts WHERE key = ? AND id NOT IN
				(SELECT id FROM work_process_attempts WHERE key = ? ORDER BY id DESC LIMIT ?)`,
			)
			.run(key, key, ATTEMPT_HISTORY);
	}

	delete(ref: WorkProcessRef): void {
		const key = workProcessKey(ref);
		this.db.exec("BEGIN IMMEDIATE");
		try {
			this.db.prepare("DELETE FROM work_process_revisions WHERE key = ?").run(key);
			this.db.prepare("DELETE FROM work_process_attempts WHERE key = ?").run(key);
			this.db.prepare("DELETE FROM work_processes WHERE key = ?").run(key);
			this.db.prepare("DELETE FROM work_process_watchers WHERE key = ?").run(key);
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	close(): void {
		this.db.close();
	}
}
