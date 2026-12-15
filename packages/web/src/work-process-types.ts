/**
 * What a work link was reconstructed from. `engine` is no longer produced: an
 * engineering run shows its blackboard and mention graph instead. The value
 * stays in the union so graphs saved before that are still recognized, left on
 * disk, and never scheduled again.
 */
export type WorkProcessKind = "session" | "engine";
export type WorkNodeStatus = "unknown" | "running" | "done" | "failed" | "blocked" | "abandoned";
export type WorkEdgeKind = "contains" | "dispatch" | "sequence" | "dependency" | "pivot" | "merge";

export interface WorkProcessRef {
	projectId: string;
	kind: WorkProcessKind;
	id: string;
}

export interface WorkProcessSource extends WorkProcessRef {
	title: string;
	projectName: string;
	updatedAt: number;
	active: boolean;
}

export interface WorkEvidence {
	id: string;
	ownerId: string;
	at: number;
	kind: "user" | "assistant" | "instruction" | "tool_start" | "tool_end" | "status";
	text: string;
	toolCallId?: string;
	toolName?: string;
	status?: "running" | "ok" | "error";
	/** The original session entry or engineering event; never a model-produced locator. */
	entryId: string;
	truncated: boolean;
}

export interface WorkNode {
	id: string;
	ownerId: string;
	parentId: string | null;
	kind: "root" | "agent" | "task" | "goal" | "step";
	title: string;
	intent: string;
	intentBasis: "explicit" | "inferred" | "unknown";
	/** Exact, verified wording retained for subsequent updates of an explicit intent. */
	intentQuote?: { evidenceId: string; text: string };
	status: WorkNodeStatus;
	actions: string[];
	outcomes: string[];
	evidenceIds: string[];
	confidence: number | null;
	startedAt: number;
	updatedAt: number;
	revision: number;
}

export interface WorkEdge {
	id: string;
	from: string;
	to: string;
	kind: WorkEdgeKind;
	basis: "recorded" | "inferred";
	reason: string;
	evidenceIds: string[];
}

export interface WorkProcess extends WorkProcessSource {
	enabled: boolean;
	running: boolean;
	error: string | null;
	/** Persisted retry schedule, including history-only runs, cleared by pause or success. */
	retry?: { attempt: number; at: number; once: boolean } | null;
	nodes: WorkNode[];
	edges: WorkEdge[];
	evidence: WorkEvidence[];
	/** Fingerprints of consumed records, keyed by immutable evidence id. */
	consumed: Record<string, string>;
	pending: number;
	/** Learned after output truncation; persisted so retries do not repeat an oversized batch. */
	batchSize?: number;
	compactAnalysis?: boolean;
	revision: number;
	model: string | null;
	usage: { input: number; output: number; total: number };
	lastAnalyzedAt: number | null;
}

export interface WorkProcessItem extends WorkProcessSource {
	enabled: boolean;
	state: "off" | "paused" | "analyzing" | "watching" | "retrying" | "error";
	nodeCount: number;
	pending: number;
	intent: string;
}

export interface WorkLane {
	ownerId: string;
	parentId: string;
	evidence: WorkEvidence[];
}

export interface WorkSourceSnapshot {
	source: WorkProcessSource;
	nodes: WorkNode[];
	edges: WorkEdge[];
	lanes: WorkLane[];
}

export interface WorkRevision {
	revision: number;
	at: number;
	nodes: WorkNode[];
	edges: WorkEdge[];
}

/** What ended one attempt to analyze a batch. Only `success` moves the graph. */
export type WorkAttemptOutcome = "success" | "refused" | "truncated" | "timeout" | "aborted" | "error";

/**
 * One attempt to analyze a batch, kept so a failure can still be diagnosed
 * after the link's own `error` field has been overwritten by the next one.
 */
export interface WorkAttempt {
	at: number;
	outcome: WorkAttemptOutcome;
	/** The reason verbatim; null only when the attempt succeeded. */
	error: string | null;
	model: string | null;
	/** Records asked for in this attempt, after any shrinking. */
	batchSize: number;
	/** Whether the attempt used the compact output format. */
	compact: boolean;
	durationMs: number;
	/** Records still unanalyzed when the attempt started. */
	pending: number;
	/** The revision this attempt produced, or the one in force when it started. */
	revision: number;
	usage: { input: number; output: number; total: number };
}
