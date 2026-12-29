/**
 * Persistent record of engineering runs in SQLite (`engines.db`):
 * - New Swarm runs (`architecture = 'swarm'`): members, ordered blackboard posts,
 *   transactional notification deliveries, assignments, versioned artifacts,
 *   independent reviews, exclusive resource locks, and per-member execution events.
 * - Historical commander runs (`architecture = 'legacy'`): retained read-only so
 *   past reports, task summaries, vulnerability/report references, and deletion
 *   keep working without executing legacy commander loops.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { type CodeReproductionResult, parseCodeReproductionResult } from "./code-reproduction.ts";
import type { EngineSubmission } from "./engine-submission.ts";
import type {
	SentinelEngine,
	SentinelEngineArchitecture,
	SentinelEngineCapabilities,
	SentinelEngineEvent,
	SentinelEngineGateMode,
	SentinelEngineGroup,
	SentinelEngineGroupStatus,
	SentinelEngineKind,
	SentinelEngineLimits,
	SentinelEngineSchedule,
	SentinelEngineStatus,
	SentinelEngineTarget,
	SentinelEngineTask,
	SentinelEngineTaskContinue,
	SentinelEngineTaskStatus,
	SentinelGoalUsage,
	SentinelSwarmArtifact,
	SentinelSwarmArtifactKind,
	SentinelSwarmArtifactStatus,
	SentinelSwarmAssignment,
	SentinelSwarmAssignmentStatus,
	SentinelSwarmAuthorRole,
	SentinelSwarmDelivery,
	SentinelSwarmDeliveryStatus,
	SentinelSwarmEvidenceRef,
	SentinelSwarmHive,
	SentinelSwarmHiveStatus,
	SentinelSwarmLocalBoard,
	SentinelSwarmLocalBoardItem,
	SentinelSwarmLocalBoardItemKind,
	SentinelSwarmMember,
	SentinelSwarmMemberRole,
	SentinelSwarmMemberStateReason,
	SentinelSwarmMemberStatus,
	SentinelSwarmMention,
	SentinelSwarmObject,
	SentinelSwarmObjectSource,
	SentinelSwarmPost,
	SentinelSwarmPostKind,
	SentinelSwarmResourceLock,
	SentinelSwarmReview,
	SentinelSwarmReviewVerdict,
	SentinelTeamGoal,
} from "./protocol.ts";
import type { AnyReportTemplateSnapshot } from "./report-types.ts";
import { openSqliteDatabase, type SqliteDatabase } from "./sqlite.ts";
import {
	normalizeEvidenceRefs,
	normalizeSwarmArtifactKind,
	normalizeSwarmHandle,
	normalizeSwarmKind,
	normalizeSwarmObjectKey,
	resolveSwarmMentions,
} from "./swarm-board.ts";
import { normalizeTeamGoal } from "./swarm-goal.ts";
import {
	applyLocalBoardBatch as applyLocalBoardBatchOnBoard,
	buildForkLocalBoardSnapshot,
	clearLocalBoardOnBoard,
	cloneForkSnapshotForAssignment,
	cloneLocalBoardForCarryForward,
	cloneLocalBoardItem,
	concludeLocalBoardIntentOnBoard,
	createEmptyLocalBoard,
	LOCAL_BOARD_FORK_SCOPE,
	LOCAL_BOARD_MAX_GOAL_CHARS,
	LOCAL_BOARD_MAX_ORIGIN_CHARS,
	type LocalBoardBatchInputItem,
	type LocalBoardBatchResult,
	type LocalBoardIntentStatus,
	type LocalBoardItemSource,
	type LocalBoardUpsertOptions,
	normalizeLocalBoardGoal,
	normalizeStoredLocalBoardItems,
	removeLocalBoardItemOnBoard,
	upsertLocalBoardItemOnBoard,
} from "./swarm-local-board.ts";

const MAX_EVENT_BYTES = 64 * 1024;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS engines (
  id TEXT PRIMARY KEY,
  architecture TEXT NOT NULL DEFAULT 'legacy',
  kind TEXT NOT NULL DEFAULT 'engagement',
  brief TEXT,
  goal TEXT,
  project_id TEXT NOT NULL,
  project_name TEXT NOT NULL,
  name TEXT NOT NULL,
  group_id TEXT,
  group_seq INTEGER,
  status TEXT NOT NULL,
  pause_note TEXT,
  targets TEXT NOT NULL,
  doctrines TEXT NOT NULL,
  preset_ids TEXT NOT NULL DEFAULT '[]',
  preset_optional INTEGER NOT NULL DEFAULT 1,
  verifiers_enabled INTEGER NOT NULL DEFAULT 1,
  limits TEXT NOT NULL,
  gate_mode TEXT NOT NULL DEFAULT 'auto',
  capabilities TEXT,
  supervision TEXT,
  sync_work_links INTEGER NOT NULL DEFAULT 0,
  schedule TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER,
  report TEXT,
  reproduction TEXT,
  report_template TEXT
);
CREATE TABLE IF NOT EXISTS engine_groups (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  project_name TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'engagement',
  concurrency INTEGER NOT NULL,
  status TEXT NOT NULL,
  pause_note TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER
);
CREATE TABLE IF NOT EXISTS engine_tasks (
  id TEXT PRIMARY KEY,
  engine_id TEXT NOT NULL,
  title TEXT NOT NULL,
  objective TEXT NOT NULL,
  target TEXT,
  workspace TEXT NOT NULL,
  status TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  criteria TEXT NOT NULL DEFAULT '[]',
  round_limit INTEGER NOT NULL,
  preset_id TEXT,
  preset_name TEXT,
  pending_continue TEXT,
  session_id TEXT,
  started_at INTEGER,
  ended_at INTEGER,
  summary TEXT,
  error TEXT,
  usage TEXT,
  vulns INTEGER NOT NULL DEFAULT 0,
  auto_resume INTEGER NOT NULL DEFAULT 0,
  seq INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS engine_events (
  owner_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (owner_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_engine_tasks_engine ON engine_tasks(engine_id, seq ASC);
CREATE INDEX IF NOT EXISTS idx_engine_events_owner ON engine_events(owner_id, seq ASC);
CREATE TABLE IF NOT EXISTS engine_submissions (
  engine_id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  submission_key TEXT NOT NULL,
  input TEXT NOT NULL,
  UNIQUE(source, submission_key)
);
CREATE TABLE IF NOT EXISTS engine_reports (
  engine_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  markdown TEXT NOT NULL,
  reproduction TEXT,
  PRIMARY KEY(engine_id, version)
);
CREATE TABLE IF NOT EXISTS swarm_hives (
  id TEXT PRIMARY KEY,
  engine_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  name TEXT NOT NULL,
  handle TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  goal TEXT,
  closed_at INTEGER,
  close_note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(engine_id, seq),
  UNIQUE(engine_id, handle)
);
CREATE TABLE IF NOT EXISTS swarm_members (
  id TEXT PRIMARY KEY,
  engine_id TEXT NOT NULL,
  hive_id TEXT,
  role TEXT NOT NULL,
  name TEXT NOT NULL,
  handle TEXT NOT NULL,
  group_name TEXT,
  preset_id TEXT,
  preset_name TEXT,
  workspace TEXT,
  session_id TEXT,
  status TEXT NOT NULL,
  state_reason TEXT NOT NULL DEFAULT 'idle',
  state_detail TEXT,
  last_post_seq INTEGER,
  usage TEXT,
  budget_baseline TEXT,
  budget_started_at INTEGER,
  error_streak INTEGER NOT NULL DEFAULT 0,
  resume_kind TEXT,
  subagent_usage TEXT,
  vulns INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  removed_at INTEGER,
  UNIQUE(engine_id, handle)
);
CREATE INDEX IF NOT EXISTS idx_swarm_members_engine ON swarm_members(engine_id, created_at ASC);
CREATE TABLE IF NOT EXISTS swarm_objects (
  id TEXT PRIMARY KEY,
  engine_id TEXT NOT NULL,
  hive_id TEXT,
  kind TEXT NOT NULL DEFAULT 'general',
  label TEXT NOT NULL,
  ref TEXT,
  note TEXT,
  asset_id TEXT,
  dedupe_key TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(engine_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS idx_swarm_objects_engine ON swarm_objects(engine_id, created_at ASC);
CREATE TABLE IF NOT EXISTS swarm_posts (
  id TEXT PRIMARY KEY,
  engine_id TEXT NOT NULL,
  hive_id TEXT,
  seq INTEGER NOT NULL,
  author_member_id TEXT,
  author_name TEXT NOT NULL,
  author_role TEXT NOT NULL,
  kind TEXT NOT NULL,
  mentions TEXT NOT NULL DEFAULT '[]',
  body TEXT NOT NULL,
  evidence_refs TEXT NOT NULL DEFAULT '[]',
  assignment_id TEXT,
  artifact_id TEXT,
  review_id TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(engine_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_swarm_posts_engine ON swarm_posts(engine_id, seq ASC);
CREATE TABLE IF NOT EXISTS swarm_deliveries (
  id TEXT PRIMARY KEY,
  engine_id TEXT NOT NULL,
  post_id TEXT NOT NULL,
  post_seq INTEGER NOT NULL,
  recipient_member_id TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  delivered_at INTEGER,
  acked_at INTEGER,
  UNIQUE(post_id, recipient_member_id)
);
CREATE INDEX IF NOT EXISTS idx_swarm_deliveries_member ON swarm_deliveries(recipient_member_id, status, post_seq ASC);
CREATE INDEX IF NOT EXISTS idx_swarm_deliveries_engine ON swarm_deliveries(engine_id, post_seq ASC);
CREATE TABLE IF NOT EXISTS swarm_assignments (
  id TEXT PRIMARY KEY,
  engine_id TEXT NOT NULL,
  hive_id TEXT,
  seq INTEGER NOT NULL,
  title TEXT NOT NULL,
  objective TEXT NOT NULL,
  target TEXT,
  object_id TEXT,
  kind TEXT NOT NULL DEFAULT 'general',
  owner_member_id TEXT NOT NULL,
  owner_name TEXT NOT NULL,
  verifier_member_id TEXT,
  verifier_name TEXT,
  scope_rules TEXT NOT NULL DEFAULT '',
  criteria TEXT NOT NULL DEFAULT '[]',
  requires_review INTEGER NOT NULL DEFAULT 1,
  parallel_intents INTEGER NOT NULL DEFAULT 0,
  source_artifact_id TEXT,
  source_review_id TEXT,
  status TEXT NOT NULL,
  latest_artifact_id TEXT,
  latest_review_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(engine_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_swarm_assignments_engine ON swarm_assignments(engine_id, seq ASC);
CREATE TABLE IF NOT EXISTS swarm_artifacts (
  id TEXT PRIMARY KEY,
  engine_id TEXT NOT NULL,
  hive_id TEXT,
  assignment_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'general',
  author_member_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  summary TEXT NOT NULL,
  conclusion TEXT NOT NULL,
  evidence_refs TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(assignment_id, version)
);
CREATE INDEX IF NOT EXISTS idx_swarm_artifacts_engine ON swarm_artifacts(engine_id, created_at ASC);
CREATE TABLE IF NOT EXISTS swarm_reviews (
  id TEXT PRIMARY KEY,
  engine_id TEXT NOT NULL,
  hive_id TEXT,
  assignment_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  artifact_version INTEGER NOT NULL,
  verifier_member_id TEXT NOT NULL,
  verifier_name TEXT NOT NULL,
  verdict TEXT NOT NULL,
  summary TEXT NOT NULL,
  issues TEXT NOT NULL DEFAULT '[]',
  checked_evidence TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_swarm_reviews_engine ON swarm_reviews(engine_id, created_at ASC);
CREATE TABLE IF NOT EXISTS swarm_resource_locks (
  engine_id TEXT NOT NULL,
  hive_id TEXT,
  resource_key TEXT NOT NULL,
  owner_member_id TEXT NOT NULL,
  owner_name TEXT NOT NULL,
  assignment_id TEXT,
  acquired_at INTEGER NOT NULL,
  PRIMARY KEY(engine_id, resource_key)
);
CREATE TABLE IF NOT EXISTS swarm_local_boards (
  engine_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  goal TEXT NOT NULL DEFAULT '',
  origin TEXT NOT NULL DEFAULT '',
  facts TEXT NOT NULL DEFAULT '[]',
  intents TEXT NOT NULL DEFAULT '[]',
  dead_ends TEXT NOT NULL DEFAULT '[]',
  hints TEXT NOT NULL DEFAULT '[]',
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(engine_id, member_id, assignment_id)
);
CREATE INDEX IF NOT EXISTS idx_swarm_local_boards_member ON swarm_local_boards(engine_id, member_id, updated_at ASC);
`;

interface EngineRow {
	id: string;
	architecture?: string | null;
	kind?: string | null;
	brief: string | null;
	goal?: string | null;
	submission_source?: string | null;
	project_id: string;
	project_name: string;
	name: string;
	group_id?: string | null;
	group_seq?: number | null;
	status: string;
	pause_note: string | null;
	targets: string;
	doctrines: string;
	preset_ids: string;
	preset_optional: number;
	verifiers_enabled: number;
	limits: string;
	gate_mode: string;
	capabilities: string | null;
	schedule: string | null;
	created_at: number;
	started_at: number | null;
	ended_at: number | null;
	report: string | null;
	reproduction: string | null;
	report_template: string | null;
}

interface GroupRow {
	id: string;
	project_id: string;
	project_name: string;
	name: string;
	kind: string | null;
	concurrency: number;
	status: string;
	pause_note: string | null;
	created_at: number;
	started_at: number | null;
	ended_at: number | null;
}

interface TaskRow {
	id: string;
	engine_id: string;
	title: string;
	objective: string;
	target: string | null;
	workspace: string;
	status: string;
	attempt: number;
	criteria: string;
	round_limit: number;
	preset_id: string | null;
	preset_name: string | null;
	pending_continue: string | null;
	session_id: string | null;
	started_at: number | null;
	ended_at: number | null;
	summary: string | null;
	error: string | null;
	usage: string | null;
	vulns: number;
	auto_resume: number;
}

export interface HiveRow {
	id: string;
	engine_id: string;
	seq: number;
	name: string;
	handle: string;
	description: string | null;
	status: string;
	goal: string | null;
	closed_at: number | null;
	close_note: string | null;
	created_at: number;
	updated_at: number;
}

interface MemberRow {
	id: string;
	engine_id: string;
	hive_id?: string | null;
	role: string;
	name: string;
	handle: string;
	group_name: string | null;
	preset_id: string | null;
	preset_name: string | null;
	workspace: string | null;
	session_id: string | null;
	status: string;
	state_reason: string;
	state_detail: string | null;
	last_post_seq: number | null;
	usage: string | null;
	budget_baseline: string | null;
	budget_started_at: number | null;
	error_streak: number;
	resume_kind: string | null;
	vulns: number;
	created_at: number;
	updated_at: number;
	removed_at: number | null;
}

interface PostRow {
	id: string;
	engine_id: string;
	hive_id?: string | null;
	seq: number;
	author_member_id: string | null;
	author_name: string;
	author_role: string;
	kind: string;
	mentions: string;
	body: string;
	evidence_refs: string;
	assignment_id: string | null;
	artifact_id: string | null;
	review_id: string | null;
	created_at: number;
}

interface DeliveryRow {
	id: string;
	engine_id: string;
	post_id: string;
	post_seq: number;
	recipient_member_id: string;
	status: string;
	created_at: number;
	delivered_at: number | null;
	acked_at: number | null;
}

interface ObjectRow {
	id: string;
	engine_id: string;
	hive_id?: string | null;
	kind: string;
	label: string;
	ref: string | null;
	note: string | null;
	asset_id: string | null;
	dedupe_key: string;
	source: string;
	created_at: number;
	updated_at: number;
}

interface AssignmentRow {
	id: string;
	engine_id: string;
	hive_id?: string | null;
	seq: number;
	title: string;
	objective: string;
	target: string | null;
	object_id: string | null;
	kind: string;
	owner_member_id: string;
	owner_name: string;
	verifier_member_id: string | null;
	verifier_name: string | null;
	scope_rules: string;
	criteria: string;
	requires_review: number;
	parallel_intents: number;
	source_artifact_id: string | null;
	source_review_id: string | null;
	status: string;
	latest_artifact_id: string | null;
	latest_review_id: string | null;
	created_at: number;
	updated_at: number;
}

interface ArtifactRow {
	id: string;
	engine_id: string;
	hive_id?: string | null;
	assignment_id: string;
	version: number;
	kind: string;
	author_member_id: string;
	author_name: string;
	summary: string;
	conclusion: string;
	evidence_refs: string;
	status: string;
	created_at: number;
}

interface ReviewRow {
	id: string;
	engine_id: string;
	hive_id?: string | null;
	assignment_id: string;
	artifact_id: string;
	artifact_version: number;
	verifier_member_id: string;
	verifier_name: string;
	verdict: string;
	summary: string;
	issues: string;
	checked_evidence: string;
	created_at: number;
}

interface LockRow {
	engine_id: string;
	hive_id?: string | null;
	resource_key: string;
	owner_member_id: string;
	owner_name: string;
	assignment_id: string | null;
	acquired_at: number;
}

interface LocalBoardRow {
	engine_id: string;
	member_id: string;
	assignment_id: string;
	goal: string;
	origin: string;
	facts: string;
	intents: string;
	dead_ends: string;
	hints: string;
	revision: number;
	created_at: number;
	updated_at: number;
}

export function engineDbPath(agentDir: string): string {
	return `${agentDir}/engines.db`;
}

/** Internal runtime-only member bookkeeping that stays out of the wire payload. */
export interface SwarmMemberRuntimeState {
	budgetBaseline: SentinelGoalUsage | null;
	budgetStartedAt: number | null;
	errorStreak: number;
	resumeKind: "manual" | "scheduled" | "restart" | null;
	/** Cumulative local sub-agent usage across wakes so token accounting never drops earlier children. */
	subagentUsage: SentinelGoalUsage;
}

export class EngineStore {
	private readonly db: SqliteDatabase;

	constructor(path: string) {
		mkdirSync(dirname(path), { recursive: true });
		this.db = openSqliteDatabase(path);
		this.db.exec("PRAGMA journal_mode = WAL");
		this.db.exec(SCHEMA);
		this.ensureLegacyColumns();
		this.backfillSwarmObjects();
		this.db.exec(`INSERT INTO engine_reports (engine_id, version, created_at, markdown, reproduction)
			SELECT id, 1, COALESCE(ended_at, created_at), report, reproduction FROM engines
			WHERE report IS NOT NULL AND NOT EXISTS (SELECT 1 FROM engine_reports WHERE engine_id = engines.id)`);
	}

	private ensureLegacyColumns(): void {
		const engineColumns = (this.db.prepare("PRAGMA table_info(engines)").all() as Array<{ name: string }>).map(
			(column) => column.name,
		);
		const addEngineColumn = (name: string, ddl: string): void => {
			if (!engineColumns.includes(name)) {
				this.db.exec(`ALTER TABLE engines ADD COLUMN ${ddl}`);
			}
		};
		// Rows written before Swarm existed default to 'legacy' so they stay read-only history.
		addEngineColumn("architecture", "architecture TEXT NOT NULL DEFAULT 'legacy'");
		// Rows written before teams existed are engagements.
		addEngineColumn("kind", "kind TEXT NOT NULL DEFAULT 'engagement'");
		addEngineColumn("brief", "brief TEXT");
		addEngineColumn("goal", "goal TEXT");
		addEngineColumn("gate_mode", "gate_mode TEXT NOT NULL DEFAULT 'auto'");
		addEngineColumn("preset_ids", "preset_ids TEXT NOT NULL DEFAULT '[]'");
		addEngineColumn("preset_optional", "preset_optional INTEGER NOT NULL DEFAULT 1");
		addEngineColumn("verifiers_enabled", "verifiers_enabled INTEGER NOT NULL DEFAULT 1");
		addEngineColumn("schedule", "schedule TEXT");
		if (!engineColumns.includes("started_at")) {
			this.db.exec("ALTER TABLE engines ADD COLUMN started_at INTEGER");
			this.db.exec("UPDATE engines SET started_at = created_at WHERE started_at IS NULL");
		}
		addEngineColumn("capabilities", "capabilities TEXT");
		addEngineColumn("report_template", "report_template TEXT");
		addEngineColumn("reproduction", "reproduction TEXT");
		addEngineColumn("group_id", "group_id TEXT");
		addEngineColumn("group_seq", "group_seq INTEGER");
		this.db.exec("CREATE INDEX IF NOT EXISTS idx_engines_group ON engines(group_id, group_seq ASC)");

		// A database created by an earlier Swarm schema lacks the budget/recovery columns.
		const memberColumns = (this.db.prepare("PRAGMA table_info(swarm_members)").all() as Array<{ name: string }>).map(
			(column) => column.name,
		);
		for (const [name, ddl] of [
			["budget_baseline", "budget_baseline TEXT"],
			["budget_started_at", "budget_started_at INTEGER"],
			["error_streak", "error_streak INTEGER NOT NULL DEFAULT 0"],
			["resume_kind", "resume_kind TEXT"],
			["subagent_usage", "subagent_usage TEXT"],
		] as const) {
			if (!memberColumns.includes(name)) this.db.exec(`ALTER TABLE swarm_members ADD COLUMN ${ddl}`);
		}

		const taskColumns = (this.db.prepare("PRAGMA table_info(engine_tasks)").all() as Array<{ name: string }>).map(
			(column) => column.name,
		);
		const addTaskColumn = (name: string, ddl: string): void => {
			if (!taskColumns.includes(name)) {
				this.db.exec(`ALTER TABLE engine_tasks ADD COLUMN ${ddl}`);
			}
		};
		addTaskColumn("preset_id", "preset_id TEXT");
		addTaskColumn("preset_name", "preset_name TEXT");
		addTaskColumn("pending_continue", "pending_continue TEXT");
		addTaskColumn("auto_resume", "auto_resume INTEGER NOT NULL DEFAULT 0");

		const assignmentColumns = (
			this.db.prepare("PRAGMA table_info(swarm_assignments)").all() as Array<{ name: string }>
		).map((column) => column.name);
		for (const [name, ddl] of [
			["object_id", "object_id TEXT"],
			["kind", "kind TEXT NOT NULL DEFAULT 'general'"],
			["parallel_intents", "parallel_intents INTEGER NOT NULL DEFAULT 0"],
			["source_artifact_id", "source_artifact_id TEXT"],
			["source_review_id", "source_review_id TEXT"],
		] as const) {
			if (!assignmentColumns.includes(name)) this.db.exec(`ALTER TABLE swarm_assignments ADD COLUMN ${ddl}`);
		}
		const artifactColumns = (
			this.db.prepare("PRAGMA table_info(swarm_artifacts)").all() as Array<{ name: string }>
		).map((column) => column.name);
		if (!artifactColumns.includes("kind")) {
			this.db.exec("ALTER TABLE swarm_artifacts ADD COLUMN kind TEXT NOT NULL DEFAULT 'general'");
		}

		// Multi-hive partitioning adds a nullable hive_id to every partition-owned row.
		for (const table of [
			"swarm_members",
			"swarm_objects",
			"swarm_posts",
			"swarm_assignments",
			"swarm_artifacts",
			"swarm_reviews",
			"swarm_resource_locks",
		] as const) {
			const columns = (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
				(column) => column.name,
			);
			if (!columns.includes("hive_id")) this.db.exec(`ALTER TABLE ${table} ADD COLUMN hive_id TEXT`);
			this.db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_engine_hive ON ${table}(engine_id, hive_id)`);
		}
	}

	/** One-time, idempotent backfill: engine targets and assignment targets become objects. */
	private backfillSwarmObjects(): void {
		this.inTransaction(() => {
			const engines = this.db
				.prepare("SELECT id, targets, capabilities FROM engines WHERE architecture = 'swarm'")
				.all() as Array<{ id: string; targets: string; capabilities: string | null }>;
			for (const engine of engines) {
				// Objects are only ever added, never deleted: an engine that already has
				// any was backfilled or created after this model existed, so leave its
				// targets alone and keep manual renames intact.
				const existing = this.db
					.prepare("SELECT id FROM swarm_objects WHERE engine_id = ? LIMIT 1")
					.get(engine.id) as { id: string } | undefined;
				if (existing) continue;
				// Hive runs do not backfill engine-level target objects: objects belong to a hive.
				if (
					normalizeCapabilities(
						parseJson<Partial<SentinelEngineCapabilities> | null>(engine.capabilities ?? "", null),
					).hives
				) {
					continue;
				}
				let targets: SentinelEngineTarget[] = [];
				try {
					const parsed = JSON.parse(engine.targets) as unknown;
					if (Array.isArray(parsed)) targets = parsed as SentinelEngineTarget[];
				} catch {
					targets = [];
				}
				this.ensureTargetObjects(engine.id, targets);
			}
			const assignments = this.db
				.prepare(
					`SELECT id, engine_id, hive_id, target FROM swarm_assignments
					 WHERE object_id IS NULL AND target IS NOT NULL AND trim(target) != ''`,
				)
				.all() as Array<{ id: string; engine_id: string; hive_id: string | null; target: string }>;
			for (const assignment of assignments) {
				const object = this.ensureObjectRow({
					engineId: assignment.engine_id,
					hiveId: assignment.hive_id,
					kind: "general",
					label: assignment.target,
					ref: assignment.target,
					source: "assignment",
				});
				this.db.prepare("UPDATE swarm_assignments SET object_id = ? WHERE id = ?").run(object.id, assignment.id);
			}
		});
	}

	private ensureTargetObjects(engineId: string, targets: readonly SentinelEngineTarget[]): void {
		for (const target of targets) {
			const name = target.target?.trim();
			if (!name) continue;
			this.ensureObjectRow({
				engineId,
				kind: "general",
				label: name,
				ref: name,
				note: target.note?.trim() || null,
				source: "target",
			});
		}
	}

	/** Hive-scoped object dedupe key keeps the engine-wide UNIQUE(engine_id, dedupe_key) from colliding across hives. */
	private objectDedupeKey(hiveId: string | null | undefined, label: string, ref?: string | null): string {
		const base = normalizeSwarmObjectKey(label, ref);
		if (!base) return "";
		return hiveId ? `${hiveId}::${base}` : base;
	}

	/** Insert an object unless one with the same normalized key exists; caller owns the transaction. */
	private ensureObjectRow(input: {
		engineId: string;
		hiveId?: string | null;
		kind?: string;
		label: string;
		ref?: string | null;
		note?: string | null;
		assetId?: string | null;
		source?: SentinelSwarmObjectSource;
	}): SentinelSwarmObject {
		const label = input.label.trim();
		if (!label) throw new Error("对象名称不能为空");
		const ref = input.ref?.trim() || null;
		const hiveId = input.hiveId ?? null;
		const dedupeKey = this.objectDedupeKey(hiveId, label, ref);
		if (!dedupeKey) throw new Error("对象名称或标识不能为空");
		const existing = this.db
			.prepare("SELECT * FROM swarm_objects WHERE engine_id = ? AND dedupe_key = ?")
			.get(input.engineId, dedupeKey) as unknown as ObjectRow | undefined;
		if (existing) return objectFromRow(existing);
		const now = Date.now();
		const id = `obj-${randomUUID()}`;
		const kind = normalizeSwarmKind(input.kind, "general");
		const source = input.source ?? "manual";
		this.db
			.prepare(
				`INSERT INTO swarm_objects (
					id, engine_id, hive_id, kind, label, ref, note, asset_id, dedupe_key, source, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				id,
				input.engineId,
				hiveId,
				kind,
				label,
				ref,
				input.note?.trim() || null,
				input.assetId?.trim() || null,
				dedupeKey,
				source,
				now,
				now,
			);
		return {
			id,
			engineId: input.engineId,
			hiveId,
			kind,
			label,
			ref,
			note: input.note?.trim() || null,
			assetId: input.assetId?.trim() || null,
			source,
			createdAt: now,
			updatedAt: now,
		};
	}

	private transactionDepth = 0;

	private inTransaction<T>(fn: () => T): T {
		return this.runInTransaction(fn);
	}

	/** Run multiple store writes in one atomic SQLite transaction (supports nesting). */
	runInTransaction<T>(fn: () => T): T {
		if (this.transactionDepth > 0) {
			this.transactionDepth += 1;
			try {
				return fn();
			} finally {
				this.transactionDepth -= 1;
			}
		}
		this.db.exec("BEGIN IMMEDIATE");
		this.transactionDepth = 1;
		try {
			const result = fn();
			this.db.exec("COMMIT");
			return result;
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		} finally {
			this.transactionDepth = 0;
		}
	}

	createEngine(input: {
		architecture?: SentinelEngineArchitecture;
		kind?: SentinelEngineKind;
		brief?: string | null;
		reportTemplate?: AnyReportTemplateSnapshot | null;
		projectId: string;
		projectName: string;
		name: string;
		groupId?: string | null;
		groupSeq?: number | null;
		targets: SentinelEngineTarget[];
		doctrines: string[];
		presetIds?: string[];
		presetOptional?: boolean;
		verifiersEnabled?: boolean;
		limits: SentinelEngineLimits;
		gateMode: SentinelEngineGateMode;
		capabilities?: SentinelEngineCapabilities;
		status?: SentinelEngineStatus;
		startedAt?: number | null;
		schedule?: SentinelEngineSchedule | null;
		submission?: EngineSubmission;
	}): SentinelEngine {
		if (input.submission) {
			const existing = this.findSubmittedEngine(input.submission.source, input.submission.key);
			if (existing) {
				if (existing.projectId !== input.projectId) throw new Error("工程提交所属项目不匹配");
				return existing;
			}
		}
		const architecture: SentinelEngineArchitecture = input.architecture ?? "swarm";
		const kind: SentinelEngineKind = input.kind === "team" ? "team" : "engagement";
		const brief = kind === "team" ? input.brief?.trim() || null : null;
		const now = Date.now();
		const id = `engine-${randomUUID()}`;
		const status = input.status ?? "running";
		const startedAt =
			input.startedAt !== undefined ? input.startedAt : status === "scheduled" || status === "queued" ? null : now;
		const capabilities = normalizeCapabilities(input.capabilities, {
			localBoardDefault: localBoardEnvDefault(),
		});
		const presetIds = input.presetIds ?? [];
		const presetOptional = input.presetOptional ?? true;
		const verifiersEnabled = input.verifiersEnabled === true;
		const reportTemplate = input.reportTemplate ?? null;

		this.inTransaction(() => {
			this.db
				.prepare(
					`INSERT INTO engines (
						id, architecture, kind, brief, project_id, project_name, name, group_id, group_seq,
						status, targets, doctrines, preset_ids, preset_optional, verifiers_enabled, limits,
						gate_mode, capabilities, schedule, created_at, started_at, report_template
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					id,
					architecture,
					kind,
					brief,
					input.projectId,
					input.projectName,
					input.name,
					input.groupId ?? null,
					input.groupSeq ?? null,
					status,
					JSON.stringify(input.targets),
					JSON.stringify(input.doctrines),
					JSON.stringify(presetIds),
					presetOptional ? 1 : 0,
					verifiersEnabled ? 1 : 0,
					JSON.stringify(input.limits),
					input.gateMode,
					JSON.stringify(capabilities),
					input.schedule ? JSON.stringify(input.schedule) : null,
					now,
					startedAt,
					reportTemplate ? JSON.stringify(reportTemplate) : null,
				);
			if (input.submission) {
				this.db
					.prepare("INSERT INTO engine_submissions (engine_id, source, submission_key, input) VALUES (?, ?, ?, ?)")
					.run(id, input.submission.source, input.submission.key, JSON.stringify(input.submission));
			}
			if (architecture === "swarm") {
				const coordinatorId = `member-${randomUUID()}`;
				this.db
					.prepare(
						`INSERT INTO swarm_members (
							id, engine_id, role, name, handle, group_name, preset_id, preset_name,
							workspace, session_id, status, state_reason,
							state_detail, last_post_seq, usage, vulns, created_at, updated_at, removed_at
						) VALUES (?, ?, 'coordinator', 'coordinator', 'coordinator', NULL, NULL, NULL, NULL, NULL, 'waiting', 'idle', NULL, NULL, NULL, 0, ?, ?, NULL)`,
					)
					.run(coordinatorId, id, now, now);
			}
			if (architecture === "swarm" && !capabilities.hives) {
				this.ensureTargetObjects(id, input.targets);
			}
		});

		const created = this.getEngine(id);
		if (!created) throw new Error("工程持久化读取失败");
		return created;
	}

	getEngine(id: string): SentinelEngine | undefined {
		const row = this.db
			.prepare(
				"SELECT engines.*, (SELECT source FROM engine_submissions WHERE engine_id = engines.id) AS submission_source FROM engines WHERE id = ?",
			)
			.get(id) as unknown as EngineRow | undefined;
		if (!row) return undefined;
		return this.hydrateEngine(row);
	}

	listEngines(projectId?: string): SentinelEngine[] {
		const rows = (projectId
			? this.db
					.prepare(
						"SELECT engines.*, (SELECT source FROM engine_submissions WHERE engine_id = engines.id) AS submission_source FROM engines WHERE project_id = ? ORDER BY created_at DESC",
					)
					.all(projectId)
			: this.db
					.prepare(
						"SELECT engines.*, (SELECT source FROM engine_submissions WHERE engine_id = engines.id) AS submission_source FROM engines ORDER BY created_at DESC",
					)
					.all()) as unknown as EngineRow[];
		return rows.map((row) => this.hydrateEngine(row));
	}

	createGroup(input: {
		projectId: string;
		projectName: string;
		name: string;
		kind?: SentinelEngineKind;
		concurrency: number;
		status: SentinelEngineGroupStatus;
		pauseNote?: string | null;
		startedAt?: number | null;
		endedAt?: number | null;
	}): SentinelEngineGroup {
		const id = `group-${randomUUID()}`;
		this.db
			.prepare(
				`INSERT INTO engine_groups (
					id, project_id, project_name, name, kind, concurrency, status, pause_note,
					created_at, started_at, ended_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				id,
				input.projectId,
				input.projectName,
				input.name,
				input.kind === "team" ? "team" : "engagement",
				input.concurrency,
				input.status,
				input.pauseNote ?? null,
				Date.now(),
				input.startedAt ?? null,
				input.endedAt ?? null,
			);
		const created = this.getGroup(id);
		if (!created) throw new Error("任务组持久化读取失败");
		return created;
	}

	getGroup(id: string): SentinelEngineGroup | undefined {
		const row = this.db.prepare("SELECT * FROM engine_groups WHERE id = ?").get(id) as unknown as
			| GroupRow
			| undefined;
		return row ? groupFromRow(row) : undefined;
	}

	listGroups(projectId?: string): SentinelEngineGroup[] {
		const rows = (projectId
			? this.db.prepare("SELECT * FROM engine_groups WHERE project_id = ? ORDER BY created_at DESC").all(projectId)
			: this.db.prepare("SELECT * FROM engine_groups ORDER BY created_at DESC").all()) as unknown as GroupRow[];
		return rows.map(groupFromRow);
	}

	listGroupEngines(groupId: string): SentinelEngine[] {
		const rows = this.db
			.prepare(
				`SELECT engines.*, (SELECT source FROM engine_submissions WHERE engine_id = engines.id) AS submission_source
				 FROM engines WHERE group_id = ? ORDER BY COALESCE(group_seq, 0) ASC, created_at ASC`,
			)
			.all(groupId) as unknown as EngineRow[];
		return rows.map((row) => this.hydrateEngine(row));
	}

	setGroupStatus(
		id: string,
		status: SentinelEngineGroupStatus,
		pauseNote: string | null,
		endedAt: number | null,
	): void {
		this.db
			.prepare("UPDATE engine_groups SET status = ?, pause_note = ?, ended_at = ? WHERE id = ?")
			.run(status, pauseNote, endedAt, id);
	}

	setGroupStartedAt(id: string, startedAt: number | null): void {
		this.db.prepare("UPDATE engine_groups SET started_at = ? WHERE id = ?").run(startedAt, id);
	}

	setGroupConcurrency(id: string, concurrency: number): void {
		this.db.prepare("UPDATE engine_groups SET concurrency = ? WHERE id = ?").run(concurrency, id);
	}

	deleteGroup(id: string): void {
		this.db.prepare("DELETE FROM engine_groups WHERE id = ?").run(id);
	}

	private hydrateEngine(row: EngineRow): SentinelEngine {
		const architecture: SentinelEngineArchitecture = row.architecture === "swarm" ? "swarm" : "legacy";
		const tasks =
			architecture === "legacy"
				? (
						this.db
							.prepare("SELECT * FROM engine_tasks WHERE engine_id = ? ORDER BY seq ASC")
							.all(row.id) as unknown as TaskRow[]
					).map(taskFromRow)
				: [];
		const members = architecture === "swarm" ? this.listMembers(row.id) : [];
		const hives = architecture === "swarm" ? this.listHives(row.id) : [];
		const objects = architecture === "swarm" ? this.listObjects(row.id) : [];
		const assignments = architecture === "swarm" ? this.listAssignments(row.id) : [];
		const artifacts = architecture === "swarm" ? this.listArtifacts(row.id) : [];
		const reviews = architecture === "swarm" ? this.listReviews(row.id) : [];
		const postCount = architecture === "swarm" ? this.countPosts(row.id) : 0;
		return {
			...engineFromRow(
				row,
				architecture,
				tasks,
				members,
				objects,
				assignments,
				artifacts,
				reviews,
				postCount,
				hives,
			),
			reportVersions: this.reportVersions(row.id),
		};
	}

	submission(engineId: string): EngineSubmission | undefined {
		const row = this.db.prepare("SELECT input FROM engine_submissions WHERE engine_id = ?").get(engineId) as
			| { input: string }
			| undefined;
		return row ? (JSON.parse(row.input) as EngineSubmission) : undefined;
	}

	findSubmittedEngine(source: string, key: string): SentinelEngine | undefined {
		const row = this.db
			.prepare("SELECT engine_id FROM engine_submissions WHERE source = ? AND submission_key = ?")
			.get(source, key) as { engine_id: string } | undefined;
		return row ? this.getEngine(row.engine_id) : undefined;
	}

	setEngineStatus(id: string, status: SentinelEngineStatus, pauseNote: string | null, endedAt: number | null): void {
		this.db
			.prepare("UPDATE engines SET status = ?, pause_note = ?, ended_at = ? WHERE id = ?")
			.run(status, pauseNote, endedAt, id);
	}

	setEngineStartedAt(id: string, startedAt: number | null): void {
		this.db.prepare("UPDATE engines SET started_at = ? WHERE id = ?").run(startedAt, id);
	}

	setEngineBrief(id: string, brief: string): void {
		this.db.prepare("UPDATE engines SET brief = ? WHERE id = ?").run(brief, id);
	}

	setEngineGoal(id: string, goal: SentinelTeamGoal | null): void {
		this.db.prepare("UPDATE engines SET goal = ? WHERE id = ?").run(goal ? JSON.stringify(goal) : null, id);
	}

	setEngineSchedule(id: string, schedule: SentinelEngineSchedule | null): void {
		this.db
			.prepare("UPDATE engines SET schedule = ? WHERE id = ?")
			.run(schedule ? JSON.stringify(schedule) : null, id);
	}

	setEngineReport(id: string, report: string, reproduction: CodeReproductionResult | null = null): void {
		this.inTransaction(() => {
			const result = reproduction ? JSON.stringify(reproduction) : null;
			this.db
				.prepare(`INSERT INTO engine_reports (engine_id, version, created_at, markdown, reproduction)
					SELECT id, (SELECT COALESCE(MAX(version), 0) + 1 FROM engine_reports WHERE engine_id = ?), ?, ?, ? FROM engines WHERE id = ?`)
				.run(id, Date.now(), report, result, id);
			this.db.prepare("UPDATE engines SET report = ?, reproduction = ? WHERE id = ?").run(report, result, id);
		});
	}

	reportVersions(id: string): SentinelEngine["reportVersions"] {
		return this.db
			.prepare(
				"SELECT version, created_at AS createdAt FROM engine_reports WHERE engine_id = ? ORDER BY version ASC",
			)
			.all(id) as SentinelEngine["reportVersions"];
	}

	reportVersion(id: string, version: number): { markdown: string } | undefined {
		return this.db
			.prepare("SELECT markdown FROM engine_reports WHERE engine_id = ? AND version = ?")
			.get(id, version) as { markdown: string } | undefined;
	}

	setEngineGateMode(id: string, gateMode: SentinelEngineGateMode): void {
		this.db.prepare("UPDATE engines SET gate_mode = ? WHERE id = ?").run(gateMode, id);
	}

	setEnginePresets(id: string, presetIds: string[]): void {
		this.db.prepare("UPDATE engines SET preset_ids = ? WHERE id = ?").run(JSON.stringify(presetIds), id);
	}

	setEnginePresetOptional(id: string, optional: boolean): void {
		this.db.prepare("UPDATE engines SET preset_optional = ? WHERE id = ?").run(optional ? 1 : 0, id);
	}

	setEngineReportTemplate(id: string, template: AnyReportTemplateSnapshot): void {
		this.db.prepare("UPDATE engines SET report_template = ? WHERE id = ?").run(JSON.stringify(template), id);
	}

	addTargets(id: string, targets: SentinelEngineTarget[]): void {
		const engine = this.getEngine(id);
		if (!engine) return;
		const merged = [...engine.targets];
		const added: SentinelEngineTarget[] = [];
		for (const target of targets) {
			if (!merged.some((item) => item.target === target.target)) {
				merged.push(target);
				added.push(target);
			}
		}
		this.inTransaction(() => {
			this.db.prepare("UPDATE engines SET targets = ? WHERE id = ?").run(JSON.stringify(merged), id);
			if (engine.architecture === "swarm" && !engine.capabilities.hives) this.ensureTargetObjects(id, added);
		});
	}

	deleteEngine(id: string): void {
		this.inTransaction(() => {
			this.db.prepare("DELETE FROM engine_reports WHERE engine_id = ?").run(id);
			this.db.prepare("DELETE FROM engine_submissions WHERE engine_id = ?").run(id);
			this.db.prepare("DELETE FROM engine_events WHERE owner_id = ?").run(id);

			const members = this.db.prepare("SELECT id FROM swarm_members WHERE engine_id = ?").all(id) as Array<{
				id: string;
			}>;
			for (const member of members) {
				this.db.prepare("DELETE FROM engine_events WHERE owner_id = ?").run(member.id);
			}
			this.db.prepare("DELETE FROM swarm_resource_locks WHERE engine_id = ?").run(id);
			this.db.prepare("DELETE FROM swarm_local_boards WHERE engine_id = ?").run(id);
			this.db.prepare("DELETE FROM swarm_reviews WHERE engine_id = ?").run(id);
			this.db.prepare("DELETE FROM swarm_artifacts WHERE engine_id = ?").run(id);
			this.db.prepare("DELETE FROM swarm_assignments WHERE engine_id = ?").run(id);
			this.db.prepare("DELETE FROM swarm_objects WHERE engine_id = ?").run(id);
			this.db.prepare("DELETE FROM swarm_deliveries WHERE engine_id = ?").run(id);
			this.db.prepare("DELETE FROM swarm_posts WHERE engine_id = ?").run(id);
			this.db.prepare("DELETE FROM swarm_members WHERE engine_id = ?").run(id);
			this.db.prepare("DELETE FROM swarm_hives WHERE engine_id = ?").run(id);

			const tasks = this.db.prepare("SELECT id FROM engine_tasks WHERE engine_id = ?").all(id) as Array<{
				id: string;
			}>;
			for (const task of tasks) {
				this.db.prepare("DELETE FROM engine_events WHERE owner_id = ?").run(task.id);
				this.db.prepare("DELETE FROM engine_tasks WHERE id = ?").run(task.id);
			}
			this.db.prepare("DELETE FROM engines WHERE id = ?").run(id);
		});
	}

	// --- Swarm hives (multi-hive partitions) ---------------------------------

	createHive(input: { engineId: string; name: string; description?: string | null }): SentinelSwarmHive {
		return this.inTransaction(() => {
			const name = input.name.trim();
			if (!name) throw new Error("蜂巢名称不能为空");
			if (name.length > 48) throw new Error("蜂巢名称不能超过 48 个字符");
			const handle = normalizeSwarmHandle(name);
			if (!handle) throw new Error("蜂巢名称必须包含字母、数字或中文字符");
			const duplicate = this.db
				.prepare("SELECT * FROM swarm_hives WHERE engine_id = ? AND handle = ?")
				.get(input.engineId, handle) as unknown as HiveRow | undefined;
			if (duplicate) throw new Error(`已存在同名蜂巢「${duplicate.name}」`);
			const seqRow = this.db
				.prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM swarm_hives WHERE engine_id = ?")
				.get(input.engineId) as { max_seq: number };
			const seq = Number(seqRow.max_seq) + 1;
			const now = Date.now();
			const id = `hive-${randomUUID()}`;
			const description = input.description?.trim() || null;
			this.db
				.prepare(
					`INSERT INTO swarm_hives (
						id, engine_id, seq, name, handle, description, status, goal, closed_at, close_note, created_at, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, 'open', NULL, NULL, NULL, ?, ?)`,
				)
				.run(id, input.engineId, seq, name, handle, description, now, now);
			const created = this.getHive(id);
			if (!created) throw new Error("蜂巢持久化读取失败");
			return created;
		});
	}

	getHive(id: string): SentinelSwarmHive | undefined {
		const row = this.db.prepare("SELECT * FROM swarm_hives WHERE id = ?").get(id) as unknown as HiveRow | undefined;
		return row ? hiveFromRow(row) : undefined;
	}

	listHives(engineId: string): SentinelSwarmHive[] {
		const rows = this.db
			.prepare("SELECT * FROM swarm_hives WHERE engine_id = ? ORDER BY seq ASC")
			.all(engineId) as unknown as HiveRow[];
		return rows.map(hiveFromRow);
	}

	/** Resolve a hive reference by id, handle, or raw name (all case-insensitive except id). */
	findHive(engineId: string, reference: string): SentinelSwarmHive | undefined {
		const trimmed = reference.trim().replace(/^#+/, "");
		if (!trimmed) return undefined;
		const byId = this.db
			.prepare("SELECT * FROM swarm_hives WHERE engine_id = ? AND id = ?")
			.get(engineId, trimmed) as unknown as HiveRow | undefined;
		if (byId) return hiveFromRow(byId);
		const handle = normalizeSwarmHandle(trimmed);
		if (!handle) return undefined;
		const byHandle = this.db
			.prepare("SELECT * FROM swarm_hives WHERE engine_id = ? AND handle = ?")
			.get(engineId, handle) as unknown as HiveRow | undefined;
		return byHandle ? hiveFromRow(byHandle) : undefined;
	}

	setHiveGoal(id: string, goal: SentinelTeamGoal | null): SentinelSwarmHive | undefined {
		this.db
			.prepare("UPDATE swarm_hives SET goal = ?, updated_at = ? WHERE id = ?")
			.run(goal ? JSON.stringify(goal) : null, Date.now(), id);
		return this.getHive(id);
	}

	closeHive(id: string, note?: string | null): SentinelSwarmHive | undefined {
		const existing = this.getHive(id);
		if (!existing) return undefined;
		if (existing.status === "closed") return existing;
		const now = Date.now();
		this.db
			.prepare(
				"UPDATE swarm_hives SET status = 'closed', closed_at = ?, close_note = ?, updated_at = ? WHERE id = ?",
			)
			.run(now, note?.trim() || null, now, id);
		return this.getHive(id);
	}

	// --- Swarm members -------------------------------------------------------

	createMember(input: {
		engineId: string;
		hiveId?: string | null;
		role: SentinelSwarmMemberRole;
		name: string;
		handle: string;
		groupName?: string | null;
		presetId?: string | null;
		presetName?: string | null;
		workspace?: string | null;
	}): SentinelSwarmMember {
		const hiveId = input.hiveId?.trim() || null;
		if (hiveId) {
			const hive = this.getHive(hiveId);
			if (!hive || hive.engineId !== input.engineId) {
				throw new Error(`蜂巢 ${hiveId} 不存在或不属于当前工程`);
			}
		}
		const now = Date.now();
		const id = `member-${randomUUID()}`;
		const normalizedGroup = input.groupName ? normalizeSwarmHandle(input.groupName) || null : null;
		this.db
			.prepare(
				`INSERT INTO swarm_members (
					id, engine_id, hive_id, role, name, handle, group_name, preset_id, preset_name,
					workspace, session_id, status, state_reason,
					state_detail, last_post_seq, usage, vulns, created_at, updated_at, removed_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'waiting', 'idle', NULL, NULL, NULL, 0, ?, ?, NULL)`,
			)
			.run(
				id,
				input.engineId,
				hiveId,
				input.role,
				input.name,
				input.handle,
				normalizedGroup,
				input.presetId ?? null,
				input.presetName ?? null,
				input.workspace ?? null,
				now,
				now,
			);
		const member = this.getMember(id);
		if (!member) throw new Error("成员持久化读取失败");
		return member;
	}

	getMember(id: string): SentinelSwarmMember | undefined {
		const row = this.db.prepare("SELECT * FROM swarm_members WHERE id = ?").get(id) as unknown as
			| MemberRow
			| undefined;
		return row ? memberFromRow(row) : undefined;
	}

	getMemberByHandle(engineId: string, handle: string): SentinelSwarmMember | undefined {
		const normalized = normalizeSwarmHandle(handle);
		if (!normalized) return undefined;
		const row = this.db
			.prepare("SELECT * FROM swarm_members WHERE engine_id = ? AND handle = ?")
			.get(engineId, normalized) as unknown as MemberRow | undefined;
		return row ? memberFromRow(row) : undefined;
	}

	listMembers(engineId: string): SentinelSwarmMember[] {
		const rows = this.db
			.prepare("SELECT * FROM swarm_members WHERE engine_id = ? ORDER BY created_at ASC")
			.all(engineId) as unknown as MemberRow[];
		return rows.map(memberFromRow);
	}

	/** Members visible inside one hive: that hive's members plus the engine coordinator. */
	listMembersForHive(engineId: string, hiveId: string): SentinelSwarmMember[] {
		const rows = this.db
			.prepare(
				"SELECT * FROM swarm_members WHERE engine_id = ? AND (hive_id = ? OR role = 'coordinator') ORDER BY created_at ASC",
			)
			.all(engineId, hiveId) as unknown as MemberRow[];
		return rows.map(memberFromRow);
	}

	/** A member's model is not stored here: it is resolved from the member's engineering role in settings. */
	updateMember(
		id: string,
		patch: Partial<
			Pick<
				SentinelSwarmMember,
				"groupName" | "sessionId" | "status" | "stateReason" | "stateDetail" | "lastPostSeq" | "usage" | "removedAt"
			>
		>,
	): SentinelSwarmMember | undefined {
		const current = this.getMember(id);
		if (!current) return undefined;
		const next: SentinelSwarmMember = { ...current, ...patch, updatedAt: Date.now() };
		this.db
			.prepare(
				`UPDATE swarm_members SET
					group_name = ?, session_id = ?, status = ?, state_reason = ?, state_detail = ?,
					last_post_seq = ?, usage = ?, updated_at = ?, removed_at = ?
				 WHERE id = ?`,
			)
			.run(
				next.groupName,
				next.sessionId,
				next.status,
				next.stateReason,
				next.stateDetail,
				next.lastPostSeq,
				next.usage ? JSON.stringify(next.usage) : null,
				next.updatedAt,
				next.removedAt,
				id,
			);
		return next;
	}

	incrementMemberVulns(memberId: string): void {
		this.db
			.prepare("UPDATE swarm_members SET vulns = vulns + 1, updated_at = ? WHERE id = ?")
			.run(Date.now(), memberId);
	}

	getMemberRuntimeState(memberId: string): SwarmMemberRuntimeState {
		const row = this.db
			.prepare(
				"SELECT budget_baseline, budget_started_at, error_streak, resume_kind, subagent_usage FROM swarm_members WHERE id = ?",
			)
			.get(memberId) as
			| {
					budget_baseline: string | null;
					budget_started_at: number | null;
					error_streak: number;
					resume_kind: string | null;
					subagent_usage: string | null;
			  }
			| undefined;
		if (!row) {
			return {
				budgetBaseline: null,
				budgetStartedAt: null,
				errorStreak: 0,
				resumeKind: null,
				subagentUsage: normalizeRuntimeUsage(null),
			};
		}
		const resumeKind =
			row.resume_kind === "manual" || row.resume_kind === "scheduled" || row.resume_kind === "restart"
				? row.resume_kind
				: null;
		return {
			budgetBaseline: row.budget_baseline ? parseJson<SentinelGoalUsage | null>(row.budget_baseline, null) : null,
			budgetStartedAt: row.budget_started_at,
			errorStreak: Number(row.error_streak ?? 0),
			resumeKind,
			subagentUsage: normalizeRuntimeUsage(row.subagent_usage),
		};
	}

	setMemberRuntimeState(memberId: string, patch: Partial<SwarmMemberRuntimeState>): void {
		const current = this.getMemberRuntimeState(memberId);
		const next: SwarmMemberRuntimeState = { ...current, ...patch };
		this.db
			.prepare(
				"UPDATE swarm_members SET budget_baseline = ?, budget_started_at = ?, error_streak = ?, resume_kind = ?, subagent_usage = ?, updated_at = ? WHERE id = ?",
			)
			.run(
				next.budgetBaseline ? JSON.stringify(next.budgetBaseline) : null,
				next.budgetStartedAt,
				next.errorStreak,
				next.resumeKind,
				JSON.stringify(next.subagentUsage),
				Date.now(),
				memberId,
			);
	}

	clearResumeKinds(engineId?: string): void {
		if (engineId) {
			this.db.prepare("UPDATE swarm_members SET resume_kind = NULL WHERE engine_id = ?").run(engineId);
		} else {
			this.db.prepare("UPDATE swarm_members SET resume_kind = NULL").run();
		}
	}

	listMembersWithPendingDeliveries(engineId: string): string[] {
		const rows = this.db
			.prepare(
				`SELECT DISTINCT d.recipient_member_id AS member_id
				 FROM swarm_deliveries d
				 JOIN swarm_members m ON m.id = d.recipient_member_id
				 WHERE d.engine_id = ? AND d.status = 'pending' AND m.status != 'removed'
				 ORDER BY d.post_seq ASC`,
			)
			.all(engineId) as Array<{ member_id: string }>;
		return rows.map((row) => row.member_id);
	}

	// --- Blackboard posts & transactional deliveries -------------------------

	/**
	 * Atomically append one post to the engine's ordered blackboard and insert
	 * `pending` delivery rows for every resolved recipient member.
	 */
	createPostAndDeliveries(input: {
		engineId: string;
		hiveId?: string | null;
		authorMemberId: string | null;
		authorName: string;
		authorRole: SentinelSwarmAuthorRole;
		kind: SentinelSwarmPostKind;
		body: string;
		explicitMentions?: readonly string[];
		/**
		 * Text scanned for inline `@tokens`; defaults to `body`. A structured post
		 * (brief, assignment, artifact, review, system) names members in its body
		 * without meaning to notify them, so it passes "" and names recipients
		 * explicitly instead.
		 */
		mentionText?: string;
		evidenceRefs?: readonly SentinelSwarmEvidenceRef[];
		assignmentId?: string | null;
		artifactId?: string | null;
		reviewId?: string | null;
		/** Optional override for recipient ids (still filtered to active non-removed members of the post's scope). */
		extraRecipientIds?: readonly string[];
		/** Allow the author to receive its own post as an explicit recipient (used by derived self-assignments). */
		allowSelfNotification?: boolean;
	}): { post: SentinelSwarmPost; deliveries: SentinelSwarmDelivery[] } {
		return this.inTransaction(() => {
			const now = Date.now();
			const hiveId = input.hiveId?.trim() || null;
			if (hiveId) {
				const hive = this.getHive(hiveId);
				if (!hive || hive.engineId !== input.engineId) {
					throw new Error(`蜂巢 ${hiveId} 不存在或不属于当前工程`);
				}
			}
			const engineRow = this.db.prepare("SELECT capabilities FROM engines WHERE id = ?").get(input.engineId) as
				| { capabilities: string | null }
				| undefined;
			const hivesEnabled = normalizeCapabilities(
				parseJson<Partial<SentinelEngineCapabilities> | null>(engineRow?.capabilities ?? "", null),
			).hives;
			// Multi-hive runs isolate notification scope: a hive post only reaches that hive
			// plus the coordinator, and an engine-level post (hiveId null) only reaches the coordinator.
			// Non-hive runs keep the original engine-wide mention resolution.
			const scopedMembers = !hivesEnabled
				? this.listMembers(input.engineId)
				: hiveId
					? this.listMembersForHive(input.engineId, hiveId)
					: this.listMembers(input.engineId).filter((member) => member.role === "coordinator");
			const activeIds = new Set(
				scopedMembers.filter((member) => member.status !== "removed").map((member) => member.id),
			);
			const resolved = resolveSwarmMentions({
				body: input.mentionText ?? input.body,
				explicitMentions: input.explicitMentions,
				members: scopedMembers,
				authorMemberId: input.authorMemberId,
			});
			const recipients = new Set(resolved.recipientMemberIds);
			for (const extra of input.extraRecipientIds ?? []) {
				if (activeIds.has(extra) && (extra !== input.authorMemberId || input.allowSelfNotification === true)) {
					recipients.add(extra);
				}
			}
			const evidenceRefs = normalizeEvidenceRefs(input.evidenceRefs);
			const seqRow = this.db
				.prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM swarm_posts WHERE engine_id = ?")
				.get(input.engineId) as { max_seq: number };
			const seq = Number(seqRow.max_seq) + 1;
			const postId = `post-${randomUUID()}`;
			this.db
				.prepare(
					`INSERT INTO swarm_posts (
						id, engine_id, hive_id, seq, author_member_id, author_name, author_role, kind,
						mentions, body, evidence_refs, assignment_id, artifact_id, review_id, created_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					postId,
					input.engineId,
					hiveId,
					seq,
					input.authorMemberId,
					input.authorName,
					input.authorRole,
					input.kind,
					JSON.stringify(resolved.mentions),
					input.body,
					JSON.stringify(evidenceRefs),
					input.assignmentId ?? null,
					input.artifactId ?? null,
					input.reviewId ?? null,
					now,
				);
			if (input.authorMemberId) {
				this.db
					.prepare("UPDATE swarm_members SET last_post_seq = ?, updated_at = ? WHERE id = ?")
					.run(seq, now, input.authorMemberId);
			}
			const deliveries: SentinelSwarmDelivery[] = [];
			const insertDelivery = this.db.prepare(
				`INSERT INTO swarm_deliveries (
					id, engine_id, post_id, post_seq, recipient_member_id, status, created_at, delivered_at, acked_at
				) VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL, NULL)`,
			);
			for (const recipientId of recipients) {
				const deliveryId = `dlv-${randomUUID()}`;
				insertDelivery.run(deliveryId, input.engineId, postId, seq, recipientId, now);
				deliveries.push({
					id: deliveryId,
					engineId: input.engineId,
					postId,
					postSeq: seq,
					recipientMemberId: recipientId,
					status: "pending",
					createdAt: now,
					deliveredAt: null,
					ackedAt: null,
				});
			}
			const post: SentinelSwarmPost = {
				id: postId,
				engineId: input.engineId,
				hiveId,
				seq,
				authorMemberId: input.authorMemberId,
				authorName: input.authorName,
				authorRole: input.authorRole,
				kind: input.kind,
				mentions: resolved.mentions,
				body: input.body,
				evidenceRefs,
				assignmentId: input.assignmentId ?? null,
				artifactId: input.artifactId ?? null,
				reviewId: input.reviewId ?? null,
				createdAt: now,
			};
			return { post, deliveries };
		});
	}

	listPosts(
		engineId: string,
		options: { afterSeq?: number; limit?: number; hiveId?: string | null } = {},
	): SentinelSwarmPost[] {
		const afterSeq = options.afterSeq ?? 0;
		const limit = options.limit ?? 500;
		const hiveFilter =
			options.hiveId === undefined ? "" : options.hiveId === null ? " AND hive_id IS NULL" : " AND hive_id = ?";
		const params: Array<string | number> = [engineId, afterSeq];
		if (typeof options.hiveId === "string") params.push(options.hiveId);
		params.push(limit);
		const rows = this.db
			.prepare(`SELECT * FROM swarm_posts WHERE engine_id = ? AND seq > ?${hiveFilter} ORDER BY seq ASC LIMIT ?`)
			.all(...params) as unknown as PostRow[];
		return rows.map(postFromRow);
	}

	countPosts(engineId: string, hiveId?: string | null): number {
		const hiveFilter = hiveId === undefined ? "" : hiveId === null ? " AND hive_id IS NULL" : " AND hive_id = ?";
		const params: string[] = [engineId];
		if (typeof hiveId === "string") params.push(hiveId);
		const row = this.db
			.prepare(`SELECT COUNT(*) AS count FROM swarm_posts WHERE engine_id = ?${hiveFilter}`)
			.get(...params) as { count: number };
		return Number(row.count ?? 0);
	}

	getPost(postId: string): SentinelSwarmPost | undefined {
		const row = this.db.prepare("SELECT * FROM swarm_posts WHERE id = ?").get(postId) as unknown as
			| PostRow
			| undefined;
		return row ? postFromRow(row) : undefined;
	}

	listPendingDeliveries(memberId: string): SentinelSwarmDelivery[] {
		const rows = this.db
			.prepare(
				"SELECT * FROM swarm_deliveries WHERE recipient_member_id = ? AND status = 'pending' ORDER BY post_seq ASC",
			)
			.all(memberId) as unknown as DeliveryRow[];
		return rows.map(deliveryFromRow);
	}

	listEngineDeliveries(engineId: string): SentinelSwarmDelivery[] {
		const rows = this.db
			.prepare("SELECT * FROM swarm_deliveries WHERE engine_id = ? ORDER BY post_seq ASC")
			.all(engineId) as unknown as DeliveryRow[];
		return rows.map(deliveryFromRow);
	}

	/** Atomically claim all currently pending deliveries for one member before a wake turn. */
	claimPendingDeliveries(memberId: string): { deliveries: SentinelSwarmDelivery[]; posts: SentinelSwarmPost[] } {
		return this.inTransaction(() => {
			const pending = this.listPendingDeliveries(memberId);
			if (pending.length === 0) return { deliveries: [], posts: [] };
			const now = Date.now();
			const update = this.db.prepare(
				"UPDATE swarm_deliveries SET status = 'delivered', delivered_at = ? WHERE id = ? AND status = 'pending'",
			);
			const claimed: SentinelSwarmDelivery[] = [];
			const posts: SentinelSwarmPost[] = [];
			for (const delivery of pending) {
				const result = update.run(now, delivery.id);
				if (Number(result.changes ?? 0) > 0) {
					claimed.push({ ...delivery, status: "delivered", deliveredAt: now });
					const post = this.getPost(delivery.postId);
					if (post) posts.push(post);
				}
			}
			return { deliveries: claimed, posts };
		});
	}

	ackDeliveries(deliveryIds: readonly string[]): void {
		if (deliveryIds.length === 0) return;
		const now = Date.now();
		this.inTransaction(() => {
			const update = this.db.prepare("UPDATE swarm_deliveries SET status = 'acked', acked_at = ? WHERE id = ?");
			for (const id of deliveryIds) update.run(now, id);
		});
	}

	/** Return un-acked deliveries back to `pending` when a turn failed or was paused mid-flight. */
	requeueDeliveries(deliveryIds: readonly string[]): void {
		if (deliveryIds.length === 0) return;
		this.inTransaction(() => {
			const update = this.db.prepare(
				"UPDATE swarm_deliveries SET status = 'pending', delivered_at = NULL WHERE id = ? AND status = 'delivered'",
			);
			for (const id of deliveryIds) update.run(id);
		});
	}

	skipPendingDeliveriesForMember(memberId: string): void {
		this.db
			.prepare(
				"UPDATE swarm_deliveries SET status = 'skipped' WHERE recipient_member_id = ? AND status IN ('pending', 'delivered')",
			)
			.run(memberId);
	}

	skipPendingDeliveriesForEngine(engineId: string): void {
		this.db
			.prepare(
				"UPDATE swarm_deliveries SET status = 'skipped' WHERE engine_id = ? AND status IN ('pending', 'delivered')",
			)
			.run(engineId);
	}

	// --- Board objects -------------------------------------------------------

	createObject(input: {
		engineId: string;
		hiveId?: string | null;
		kind?: string;
		label: string;
		ref?: string | null;
		note?: string | null;
		assetId?: string | null;
		source?: SentinelSwarmObjectSource;
	}): { object: SentinelSwarmObject; created: boolean } {
		return this.inTransaction(() => {
			const hiveId = input.hiveId?.trim() || null;
			if (hiveId) {
				const hive = this.getHive(hiveId);
				if (!hive || hive.engineId !== input.engineId) {
					throw new Error(`蜂巢 ${hiveId} 不存在或不属于当前工程`);
				}
			}
			const label = input.label.trim();
			const ref = input.ref?.trim() || null;
			const dedupeKey = this.objectDedupeKey(hiveId, label, ref);
			if (!label || !dedupeKey) throw new Error("对象名称不能为空");
			const existing = this.db
				.prepare("SELECT * FROM swarm_objects WHERE engine_id = ? AND dedupe_key = ?")
				.get(input.engineId, dedupeKey) as unknown as ObjectRow | undefined;
			if (existing) return { object: objectFromRow(existing), created: false };
			const object = this.ensureObjectRow({
				engineId: input.engineId,
				hiveId,
				kind: input.kind,
				label,
				ref,
				note: input.note ?? null,
				assetId: input.assetId ?? null,
				source: input.source ?? "manual",
			});
			return { object, created: true };
		});
	}

	updateObject(
		id: string,
		patch: Partial<Pick<SentinelSwarmObject, "kind" | "label" | "ref" | "note" | "assetId">>,
	): SentinelSwarmObject | undefined {
		return this.inTransaction(() => {
			const row = this.db.prepare("SELECT * FROM swarm_objects WHERE id = ?").get(id) as unknown as
				| ObjectRow
				| undefined;
			if (!row) return undefined;
			const current = objectFromRow(row);
			const label = (patch.label ?? current.label).trim();
			const ref = patch.ref === undefined ? current.ref : patch.ref?.trim() || null;
			const dedupeKey = this.objectDedupeKey(current.hiveId ?? null, label, ref);
			if (!label || !dedupeKey) throw new Error("对象名称不能为空");
			const conflict = this.db
				.prepare("SELECT id FROM swarm_objects WHERE engine_id = ? AND dedupe_key = ? AND id != ?")
				.get(current.engineId, dedupeKey, id) as { id: string } | undefined;
			if (conflict) throw new Error(`已存在相同标识的对象（${conflict.id}）`);
			const next: SentinelSwarmObject = {
				...current,
				kind: patch.kind === undefined ? current.kind : normalizeSwarmKind(patch.kind, current.kind),
				label,
				ref,
				note: patch.note === undefined ? current.note : patch.note?.trim() || null,
				assetId: patch.assetId === undefined ? current.assetId : patch.assetId?.trim() || null,
				updatedAt: Date.now(),
			};
			this.db
				.prepare(
					`UPDATE swarm_objects SET
						kind = ?, label = ?, ref = ?, note = ?, asset_id = ?, dedupe_key = ?, updated_at = ?
					 WHERE id = ?`,
				)
				.run(next.kind, next.label, next.ref, next.note, next.assetId, dedupeKey, next.updatedAt, id);
			return next;
		});
	}

	getObject(id: string): SentinelSwarmObject | undefined {
		const row = this.db.prepare("SELECT * FROM swarm_objects WHERE id = ?").get(id) as unknown as
			| ObjectRow
			| undefined;
		return row ? objectFromRow(row) : undefined;
	}

	listObjects(engineId: string, options: { hiveId?: string | null } = {}): SentinelSwarmObject[] {
		const hiveFilter =
			options.hiveId === undefined ? "" : options.hiveId === null ? " AND hive_id IS NULL" : " AND hive_id = ?";
		const params: string[] = [engineId];
		if (typeof options.hiveId === "string") params.push(options.hiveId);
		const rows = this.db
			.prepare(`SELECT * FROM swarm_objects WHERE engine_id = ?${hiveFilter} ORDER BY created_at ASC, rowid ASC`)
			.all(...params) as unknown as ObjectRow[];
		return rows.map(objectFromRow);
	}

	// --- Assignments, versioned artifacts & independent reviews --------------

	createAssignment(input: {
		engineId: string;
		hiveId?: string | null;
		title: string;
		objective: string;
		target: string | null;
		objectId?: string | null;
		kind?: string;
		ownerMemberId: string;
		ownerName: string;
		verifierMemberId?: string | null;
		verifierName?: string | null;
		scopeRules?: string;
		criteria?: readonly string[];
		requiresReview?: boolean;
		/** Coordinator opt-in for explore_intents dispatch on this assignment. Defaults to false. */
		parallelIntents?: boolean;
		sourceArtifactId?: string | null;
		sourceReviewId?: string | null;
	}): SentinelSwarmAssignment {
		return this.inTransaction(() => {
			const hiveId = input.hiveId?.trim() || null;
			if (hiveId) {
				const hive = this.getHive(hiveId);
				if (!hive || hive.engineId !== input.engineId) {
					throw new Error(`蜂巢 ${hiveId} 不存在或不属于当前工程`);
				}
			}
			const sourceArtifactId = input.sourceArtifactId?.trim() || null;
			const sourceReviewId = input.sourceReviewId?.trim() || null;
			if (sourceArtifactId && sourceReviewId) {
				throw new Error("分工来源只能二选一：source_artifact_id 或 source_review_id");
			}
			if (sourceArtifactId) {
				const artifact = this.getArtifact(sourceArtifactId);
				if (!artifact || artifact.engineId !== input.engineId) {
					throw new Error(`来源成果 ${sourceArtifactId} 不存在或不属于当前工程`);
				}
				if ((artifact.hiveId ?? null) !== hiveId) {
					throw new Error(`来源成果 ${sourceArtifactId} 不属于该蜂巢，禁止跨蜂巢派生分工`);
				}
				this.assertDerivedLimit(input.engineId, "source_artifact_id", sourceArtifactId, "成果");
			}
			if (sourceReviewId) {
				const review = this.getReview(sourceReviewId);
				if (!review || review.engineId !== input.engineId) {
					throw new Error(`来源复核 ${sourceReviewId} 不存在或不属于当前工程`);
				}
				if ((review.hiveId ?? null) !== hiveId) {
					throw new Error(`来源复核 ${sourceReviewId} 不属于该蜂巢，禁止跨蜂巢派生分工`);
				}
				this.assertDerivedLimit(input.engineId, "source_review_id", sourceReviewId, "复核");
			}
			let objectId = input.objectId?.trim() || null;
			if (objectId) {
				const object = this.getObject(objectId);
				if (!object || object.engineId !== input.engineId) {
					throw new Error(`对象 ${objectId} 不存在或不属于当前工程`);
				}
				if ((object.hiveId ?? null) !== hiveId) {
					throw new Error(`对象 ${objectId} 不属于该蜂巢，禁止跨蜂巢绑定分工`);
				}
			} else if (input.target?.trim()) {
				objectId = this.ensureObjectRow({
					engineId: input.engineId,
					hiveId,
					kind: "general",
					label: input.target,
					ref: input.target,
					source: "assignment",
				}).id;
			}
			const kind = normalizeSwarmKind(input.kind, "general");
			const now = Date.now();
			const seqRow = this.db
				.prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM swarm_assignments WHERE engine_id = ?")
				.get(input.engineId) as { max_seq: number };
			const seq = Number(seqRow.max_seq) + 1;
			const id = `assign-${randomUUID()}`;
			const criteria = [...new Set((input.criteria ?? []).map((item) => item.trim()).filter(Boolean))].slice(0, 30);
			const requiresReview = input.requiresReview !== false;
			const parallelIntents = input.parallelIntents === true;
			this.db
				.prepare(
					`INSERT INTO swarm_assignments (
						id, engine_id, hive_id, seq, title, objective, target, object_id, kind, owner_member_id, owner_name,
						verifier_member_id, verifier_name, scope_rules, criteria, requires_review, parallel_intents,
						source_artifact_id, source_review_id, status, latest_artifact_id, latest_review_id,
						created_at, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'assigned', NULL, NULL, ?, ?)`,
				)
				.run(
					id,
					input.engineId,
					hiveId,
					seq,
					input.title,
					input.objective,
					input.target,
					objectId,
					kind,
					input.ownerMemberId,
					input.ownerName,
					input.verifierMemberId ?? null,
					input.verifierName ?? null,
					(input.scopeRules ?? "").trim(),
					JSON.stringify(criteria),
					requiresReview ? 1 : 0,
					parallelIntents ? 1 : 0,
					sourceArtifactId,
					sourceReviewId,
					now,
					now,
				);
			return {
				id,
				engineId: input.engineId,
				hiveId,
				seq,
				title: input.title,
				objective: input.objective,
				target: input.target,
				objectId,
				kind,
				ownerMemberId: input.ownerMemberId,
				ownerName: input.ownerName,
				verifierMemberId: input.verifierMemberId ?? null,
				verifierName: input.verifierName ?? null,
				scopeRules: (input.scopeRules ?? "").trim(),
				criteria,
				requiresReview,
				parallelIntents,
				sourceArtifactId,
				sourceReviewId,
				status: "assigned",
				latestArtifactId: null,
				latestReviewId: null,
				createdAt: now,
				updatedAt: now,
			};
		});
	}

	private assertDerivedLimit(
		engineId: string,
		column: "source_artifact_id" | "source_review_id",
		sourceId: string,
		label: string,
	): void {
		const row = this.db
			.prepare(
				`SELECT COUNT(*) AS count FROM swarm_assignments
				 WHERE engine_id = ? AND ${column} = ?
				   AND status NOT IN ('approved', 'cancelled')
				   AND NOT (status = 'submitted' AND requires_review = 0)`,
			)
			.get(engineId, sourceId) as { count: number };
		if (Number(row.count) >= 3) {
			throw new Error(`同一${label}未结案的派生分工已达上限（3 条）`);
		}
	}

	getAssignment(id: string): SentinelSwarmAssignment | undefined {
		const row = this.db.prepare("SELECT * FROM swarm_assignments WHERE id = ?").get(id) as unknown as
			| AssignmentRow
			| undefined;
		return row ? assignmentFromRow(row) : undefined;
	}

	listAssignments(engineId: string, options: { hiveId?: string | null } = {}): SentinelSwarmAssignment[] {
		const hiveFilter =
			options.hiveId === undefined ? "" : options.hiveId === null ? " AND hive_id IS NULL" : " AND hive_id = ?";
		const params: string[] = [engineId];
		if (typeof options.hiveId === "string") params.push(options.hiveId);
		const rows = this.db
			.prepare(`SELECT * FROM swarm_assignments WHERE engine_id = ?${hiveFilter} ORDER BY seq ASC`)
			.all(...params) as unknown as AssignmentRow[];
		return rows.map(assignmentFromRow);
	}

	updateAssignment(
		id: string,
		patch: Partial<
			Pick<
				SentinelSwarmAssignment,
				| "title"
				| "objective"
				| "target"
				| "ownerMemberId"
				| "ownerName"
				| "verifierMemberId"
				| "verifierName"
				| "scopeRules"
				| "criteria"
				| "requiresReview"
				| "parallelIntents"
				| "status"
				| "latestArtifactId"
				| "latestReviewId"
			>
		>,
	): SentinelSwarmAssignment | undefined {
		const current = this.getAssignment(id);
		if (!current) return undefined;
		const next: SentinelSwarmAssignment = { ...current, ...patch, updatedAt: Date.now() };
		// A new owner has not started the work the previous one had in hand.
		if (
			patch.ownerMemberId !== undefined &&
			patch.ownerMemberId !== current.ownerMemberId &&
			next.status === "in_progress"
		) {
			next.status = "assigned";
		}
		this.db
			.prepare(
				`UPDATE swarm_assignments SET
					title = ?, objective = ?, target = ?, owner_member_id = ?, owner_name = ?,
					verifier_member_id = ?, verifier_name = ?, scope_rules = ?, criteria = ?,
					requires_review = ?, parallel_intents = ?, status = ?, latest_artifact_id = ?, latest_review_id = ?,
					updated_at = ?
				 WHERE id = ?`,
			)
			.run(
				next.title,
				next.objective,
				next.target,
				next.ownerMemberId,
				next.ownerName,
				next.verifierMemberId,
				next.verifierName,
				next.scopeRules,
				JSON.stringify(next.criteria),
				next.requiresReview ? 1 : 0,
				next.parallelIntents ? 1 : 0,
				next.status,
				next.latestArtifactId,
				next.latestReviewId,
				next.updatedAt,
				id,
			);
		return next;
	}

	/**
	 * Submit a new versioned candidate artifact for an assignment.
	 * Prior versions are marked `superseded` and the assignment's `latestReviewId`
	 * is cleared so an old approval can never validate a newer version.
	 */
	submitArtifact(input: {
		engineId: string;
		assignmentId: string;
		authorMemberId: string;
		authorName: string;
		summary: string;
		conclusion: string;
		evidenceRefs?: readonly SentinelSwarmEvidenceRef[];
		kind?: SentinelSwarmArtifactKind;
	}): { artifact: SentinelSwarmArtifact; assignment: SentinelSwarmAssignment } {
		return this.inTransaction(() => {
			const assignment = this.getAssignment(input.assignmentId);
			if (!assignment || assignment.engineId !== input.engineId) {
				throw new Error(`分工 ${input.assignmentId} 不存在或不属于当前工程`);
			}
			if (assignment.status === "cancelled") {
				throw new Error(`分工 ${assignment.id} 已取消，不能提交成果`);
			}
			if (assignment.ownerMemberId !== input.authorMemberId) {
				throw new Error(`只有分工负责人 @${assignment.ownerName} 可以提交成果`);
			}
			const hiveId = assignment.hiveId ?? null;
			if (hiveId) {
				const author = this.getMember(input.authorMemberId);
				if (!author || author.hiveId !== hiveId) {
					throw new Error("提交成果的成员必须属于分工所在蜂巢");
				}
			}
			const versionRow = this.db
				.prepare("SELECT COALESCE(MAX(version), 0) AS max_ver FROM swarm_artifacts WHERE assignment_id = ?")
				.get(input.assignmentId) as { max_ver: number };
			const version = Number(versionRow.max_ver) + 1;
			const now = Date.now();
			const artifactId = `art-${randomUUID()}`;
			const evidenceRefs = normalizeEvidenceRefs(input.evidenceRefs);

			// Older versions become superseded; prior approvals remain bound to their old version only.
			this.db
				.prepare(
					"UPDATE swarm_artifacts SET status = 'superseded' WHERE assignment_id = ? AND status != 'superseded'",
				)
				.run(input.assignmentId);

			const artifactStatus: SentinelSwarmArtifactStatus = "submitted";
			const kind = normalizeSwarmArtifactKind(input.kind);
			this.db
				.prepare(
					`INSERT INTO swarm_artifacts (
						id, engine_id, hive_id, assignment_id, version, kind, author_member_id, author_name,
						summary, conclusion, evidence_refs, status, created_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					artifactId,
					input.engineId,
					hiveId,
					input.assignmentId,
					version,
					kind,
					input.authorMemberId,
					input.authorName,
					input.summary,
					input.conclusion,
					JSON.stringify(evidenceRefs),
					artifactStatus,
					now,
				);

			// The assignment keeps `submitted` whether or not a review is required: `approved`
			// is reserved for an independent verifier's verdict, and `assignmentSettled` treats
			// a review-free submission as settled on its own.
			this.db
				.prepare(
					`UPDATE swarm_assignments SET
						status = 'submitted', latest_artifact_id = ?, latest_review_id = NULL, updated_at = ?
					 WHERE id = ?`,
				)
				.run(artifactId, now, input.assignmentId);
			if (!assignment.requiresReview) {
				this.releaseAssignmentLocks(input.assignmentId);
			}

			const artifact: SentinelSwarmArtifact = {
				id: artifactId,
				engineId: input.engineId,
				hiveId,
				assignmentId: input.assignmentId,
				version,
				kind,
				authorMemberId: input.authorMemberId,
				authorName: input.authorName,
				summary: input.summary,
				conclusion: input.conclusion,
				evidenceRefs,
				status: artifactStatus,
				createdAt: now,
			};
			const updatedAssignment = this.getAssignment(input.assignmentId);
			if (!updatedAssignment) throw new Error("分工更新读取失败");
			return { artifact, assignment: updatedAssignment };
		});
	}

	getArtifact(id: string): SentinelSwarmArtifact | undefined {
		const row = this.db.prepare("SELECT * FROM swarm_artifacts WHERE id = ?").get(id) as unknown as
			| ArtifactRow
			| undefined;
		return row ? artifactFromRow(row) : undefined;
	}

	listArtifacts(engineId: string, options: { hiveId?: string | null } = {}): SentinelSwarmArtifact[] {
		const hiveFilter =
			options.hiveId === undefined ? "" : options.hiveId === null ? " AND hive_id IS NULL" : " AND hive_id = ?";
		const params: string[] = [engineId];
		if (typeof options.hiveId === "string") params.push(options.hiveId);
		const rows = this.db
			.prepare(`SELECT * FROM swarm_artifacts WHERE engine_id = ?${hiveFilter} ORDER BY created_at ASC, version ASC`)
			.all(...params) as unknown as ArtifactRow[];
		return rows.map(artifactFromRow);
	}

	/**
	 * Record an independent verifier review bound to one exact artifact version.
	 * Rejects self-review and rejects reviewing a superseded artifact version.
	 */
	submitReview(input: {
		engineId: string;
		artifactId: string;
		verifierMemberId: string;
		verifierName: string;
		verdict: SentinelSwarmReviewVerdict;
		summary: string;
		issues?: readonly string[];
		checkedEvidence?: readonly SentinelSwarmEvidenceRef[];
	}): { review: SentinelSwarmReview; artifact: SentinelSwarmArtifact; assignment: SentinelSwarmAssignment } {
		return this.inTransaction(() => {
			const artifact = this.getArtifact(input.artifactId);
			if (!artifact || artifact.engineId !== input.engineId) {
				throw new Error(`成果 ${input.artifactId} 不存在或不属于当前工程`);
			}
			if (artifact.authorMemberId === input.verifierMemberId) {
				throw new Error("独立复核限制：成员不能复核自己提交的成果");
			}
			if (artifact.status === "superseded") {
				throw new Error(`成果 ${artifact.id} (v${artifact.version}) 已被更新版本取代，请复核最新版本`);
			}
			const assignment = this.getAssignment(artifact.assignmentId);
			if (!assignment) throw new Error("成果对应的分工不存在");
			if (assignment.latestArtifactId !== artifact.id) {
				throw new Error(`成果 ${artifact.id} 不是分工 ${assignment.id} 的最新版本，不能作为当前版本复核`);
			}
			const hiveId = artifact.hiveId ?? assignment.hiveId ?? null;
			if (hiveId) {
				const verifier = this.getMember(input.verifierMemberId);
				if (!verifier || verifier.hiveId !== hiveId) {
					throw new Error("复核成员必须属于成果所在蜂巢");
				}
			}

			const now = Date.now();
			const reviewId = `rev-${randomUUID()}`;
			const issues = (input.issues ?? [])
				.map((item) => item.trim())
				.filter(Boolean)
				.slice(0, 30);
			const checkedEvidence = normalizeEvidenceRefs(input.checkedEvidence);

			this.db
				.prepare(
					`INSERT INTO swarm_reviews (
						id, engine_id, hive_id, assignment_id, artifact_id, artifact_version,
						verifier_member_id, verifier_name, verdict, summary, issues, checked_evidence, created_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					reviewId,
					input.engineId,
					hiveId,
					assignment.id,
					artifact.id,
					artifact.version,
					input.verifierMemberId,
					input.verifierName,
					input.verdict,
					input.summary,
					JSON.stringify(issues),
					JSON.stringify(checkedEvidence),
					now,
				);

			this.db.prepare("UPDATE swarm_artifacts SET status = ? WHERE id = ?").run(input.verdict, artifact.id);
			this.db
				.prepare(
					"UPDATE swarm_assignments SET status = ?, latest_review_id = ?, verifier_member_id = COALESCE(verifier_member_id, ?), verifier_name = COALESCE(verifier_name, ?), updated_at = ? WHERE id = ?",
				)
				.run(input.verdict, reviewId, input.verifierMemberId, input.verifierName, now, assignment.id);
			if (input.verdict === "approved") {
				this.releaseAssignmentLocks(assignment.id);
			}

			const review: SentinelSwarmReview = {
				id: reviewId,
				engineId: input.engineId,
				hiveId,
				assignmentId: assignment.id,
				artifactId: artifact.id,
				artifactVersion: artifact.version,
				verifierMemberId: input.verifierMemberId,
				verifierName: input.verifierName,
				verdict: input.verdict,
				summary: input.summary,
				issues,
				checkedEvidence,
				createdAt: now,
			};
			const updatedArtifact = this.getArtifact(artifact.id);
			const updatedAssignment = this.getAssignment(assignment.id);
			if (!updatedArtifact || !updatedAssignment) throw new Error("复核状态读取失败");
			return { review, artifact: updatedArtifact, assignment: updatedAssignment };
		});
	}

	getReview(id: string): SentinelSwarmReview | undefined {
		const row = this.db.prepare("SELECT * FROM swarm_reviews WHERE id = ?").get(id) as unknown as
			| ReviewRow
			| undefined;
		return row ? reviewFromRow(row) : undefined;
	}

	listReviews(engineId: string, options: { hiveId?: string | null } = {}): SentinelSwarmReview[] {
		const hiveFilter =
			options.hiveId === undefined ? "" : options.hiveId === null ? " AND hive_id IS NULL" : " AND hive_id = ?";
		const params: string[] = [engineId];
		if (typeof options.hiveId === "string") params.push(options.hiveId);
		const rows = this.db
			.prepare(`SELECT * FROM swarm_reviews WHERE engine_id = ?${hiveFilter} ORDER BY created_at ASC`)
			.all(...params) as unknown as ReviewRow[];
		return rows.map(reviewFromRow);
	}

	// --- Exclusive resource locks --------------------------------------------

	acquireResourceLock(input: {
		engineId: string;
		hiveId?: string | null;
		resourceKey: string;
		ownerMemberId: string;
		ownerName: string;
		assignmentId?: string | null;
	}): { ok: true; lock: SentinelSwarmResourceLock } | { ok: false; holder: SentinelSwarmResourceLock } {
		return this.inTransaction(() => {
			const hiveId = input.hiveId?.trim() || null;
			if (hiveId) {
				const hive = this.getHive(hiveId);
				if (!hive || hive.engineId !== input.engineId) {
					throw new Error(`蜂巢 ${hiveId} 不存在或不属于当前工程`);
				}
			}
			const key = input.resourceKey.trim().toLowerCase();
			const existing = this.db
				.prepare("SELECT * FROM swarm_resource_locks WHERE engine_id = ? AND resource_key = ?")
				.get(input.engineId, key) as unknown as LockRow | undefined;
			if (existing) {
				const holder = lockFromRow(existing);
				if (holder.ownerMemberId === input.ownerMemberId) {
					const nextAssignmentId =
						input.assignmentId && !holder.assignmentId ? input.assignmentId : holder.assignmentId;
					const nextHiveId = holder.hiveId ?? hiveId;
					if (nextAssignmentId !== holder.assignmentId || nextHiveId !== holder.hiveId) {
						this.db
							.prepare(
								"UPDATE swarm_resource_locks SET assignment_id = ?, hive_id = ? WHERE engine_id = ? AND resource_key = ?",
							)
							.run(nextAssignmentId, nextHiveId, input.engineId, key);
					}
					return { ok: true, lock: { ...holder, assignmentId: nextAssignmentId, hiveId: nextHiveId } };
				}
				return { ok: false, holder };
			}
			const now = Date.now();
			this.db
				.prepare(
					"INSERT INTO swarm_resource_locks (engine_id, hive_id, resource_key, owner_member_id, owner_name, assignment_id, acquired_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
				)
				.run(input.engineId, hiveId, key, input.ownerMemberId, input.ownerName, input.assignmentId ?? null, now);
			return {
				ok: true,
				lock: {
					engineId: input.engineId,
					hiveId,
					resourceKey: key,
					ownerMemberId: input.ownerMemberId,
					ownerName: input.ownerName,
					assignmentId: input.assignmentId ?? null,
					acquiredAt: now,
				},
			};
		});
	}

	releaseResourceLock(engineId: string, resourceKey: string, ownerMemberId?: string): boolean {
		const key = resourceKey.trim().toLowerCase();
		const result = ownerMemberId
			? this.db
					.prepare(
						"DELETE FROM swarm_resource_locks WHERE engine_id = ? AND resource_key = ? AND owner_member_id = ?",
					)
					.run(engineId, key, ownerMemberId)
			: this.db
					.prepare("DELETE FROM swarm_resource_locks WHERE engine_id = ? AND resource_key = ?")
					.run(engineId, key);
		return Number(result.changes ?? 0) > 0;
	}

	releaseMemberLocks(memberId: string): void {
		this.db.prepare("DELETE FROM swarm_resource_locks WHERE owner_member_id = ?").run(memberId);
	}

	releaseAssignmentLocks(assignmentId: string): void {
		this.db.prepare("DELETE FROM swarm_resource_locks WHERE assignment_id = ?").run(assignmentId);
	}

	transferAssignmentLocks(assignmentId: string, nextOwnerMemberId: string, nextOwnerName: string): void {
		this.db
			.prepare("UPDATE swarm_resource_locks SET owner_member_id = ?, owner_name = ? WHERE assignment_id = ?")
			.run(nextOwnerMemberId, nextOwnerName, assignmentId);
	}

	listResourceLocks(engineId: string, options: { hiveId?: string | null } = {}): SentinelSwarmResourceLock[] {
		const hiveFilter =
			options.hiveId === undefined ? "" : options.hiveId === null ? " AND hive_id IS NULL" : " AND hive_id = ?";
		const params: string[] = [engineId];
		if (typeof options.hiveId === "string") params.push(options.hiveId);
		const rows = this.db
			.prepare(`SELECT * FROM swarm_resource_locks WHERE engine_id = ?${hiveFilter} ORDER BY acquired_at ASC`)
			.all(...params) as unknown as LockRow[];
		return rows.map(lockFromRow);
	}

	// --- Private per-executor local blackboards -------------------------------

	private insertLocalBoardRow(board: SentinelSwarmLocalBoard): void {
		this.db
			.prepare(
				`INSERT OR REPLACE INTO swarm_local_boards (
					engine_id, member_id, assignment_id, goal, origin,
					facts, intents, dead_ends, hints, revision, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				board.engineId,
				board.memberId,
				board.assignmentId,
				board.goal,
				board.origin,
				JSON.stringify(board.facts),
				JSON.stringify(board.intents),
				JSON.stringify(board.deadEnds),
				JSON.stringify(board.hints),
				board.revision,
				board.createdAt,
				board.updatedAt,
			);
	}

	private saveLocalBoard(board: SentinelSwarmLocalBoard): void {
		this.db
			.prepare(
				`UPDATE swarm_local_boards SET
					goal = ?, origin = ?, facts = ?, intents = ?, dead_ends = ?, hints = ?,
					revision = ?, updated_at = ?
				 WHERE engine_id = ? AND member_id = ? AND assignment_id = ?`,
			)
			.run(
				board.goal,
				board.origin,
				JSON.stringify(board.facts),
				JSON.stringify(board.intents),
				JSON.stringify(board.deadEnds),
				JSON.stringify(board.hints),
				board.revision,
				board.updatedAt,
				board.engineId,
				board.memberId,
				board.assignmentId,
			);
	}

	getLocalBoard(engineId: string, memberId: string, assignmentId: string): SentinelSwarmLocalBoard | undefined {
		const row = this.db
			.prepare("SELECT * FROM swarm_local_boards WHERE engine_id = ? AND member_id = ? AND assignment_id = ?")
			.get(engineId, memberId, assignmentId) as unknown as LocalBoardRow | undefined;
		return row ? localBoardFromRow(row) : undefined;
	}

	listLocalBoardsForMember(engineId: string, memberId: string): SentinelSwarmLocalBoard[] {
		const rows = this.db
			.prepare(
				"SELECT * FROM swarm_local_boards WHERE engine_id = ? AND member_id = ? ORDER BY updated_at ASC, created_at ASC",
			)
			.all(engineId, memberId) as unknown as LocalBoardRow[];
		return rows.map(localBoardFromRow);
	}

	listLocalBoardsForAssignment(engineId: string, assignmentId: string): SentinelSwarmLocalBoard[] {
		const rows = this.db
			.prepare("SELECT * FROM swarm_local_boards WHERE engine_id = ? AND assignment_id = ?")
			.all(engineId, assignmentId) as unknown as LocalBoardRow[];
		return rows.map(localBoardFromRow);
	}

	/**
	 * Read the board for one (member, assignment), creating it on first use. If
	 * this member was forked from another member, the pending fork snapshot is
	 * copied into each new assignment board while the fork snapshot exists, and
	 * the snapshot is consumed on the member's first local-board write so boards
	 * stay independent (copy-on-write) and later assignments never share data.
	 */
	ensureLocalBoard(input: {
		engineId: string;
		memberId: string;
		assignmentId: string;
		goal: string;
		origin: string;
	}): { board: SentinelSwarmLocalBoard; created: boolean; inheritedFrom?: string; carriedFrom?: string } {
		return this.inTransaction(() => {
			const existing = this.getLocalBoard(input.engineId, input.memberId, input.assignmentId);
			if (existing) return { board: existing, created: false };
			const now = Date.now();
			const forkSnapshot = this.getLocalBoard(input.engineId, input.memberId, LOCAL_BOARD_FORK_SCOPE);
			if (forkSnapshot) {
				const sourceMemberName = forkSnapshot.origin.startsWith("fork:@")
					? forkSnapshot.origin.slice("fork:@".length) || "parent"
					: "parent";
				const cloned = cloneForkSnapshotForAssignment(forkSnapshot, {
					memberId: input.memberId,
					assignmentId: input.assignmentId,
					goal: input.goal,
					origin: input.origin,
					sourceMemberName,
					now,
				});
				this.insertLocalBoardRow(cloned);
				// Keep the snapshot row until the first local-board write so every
				// assignment of a forked member gets its own copy-on-write seed.
				return { board: cloned, created: true, inheritedFrom: sourceMemberName };
			}
			// Same-member carry-forward: a new assignment's empty board is seeded
			// copy-on-write from this member's most recent non-empty active/settled
			// board (skipping cancelled assignments and the pending fork scope).
			const assignments = new Map(
				this.listAssignments(input.engineId)
					.filter((assignment) => assignment.ownerMemberId === input.memberId && assignment.status !== "cancelled")
					.map((assignment) => [assignment.id, assignment]),
			);
			const carrySource = this.listLocalBoardsForMember(input.engineId, input.memberId)
				.filter(
					(board) =>
						board.assignmentId !== LOCAL_BOARD_FORK_SCOPE &&
						board.assignmentId !== input.assignmentId &&
						assignments.has(board.assignmentId) &&
						board.facts.length + board.intents.length + board.deadEnds.length + board.hints.length > 0,
				)
				.sort(
					(a, b) =>
						b.updatedAt - a.updatedAt ||
						(assignments.get(b.assignmentId)?.seq ?? 0) - (assignments.get(a.assignmentId)?.seq ?? 0),
				)[0];
			if (carrySource) {
				const cloned = cloneLocalBoardForCarryForward(carrySource, {
					memberId: input.memberId,
					assignmentId: input.assignmentId,
					goal: input.goal,
					origin: input.origin,
					now,
				});
				this.insertLocalBoardRow(cloned);
				return { board: cloned, created: true, carriedFrom: carrySource.assignmentId };
			}
			const board = createEmptyLocalBoard({
				engineId: input.engineId,
				memberId: input.memberId,
				assignmentId: input.assignmentId,
				goal: input.goal,
				origin: input.origin,
				now,
			});
			this.insertLocalBoardRow(board);
			return { board, created: true };
		});
	}

	/** Snapshot a source member's local boards into a pending fork row for a new member. */
	seedLocalBoardForkSnapshot(input: {
		engineId: string;
		memberId: string;
		sourceMemberId: string;
		sourceMemberName: string;
	}): SentinelSwarmLocalBoard | undefined {
		const sourceBoards = this.listLocalBoardsForMember(input.engineId, input.sourceMemberId).filter(
			(board) => board.assignmentId !== LOCAL_BOARD_FORK_SCOPE,
		);
		if (sourceBoards.length === 0) return undefined;
		const snapshot = buildForkLocalBoardSnapshot({
			engineId: input.engineId,
			memberId: input.memberId,
			sourceMemberName: input.sourceMemberName,
			sourceBoards,
			now: Date.now(),
		});
		this.insertLocalBoardRow(snapshot);
		return snapshot;
	}

	private consumeLocalBoardForkSnapshot(engineId: string, memberId: string): void {
		this.db
			.prepare("DELETE FROM swarm_local_boards WHERE engine_id = ? AND member_id = ? AND assignment_id = ?")
			.run(engineId, memberId, LOCAL_BOARD_FORK_SCOPE);
	}

	upsertLocalBoardItem(input: {
		engineId: string;
		memberId: string;
		assignmentId: string;
		goal: string;
		origin: string;
		kind: SentinelSwarmLocalBoardItemKind;
		key: string;
		content: string;
		status?: LocalBoardIntentStatus;
		requires?: string[];
		source?: LocalBoardItemSource;
	}): SentinelSwarmLocalBoard {
		return this.inTransaction(() => {
			const initial = this.ensureLocalBoard(input).board;
			const next = upsertLocalBoardItemOnBoard(
				initial,
				{
					kind: input.kind,
					key: input.key,
					content: input.content,
					...(input.status !== undefined ? { status: input.status } : {}),
					...(input.requires !== undefined ? { requires: input.requires } : {}),
					...(input.source !== undefined ? { source: input.source } : {}),
				},
				Date.now(),
			);
			this.consumeLocalBoardForkSnapshot(input.engineId, input.memberId);
			this.saveLocalBoard(next);
			return next;
		});
	}

	/** Upsert several keyed entries atomically (one revision bump, one mirror sync). */
	upsertLocalBoardItems(input: {
		engineId: string;
		memberId: string;
		assignmentId: string;
		goal: string;
		origin: string;
		items: ReadonlyArray<{
			kind: SentinelSwarmLocalBoardItemKind;
			key: string;
			content: string;
			status?: LocalBoardIntentStatus;
			requires?: string[];
			source?: LocalBoardItemSource;
		}>;
	}): SentinelSwarmLocalBoard {
		return this.inTransaction(() => {
			const initial = this.ensureLocalBoard(input).board;
			const now = Date.now();
			const result = applyLocalBoardBatchOnBoard(
				initial,
				input.items.map((item) => ({ ...item, op: "upsert" as const })),
				now,
			);
			const failed = result.results.find((item) => !item.ok);
			if (failed) throw new Error(failed.error ?? "批量写入私有小黑板失败");
			if (result.applied > 0) {
				this.consumeLocalBoardForkSnapshot(input.engineId, input.memberId);
				this.saveLocalBoard(result.board);
			}
			return result.board;
		});
	}

	/** Apply a mixed batch of upsert/remove/conclude items with per-item results. */
	applyLocalBoardBatch(input: {
		engineId: string;
		memberId: string;
		assignmentId: string;
		goal: string;
		origin: string;
		items: readonly LocalBoardBatchInputItem[];
		options?: LocalBoardUpsertOptions;
	}): LocalBoardBatchResult {
		return this.inTransaction(() => {
			const initial = this.ensureLocalBoard(input).board;
			const result = applyLocalBoardBatchOnBoard(initial, input.items, Date.now(), input.options);
			if (result.applied > 0) {
				this.consumeLocalBoardForkSnapshot(input.engineId, input.memberId);
				this.saveLocalBoard(result.board);
			}
			return result;
		});
	}

	removeLocalBoardItem(input: {
		engineId: string;
		memberId: string;
		assignmentId: string;
		goal: string;
		origin: string;
		kind: SentinelSwarmLocalBoardItemKind;
		key: string;
	}): { board: SentinelSwarmLocalBoard; changed: boolean } {
		return this.inTransaction(() => {
			const { board } = this.ensureLocalBoard(input);
			const result = removeLocalBoardItemOnBoard(board, { kind: input.kind, key: input.key });
			if (result.changed) {
				this.consumeLocalBoardForkSnapshot(input.engineId, input.memberId);
				this.saveLocalBoard(result.board);
			}
			return result;
		});
	}

	/** Close an intent and record its resulting fact atomically (one revision bump). */
	concludeLocalBoardIntent(input: {
		engineId: string;
		memberId: string;
		assignmentId: string;
		goal: string;
		origin: string;
		intentKey: string;
		factKey?: string;
		content: string;
		source?: LocalBoardItemSource;
	}): SentinelSwarmLocalBoard {
		return this.inTransaction(() => {
			const initial = this.ensureLocalBoard(input).board;
			const now = Date.now();
			const next = concludeLocalBoardIntentOnBoard(
				initial,
				{
					intentKey: input.intentKey,
					factKey: input.factKey,
					content: input.content,
					...(input.source !== undefined ? { source: input.source } : {}),
				},
				now,
			);
			this.consumeLocalBoardForkSnapshot(input.engineId, input.memberId);
			this.saveLocalBoard(next);
			return next;
		});
	}

	clearLocalBoard(input: {
		engineId: string;
		memberId: string;
		assignmentId: string;
		goal: string;
		origin: string;
		kind?: SentinelSwarmLocalBoardItemKind;
	}): SentinelSwarmLocalBoard {
		return this.inTransaction(() => {
			const { board } = this.ensureLocalBoard(input);
			const next = clearLocalBoardOnBoard(board, input.kind);
			this.consumeLocalBoardForkSnapshot(input.engineId, input.memberId);
			this.saveLocalBoard(next);
			return next;
		});
	}

	setLocalBoardGoal(input: {
		engineId: string;
		memberId: string;
		assignmentId: string;
		goal: string;
		origin: string;
		nextGoal: string;
	}): SentinelSwarmLocalBoard {
		return this.inTransaction(() => {
			const { board } = this.ensureLocalBoard(input);
			const goal = normalizeLocalBoardGoal(input.nextGoal);
			const now = Date.now();
			const next: SentinelSwarmLocalBoard = {
				...board,
				goal,
				revision: board.revision + 1,
				updatedAt: now,
			};
			this.consumeLocalBoardForkSnapshot(input.engineId, input.memberId);
			this.saveLocalBoard(next);
			return next;
		});
	}

	/**
	 * Copy an assignment board from one member to a new owner when the new
	 * owner has no non-empty board for that assignment yet. The source row is
	 * kept for audit.
	 */
	copyLocalBoardForAssignment(input: {
		engineId: string;
		fromMemberId: string;
		toMemberId: string;
		assignmentId: string;
		origin: string;
		goal?: string;
	}): SentinelSwarmLocalBoard | undefined {
		if (input.fromMemberId === input.toMemberId) return undefined;
		return this.inTransaction(() => {
			const source = this.getLocalBoard(input.engineId, input.fromMemberId, input.assignmentId);
			if (!source) return undefined;
			const existing = this.getLocalBoard(input.engineId, input.toMemberId, input.assignmentId);
			const existingEmpty =
				!existing ||
				(existing.facts.length === 0 &&
					existing.intents.length === 0 &&
					existing.deadEnds.length === 0 &&
					existing.hints.length === 0);
			if (!existingEmpty) return existing;
			const now = Date.now();
			const origin = `${input.origin}；transfer 继承自 ${input.fromMemberId}（独立副本）`.slice(
				0,
				LOCAL_BOARD_MAX_ORIGIN_CHARS,
			);
			const cloned: SentinelSwarmLocalBoard = {
				...source,
				memberId: input.toMemberId,
				goal: (input.goal?.trim() || existing?.goal || source.goal).slice(0, LOCAL_BOARD_MAX_GOAL_CHARS),
				origin,
				facts: source.facts.map((item) => cloneLocalBoardItem(item, { source: "fork" })),
				intents: source.intents.map((item) => cloneLocalBoardItem(item, { source: "fork" })),
				deadEnds: source.deadEnds.map((item) => cloneLocalBoardItem(item, { source: "fork" })),
				hints: source.hints.map((item) => cloneLocalBoardItem(item, { source: "fork" })),
				revision: (existing?.revision ?? source.revision) + 1,
				createdAt: existing?.createdAt ?? now,
				updatedAt: now,
			};
			this.insertLocalBoardRow(cloned);
			return cloned;
		});
	}

	// --- Execution events & legacy task reads --------------------------------

	getTask(id: string): SentinelEngineTask | undefined {
		const row = this.db.prepare("SELECT * FROM engine_tasks WHERE id = ?").get(id) as unknown as TaskRow | undefined;
		return row ? taskFromRow(row) : undefined;
	}

	/** Append one event to an owner (engine id, member id, or legacy task id). */
	appendEvent(ownerId: string, event: SentinelEngineEvent): void {
		let payload = JSON.stringify(event);
		if (payload.length > MAX_EVENT_BYTES) {
			payload = JSON.stringify({ ...event, text: undefined, output: truncate(event.output), truncated: true });
		}
		this.db
			.prepare("INSERT OR REPLACE INTO engine_events (owner_id, seq, kind, at, payload) VALUES (?, ?, ?, ?, ?)")
			.run(ownerId, event.seq, event.kind, event.at, payload);
	}

	listEvents(ownerId: string): SentinelEngineEvent[] {
		const rows = this.db
			.prepare("SELECT payload FROM engine_events WHERE owner_id = ? ORDER BY seq ASC")
			.all(ownerId) as unknown as { payload: string }[];
		const events: SentinelEngineEvent[] = [];
		for (const row of rows) {
			try {
				events.push(JSON.parse(row.payload) as SentinelEngineEvent);
			} catch {
				// A corrupt row must not hide the rest of the log.
			}
		}
		return events;
	}

	/**
	 * Process-restart cleanup:
	 * - Legacy running/queued tasks become paused.
	 * - Swarm `working` members return to `waiting` with `state_reason = 'paused'`.
	 * - Swarm `delivered` (un-acked) deliveries revert to `pending` so resuming
	 *   the Swarm never drops a notification that was interrupted mid-turn.
	 */
	interruptRunning(): number {
		return this.inTransaction(() => {
			const now = Date.now();
			const legacy = this.db
				.prepare(
					"UPDATE engine_tasks SET status = 'paused', ended_at = ?, auto_resume = 0 WHERE status IN ('running', 'queued')",
				)
				.run(now);
			const members = this.db
				.prepare(
					"UPDATE swarm_members SET status = 'waiting', state_reason = 'paused', state_detail = '服务重启中断', resume_kind = 'restart', updated_at = ? WHERE status = 'working'",
				)
				.run(now);
			this.db
				.prepare("UPDATE swarm_deliveries SET status = 'pending', delivered_at = NULL WHERE status = 'delivered'")
				.run();
			return Number(legacy.changes ?? 0) + Number(members.changes ?? 0);
		});
	}

	close(): void {
		this.db.close();
	}
}

function engineFromRow(
	row: EngineRow,
	architecture: SentinelEngineArchitecture,
	tasks: SentinelEngineTask[],
	members: SentinelSwarmMember[],
	objects: SentinelSwarmObject[],
	assignments: SentinelSwarmAssignment[],
	artifacts: SentinelSwarmArtifact[],
	reviews: SentinelSwarmReview[],
	postCount: number,
	hives: SentinelSwarmHive[],
): SentinelEngine {
	return {
		reportTemplate: row.report_template ? (JSON.parse(row.report_template) as AnyReportTemplateSnapshot) : null,
		id: row.id,
		architecture,
		kind: row.kind === "team" ? "team" : "engagement",
		brief: row.brief ?? null,
		goal: row.goal ? normalizeTeamGoal(parseJson(row.goal, null)) : null,
		submissionSource: row.submission_source ?? undefined,
		projectId: row.project_id,
		projectName: row.project_name,
		name: row.name,
		groupId: row.group_id ?? null,
		groupSeq: row.group_seq ?? null,
		status: row.status as SentinelEngineStatus,
		pauseNote: row.pause_note,
		targets: parseJson(row.targets, []) as SentinelEngineTarget[],
		doctrines: parseJson(row.doctrines, []) as string[],
		presetIds: parseJson(row.preset_ids, []) as string[],
		presetOptional: row.preset_optional !== 0,
		verifiersEnabled: row.verifiers_enabled !== 0,
		limits: parseJson(row.limits, null) as unknown as SentinelEngineLimits,
		gateMode: gateModeFromRow(row.gate_mode),
		capabilities: capabilitiesFromRow(row.capabilities),
		createdAt: row.created_at,
		startedAt: row.started_at,
		endedAt: row.ended_at,
		schedule: scheduleFromRow(row.schedule),
		report: row.report,
		reportVersions: [],
		reproduction: row.reproduction ? parseCodeReproductionResult(parseJson(row.reproduction, null)) : null,
		members,
		hives,
		objects,
		assignments,
		artifacts,
		reviews,
		postCount,
		tasks,
	};
}

function groupFromRow(row: GroupRow): SentinelEngineGroup {
	const status: SentinelEngineGroupStatus =
		row.status === "active" || row.status === "completed" || row.status === "stopped" ? row.status : "paused";
	return {
		id: row.id,
		projectId: row.project_id,
		projectName: row.project_name,
		name: row.name,
		kind: row.kind === "team" ? "team" : "engagement",
		concurrency: row.concurrency,
		status,
		pauseNote: row.pause_note,
		createdAt: row.created_at,
		startedAt: row.started_at,
		endedAt: row.ended_at,
	};
}

export function hiveFromRow(row: HiveRow): SentinelSwarmHive {
	const status: SentinelSwarmHiveStatus = row.status === "closed" ? "closed" : "open";
	return {
		id: row.id,
		engineId: row.engine_id,
		seq: row.seq,
		name: row.name,
		handle: row.handle,
		description: row.description,
		status,
		goal: row.goal ? normalizeTeamGoal(parseJson(row.goal, null)) : null,
		closedAt: row.closed_at,
		closeNote: row.close_note,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

function taskFromRow(row: TaskRow): SentinelEngineTask {
	return {
		id: row.id,
		engineId: row.engine_id,
		title: row.title,
		objective: row.objective,
		target: row.target,
		workspace: row.workspace,
		status: row.status as SentinelEngineTaskStatus,
		attempt: row.attempt,
		roundLimit: row.round_limit,
		criteria: parseJson(row.criteria, []) as string[],
		presetId: row.preset_id,
		presetName: row.preset_name,
		pendingContinue: continueFromRow(row.pending_continue),
		sessionId: row.session_id,
		startedAt: row.started_at,
		endedAt: row.ended_at,
		summary: row.summary,
		error: row.error,
		usage: row.usage ? (parseJson(row.usage, null) as unknown as SentinelGoalUsage | null) : null,
		vulns: row.vulns,
		autoResume: row.auto_resume === 1,
	};
}

function memberFromRow(row: MemberRow): SentinelSwarmMember {
	return {
		id: row.id,
		engineId: row.engine_id,
		hiveId: row.hive_id ?? null,
		role: row.role as SentinelSwarmMemberRole,
		name: row.name,
		handle: row.handle,
		groupName: row.group_name,
		presetId: row.preset_id,
		presetName: row.preset_name,
		workspace: row.workspace,
		sessionId: row.session_id,
		status: row.status as SentinelSwarmMemberStatus,
		stateReason: row.state_reason as SentinelSwarmMemberStateReason,
		stateDetail: row.state_detail,
		lastPostSeq: row.last_post_seq,
		usage: row.usage ? (parseJson(row.usage, null) as unknown as SentinelGoalUsage | null) : null,
		vulns: row.vulns,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		removedAt: row.removed_at,
	};
}

function postFromRow(row: PostRow): SentinelSwarmPost {
	return {
		id: row.id,
		engineId: row.engine_id,
		hiveId: row.hive_id ?? null,
		seq: row.seq,
		authorMemberId: row.author_member_id,
		authorName: row.author_name,
		authorRole: row.author_role as SentinelSwarmAuthorRole,
		kind: row.kind as SentinelSwarmPostKind,
		mentions: parseJson(row.mentions, []) as SentinelSwarmMention[],
		body: row.body,
		evidenceRefs: parseJson(row.evidence_refs, []) as SentinelSwarmEvidenceRef[],
		assignmentId: row.assignment_id,
		artifactId: row.artifact_id,
		reviewId: row.review_id,
		createdAt: row.created_at,
	};
}

function deliveryFromRow(row: DeliveryRow): SentinelSwarmDelivery {
	return {
		id: row.id,
		engineId: row.engine_id,
		postId: row.post_id,
		postSeq: row.post_seq,
		recipientMemberId: row.recipient_member_id,
		status: row.status as SentinelSwarmDeliveryStatus,
		createdAt: row.created_at,
		deliveredAt: row.delivered_at,
		ackedAt: row.acked_at,
	};
}

function objectFromRow(row: ObjectRow): SentinelSwarmObject {
	return {
		id: row.id,
		engineId: row.engine_id,
		hiveId: row.hive_id ?? null,
		kind: row.kind || "general",
		label: row.label,
		ref: row.ref,
		note: row.note,
		assetId: row.asset_id,
		source: row.source as SentinelSwarmObjectSource,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

function assignmentFromRow(row: AssignmentRow): SentinelSwarmAssignment {
	return {
		id: row.id,
		engineId: row.engine_id,
		hiveId: row.hive_id ?? null,
		seq: row.seq,
		title: row.title,
		objective: row.objective,
		target: row.target,
		objectId: row.object_id,
		kind: row.kind || "general",
		ownerMemberId: row.owner_member_id,
		ownerName: row.owner_name,
		verifierMemberId: row.verifier_member_id,
		verifierName: row.verifier_name,
		scopeRules: row.scope_rules,
		criteria: parseJson(row.criteria, []) as string[],
		requiresReview: row.requires_review !== 0,
		parallelIntents: row.parallel_intents === 1,
		sourceArtifactId: row.source_artifact_id,
		sourceReviewId: row.source_review_id,
		status: row.status as SentinelSwarmAssignmentStatus,
		latestArtifactId: row.latest_artifact_id,
		latestReviewId: row.latest_review_id,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

function artifactFromRow(row: ArtifactRow): SentinelSwarmArtifact {
	return {
		id: row.id,
		engineId: row.engine_id,
		hiveId: row.hive_id ?? null,
		assignmentId: row.assignment_id,
		version: row.version,
		kind: normalizeSwarmArtifactKind(row.kind),
		authorMemberId: row.author_member_id,
		authorName: row.author_name,
		summary: row.summary,
		conclusion: row.conclusion,
		evidenceRefs: parseJson(row.evidence_refs, []) as SentinelSwarmEvidenceRef[],
		status: row.status as SentinelSwarmArtifactStatus,
		createdAt: row.created_at,
	};
}

function reviewFromRow(row: ReviewRow): SentinelSwarmReview {
	return {
		id: row.id,
		engineId: row.engine_id,
		hiveId: row.hive_id ?? null,
		assignmentId: row.assignment_id,
		artifactId: row.artifact_id,
		artifactVersion: row.artifact_version,
		verifierMemberId: row.verifier_member_id,
		verifierName: row.verifier_name,
		verdict: row.verdict as SentinelSwarmReviewVerdict,
		summary: row.summary,
		issues: parseJson(row.issues, []) as string[],
		checkedEvidence: parseJson(row.checked_evidence, []) as SentinelSwarmEvidenceRef[],
		createdAt: row.created_at,
	};
}

function lockFromRow(row: LockRow): SentinelSwarmResourceLock {
	return {
		engineId: row.engine_id,
		hiveId: row.hive_id ?? null,
		resourceKey: row.resource_key,
		ownerMemberId: row.owner_member_id,
		ownerName: row.owner_name,
		assignmentId: row.assignment_id,
		acquiredAt: row.acquired_at,
	};
}

function localBoardFromRow(row: LocalBoardRow): SentinelSwarmLocalBoard {
	return {
		engineId: row.engine_id,
		memberId: row.member_id,
		assignmentId: row.assignment_id,
		goal: row.goal ?? "",
		origin: row.origin ?? "",
		facts: normalizeStoredLocalBoardItems("fact", parseJson<SentinelSwarmLocalBoardItem[]>(row.facts, [])),
		intents: normalizeStoredLocalBoardItems("intent", parseJson<SentinelSwarmLocalBoardItem[]>(row.intents, [])),
		deadEnds: normalizeStoredLocalBoardItems("dead_end", parseJson<SentinelSwarmLocalBoardItem[]>(row.dead_ends, [])),
		hints: normalizeStoredLocalBoardItems("hint", parseJson<SentinelSwarmLocalBoardItem[]>(row.hints, [])),
		revision: Number(row.revision ?? 1),
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

/** Whether a value from the wire names a gate an engine can have. */
export function isEngineGateMode(value: unknown): value is SentinelEngineGateMode {
	return value === "auto" || value === "ai" || value === "rule-block" || value === "rule-ai";
}

function gateModeFromRow(raw: unknown): SentinelEngineGateMode {
	if (isEngineGateMode(raw)) return raw;
	if (raw === "rule") return "rule-ai";
	return "auto";
}

/**
 * Process-wide default for `capabilities.localBoard` at engine creation time.
 * `0`/`false`/`off` turn the private local blackboard off; anything else,
 * including unset, leaves it on. Existing rows are never re-read through this.
 */
export function localBoardEnvDefault(): boolean {
	const raw = process.env.SENTINEL_SWARM_LOCAL_BOARD?.trim().toLowerCase();
	return !(raw === "0" || raw === "false" || raw === "off");
}

export function normalizeCapabilities(
	value: Partial<SentinelEngineCapabilities> | null | undefined,
	options: { localBoardDefault?: boolean } = {},
): SentinelEngineCapabilities {
	return {
		droid: value?.droid === true,
		ios: value?.ios === true,
		credentials: value?.credentials === true,
		localBoard: typeof value?.localBoard === "boolean" ? value.localBoard : (options.localBoardDefault ?? true),
		hives: value?.hives === true,
	};
}

function capabilitiesFromRow(raw: string | null): SentinelEngineCapabilities {
	if (!raw) return normalizeCapabilities(null);
	return normalizeCapabilities(parseJson<Partial<SentinelEngineCapabilities> | null>(raw, null));
}

function scheduleFromRow(raw: string | null): SentinelEngineSchedule | null {
	if (!raw) return null;
	const value = parseJson<Partial<SentinelEngineSchedule> | null>(raw, null);
	if (!value || typeof value.startAt !== "number" || typeof value.timezone !== "string") return null;
	const phase = value.phase;
	if (phase !== "waiting_start" && phase !== "running" && phase !== "paused" && phase !== "finished") return null;
	return {
		timezone: value.timezone,
		startAt: value.startAt,
		pauseAt: typeof value.pauseAt === "number" ? value.pauseAt : null,
		resumeAt: typeof value.resumeAt === "number" ? value.resumeAt : null,
		deadlineAt: typeof value.deadlineAt === "number" ? value.deadlineAt : null,
		repeatDaily: value.repeatDaily === true,
		phase,
		applied: Array.isArray(value.applied)
			? value.applied.filter(
					(action): action is SentinelEngineSchedule["applied"][number] =>
						action === "start" || action === "pause" || action === "resume" || action === "deadline",
				)
			: [],
		finishedReason:
			value.finishedReason === "completed" ||
			value.finishedReason === "deadline" ||
			value.finishedReason === "manual" ||
			value.finishedReason === "canceled" ||
			value.finishedReason === "start_failed" ||
			value.finishedReason === "missed" ||
			value.finishedReason === "restart"
				? value.finishedReason
				: null,
		finishedAt: typeof value.finishedAt === "number" ? value.finishedAt : null,
	};
}

function parseJson<T>(raw: string, fallback: T): T {
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

function normalizeRuntimeUsage(raw: string | null | undefined): SentinelGoalUsage {
	const parsed = raw ? parseJson<Partial<SentinelGoalUsage> | null>(raw, null) : null;
	if (!parsed || typeof parsed !== "object") {
		return { input: 0, output: 0, total: 0, cost: null };
	}
	return {
		input: typeof parsed.input === "number" && Number.isFinite(parsed.input) ? parsed.input : 0,
		output: typeof parsed.output === "number" && Number.isFinite(parsed.output) ? parsed.output : 0,
		total: typeof parsed.total === "number" && Number.isFinite(parsed.total) ? parsed.total : 0,
		cost: typeof parsed.cost === "number" && Number.isFinite(parsed.cost) ? parsed.cost : null,
	};
}

function continueFromRow(raw: string | null): SentinelEngineTaskContinue | null {
	if (!raw) return null;
	const value = parseJson<Partial<SentinelEngineTaskContinue> | null>(raw, null);
	if (!value || typeof value.instruction !== "string" || typeof value.roundLimit !== "number") return null;
	return {
		instruction: value.instruction,
		criteria: Array.isArray(value.criteria) ? value.criteria.filter((item) => typeof item === "string") : [],
		roundLimit: value.roundLimit,
		requestedAt: typeof value.requestedAt === "number" ? value.requestedAt : 0,
	};
}

function truncate(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	if (value.length <= MAX_EVENT_BYTES) return value;
	return `${value.slice(0, MAX_EVENT_BYTES)}\n…（已截断）`;
}
