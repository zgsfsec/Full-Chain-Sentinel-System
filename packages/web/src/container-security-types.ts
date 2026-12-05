/**
 * Shared types for the per-project container security watch.
 *
 * The collector writes raw process and file samples into a project directory, and
 * the reconciliation engine turns each sample into process verdicts and alerts.
 */
import type {
	ProcessEvidence,
	ProcessStatus,
	Reason,
	RuleId,
	Severity,
	SocketEntry,
	Source,
} from "./container-security-reconcile.ts";

export const CONTAINER_SECURITY_RULES: readonly RuleId[] = [
	"payload_unexplained",
	"strict_tool_child",
	"disguise",
	"unknown_origin",
	"survived_command",
	"untrusted_code",
	"gray_child",
	"persistence_change",
	"core_binary_replaced",
	"work_file_change",
	"out_of_scope",
];

export interface ContainerSecurityAllowlist {
	/** Container paths of executables; a path ending in "/" covers a directory. */
	executables: string[];
	/** Allowed remote IP addresses or CIDR blocks. */
	addresses: string[];
	/** Allowed remote domains (exact or suffix match). */
	domains: string[];
}

export interface ContainerSecurityConfig {
	/** Manual per-project opt-in; disabled by default. */
	enabled: boolean;
	/** Seconds between full process samples (5–86400). */
	intervalSeconds: number;
	/** Seconds between slow file/persistence scans (30–604800). */
	slowIntervalSeconds: number;
	/** Rule IDs temporarily silenced for this project. */
	disabledRules: RuleId[];
	/** Operator-approved executables, addresses and domains. */
	allowlist: ContainerSecurityAllowlist;
	/** Additional IP/CIDR/host entries considered inside this project's target scope. */
	scopeAddresses: string[];
	/** AI judgment of the processes the rules cannot explain. On by default; it needs a model behind the `guard` role. */
	aiEnabled: boolean;
	/** End a process without asking when the AI is sure enough it is a hackback implant. */
	aiAutoKill: boolean;
	/** AI confidence from which an alert becomes high and is pushed. 0.05–1. */
	aiAlertThreshold: number;
	/** AI confidence from which a process is ended automatically. 0.05–1. */
	aiKillThreshold: number;
	/** Seconds between AI inspections of the whole process tree; 0 turns them off. 0 or 60–86400. */
	aiInspectionSeconds: number;
}

export type ContainerSecurityWatchState = "disabled" | "stopped" | "starting" | "running" | "error";

export type ContainerSecurityAiTrigger = "finding" | "alert" | "manual" | "inspection";
export type ContainerSecurityAiKind = "benign" | "suspicious" | "hackback";

/** What the guard model (the model library's `guard` role) concluded about one process. */
export interface ContainerSecurityAiVerdict {
	/** The class the model chose. */
	label: "expected" | "noise" | "suspicious" | "hackback";
	/** How sure the model is that the process is an implant, everything considered: who started it and what it connects to. 0–1. */
	hackback: number;
	/** How sure it is that the behaviour alone is an implant, whoever started the process. 0–1. */
	behaviour: number;
	/** The smaller of `hackback` and `behaviour`: both have to agree. 0–1. */
	score: number;
	/** `hackback` once `score` reaches the project's alert threshold, else `suspicious`, else `benign`. */
	kind: ContainerSecurityAiKind;
	at: number;
	trigger: ContainerSecurityAiTrigger;
	/** Why the model concluded so, in a sentence. Empty when it gave none. */
	reason: string;
	/** What the operator should do about it, in a sentence; only when the verdict is not benign. */
	advice?: string;
	/**
	 * Why the console left the process running though the verdict is a hackback.
	 * - `disabled`: the project turned automatic response off.
	 * - `below_threshold`: the score did not reach the project's kill threshold.
	 * - `console_named`: a console command names the process; the operator's own tool may be doing its job.
	 * - `console_owned`: the console's own traffic watchdog started it.
	 * - `allowlisted`: the operator allowlisted its executable.
	 * - `terminal`: a person started it in the web terminal.
	 * - `manual`: the verdict came from a manual analysis, which never acts.
	 * - `not_running`: the process already left.
	 * - `uncorroborated`: nothing but the model's word points at it.
	 */
	held?:
		| "disabled"
		| "below_threshold"
		| "console_named"
		| "console_owned"
		| "allowlisted"
		| "terminal"
		| "manual"
		| "not_running"
		| "uncorroborated";
}

/** The console ending a process on a verdict, without the operator asking. */
export interface ContainerSecurityAiAction {
	at: number;
	/** Container PIDs of the processes that were signalled. */
	killed: number[];
	error?: string;
}

export type ContainerSecurityInspectionState = "clean" | "suspect" | "error";

/** What one AI inspection of the process tree found. */
export interface ContainerSecurityInspection {
	at: number;
	state: ContainerSecurityInspectionState;
	/** Live processes the screen scored. */
	screened: number;
	/** Processes the screen flagged that were then judged in full. */
	judged: number;
	/** Screen scores of the flagged processes, highest first. */
	candidates: { key: string; score: number }[];
	/** Keys of the processes judged a hackback implant. */
	hackbacks: string[];
	/** Keys of the processes judged suspicious but not an implant. */
	suspects: string[];
	error?: string;
}

/** What started an inspection: the interval being due, or the operator asking for one. */
export type ContainerSecurityInspectionTrigger = "scheduled" | "manual";

/** One process an inspection judged in full, as the inspection log keeps it. */
export interface ContainerSecurityInspectionFinding {
	/** The process key, `<hostPid>:<start>`, as the process list gives it. */
	key: string;
	/** Its PID inside the container when it was judged. */
	pid: number;
	/** Its command line when it was judged. */
	command: string;
	/** The verdict as the alert carries it, with what held the response back; the model's own when no alert does. */
	verdict: ContainerSecurityAiVerdict;
	/** The alert the verdict is on: one raised for it, or one that was open for the process. Null for a benign verdict, or when an acknowledged alert already says the same. */
	alertId: string | null;
	/** The console ending the process on that alert, if it did. */
	action?: ContainerSecurityAiAction;
}

/** One finished AI inspection, as the log keeps it. */
export interface ContainerSecurityInspectionLogEntry {
	/** When the inspection started. */
	at: number;
	trigger: ContainerSecurityInspectionTrigger;
	state: ContainerSecurityInspectionState;
	/** Live processes the screen scored. */
	screened: number;
	/** Processes the screen flagged that were then judged in full. */
	judged: number;
	/** How long the inspection took. */
	durationMs: number;
	/** The guard model that made it, as the status names it. */
	model: string;
	/** The processes judged in full, the worst first: implants, then suspects, then the rest. */
	findings: ContainerSecurityInspectionFinding[];
	error?: string;
}

/** The finished inspections of a project, newest first. */
export interface ContainerSecurityInspectionList {
	projectId: string;
	inspections: ContainerSecurityInspectionLogEntry[];
}

export interface ContainerSecurityAiStatus {
	/** A model resolves behind the model library's `guard` role. */
	configured: boolean;
	/** AI judgment is on for this project. */
	enabled: boolean;
	/** The guard model as the page names it: its entry and model, or that it follows the main model. Empty when none resolves. */
	model: string;
	/** Alerts waiting for the model. */
	pending: number;
	lastError: string | null;
	/** After the model failed, judgments wait until this time. */
	pausedUntil: number | null;
}

export interface ContainerSecurityJudgeInput {
	projectId: string;
	/** An alert to judge again. */
	alertId?: string;
	/** Or a live process, by the identity the process list gives. */
	hostPid?: number;
	start?: number;
}

export interface ContainerSecurityJudgeResult {
	ok: boolean;
	/** The process key the verdict is about; null when there was nothing to judge. */
	key: string | null;
	verdict?: ContainerSecurityAiVerdict;
	error?: string;
	alerts: ContainerSecurityAlert[];
}

export interface ContainerSecuritySensorStatus {
	state: string;
	at: number;
	fastTickMs: number;
	lastSampleAt: number;
	nextSampleAt: number;
	lastTrigger: string | null;
	processes: number;
	listing: string;
	/** Processes of the last sample whose environment the collector was not allowed to read. Without it a console command cannot be recognised, so the watch reports an error. */
	unreadable: number;
	error: string;
}

export interface ContainerSecurityProcessSnapshot {
	key: string;
	hostPid: number;
	start: number;
	pid: number;
	comm: string;
	argv: string[];
	exe: string | null;
	alive: boolean;
}

export interface ContainerSecurityAlert {
	id: string;
	projectId: string;
	rule: RuleId;
	severity: Severity;
	push: boolean;
	subject: string;
	subjectText: string;
	processes: ContainerSecurityProcessSnapshot[];
	reasons: Reason[];
	connections: string[];
	at: number;
	acknowledged: boolean;
	acknowledgedAt: number | null;
	/** True once a push notification for this alert reached an enabled channel. */
	notified: boolean;
	evidence?: Record<string, ProcessEvidence>;
	ai?: ContainerSecurityAiVerdict;
	/** Set when the model could not be asked; the verdict is missing, not negative. */
	aiError?: string;
	aiAction?: ContainerSecurityAiAction;
}

export interface ContainerSecurityProcessItem {
	key: string;
	hostPid: number;
	start: number;
	pid: number;
	ppidHost: number;
	comm: string;
	argv: string[];
	exe: string | null;
	exeDeleted: boolean;
	cwd: string | null;
	uid: number | null;
	firstSeenAt: number;
	state: string | null;
	sockets: SocketEntry[];
	status: ProcessStatus;
	rule: RuleId | null;
	root: string;
	source: Source;
	originId: string | null;
	namedBy: string | null;
	reasons: Reason[];
	/** The latest AI verdict on this process. */
	ai?: ContainerSecurityAiVerdict;
}

export interface ContainerSecurityStatus {
	projectId: string;
	config: ContainerSecurityConfig;
	state: ContainerSecurityWatchState;
	detail: string;
	sensor: ContainerSecuritySensorStatus | null;
	sampledAt: number | null;
	processCount: number;
	unacknowledgedAlerts: number;
	highAlerts: number;
	lastError: string | null;
	ai: ContainerSecurityAiStatus;
	/** The last AI inspection of the process tree that finished; null until one did. */
	inspection: ContainerSecurityInspection | null;
	/** An inspection is running now. It asks the model several times, so it can take a minute; the page polls for its result. */
	inspectionRunning: boolean;
}

export interface ContainerSecurityProcessList {
	projectId: string;
	sampledAt: number | null;
	listeners: { proto: string; local: string }[];
	processes: ContainerSecurityProcessItem[];
	/** Evidence collected so far, by process key (`"<hostPid>:<start>"`). */
	evidence: Record<string, ProcessEvidence>;
}

export interface ContainerSecurityAlertList {
	projectId: string;
	alerts: ContainerSecurityAlert[];
}

export interface ContainerSecurityControlResult {
	ok: boolean;
	sampledAt?: number;
	error?: string;
}

export type ContainerSecurityConfigInput = { projectId: string } & Partial<ContainerSecurityConfig>;
