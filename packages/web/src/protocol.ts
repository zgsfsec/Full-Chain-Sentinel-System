/** Wire protocol shared by the Full Chain Sentinel web console server and browser client. */

import type { Api, Model, ModelThinkingLevel, ThinkingLevelMap } from "@earendil-works/pi-ai";
import type {
	AgentSessionEvent,
	ImageContent,
	SessionStats,
	SessionTreeNode,
	ThinkingLevel,
} from "@earendil-works/pi-coding-agent";
import type { CodeReproductionResult } from "./code-reproduction.ts";
import type { CodeVulnTag } from "./code-vuln-tags.ts";
import type { DroidDevice, DroidToken } from "./droid.ts";
import type { UiLanguage } from "./i18n-messages.ts";
import type { IosDevice, IosToken } from "./ios.ts";
import type { SentinelNotifyConfig, SentinelNotifyStatus, SentinelNotifyTarget } from "./notify-types.ts";
import type { SentinelPermissionPreset, SentinelPermissionSet, SentinelPermissionsConfig } from "./permissions.ts";
import type { SentinelPluginManifest } from "./plugin-manifest.ts";
import type { ProjectEgressIp } from "./project-egress-types.ts";
import type { ProjectStorageUsage } from "./project-storage-types.ts";
import type { AnyReportTemplateSnapshot, ReportTemplateKind } from "./report-types.ts";
import type { SentinelSessionListEntry, SentinelSessionStatus } from "./session-status.ts";

/**
 * Who decides whether a bash command may run.
 *
 * `review` asks the operator, `ai` asks the gatekeeper model, `auto` runs it.
 * `ai` is not a weaker `auto`: a judgment that fails is allowed through (so a
 * dead endpoint cannot stall an unattended run), but a missing endpoint refuses
 * the mode outright rather than silently degrading.
 *
 * The three rule modes run a command unless it matches one of the
 * dangerous-command rules (see `SentinelCommandRules`). A match is then blocked
 * (`rule-block`), sent to the gatekeeper model (`rule-ai`) or put to the
 * operator (`rule-ask`). The rules say what is dangerous; the mode says what
 * happens to it.
 */
export type SentinelRuleMode = "rule-block" | "rule-ai" | "rule-ask";

export type SentinelMode = "review" | "ai" | "auto" | SentinelRuleMode;

/** Usage retained across sessions, projects and service restarts. */
export type SentinelUsageTotals = Pick<SessionStats, "tokens" | "cost">;

export type SentinelStats = SessionStats & { cumulative: SentinelUsageTotals };

/** The modes a session may carry; the order the console lists them in. */
export const SENTINEL_MODES: readonly SentinelMode[] = ["review", "ai", "auto", "rule-block", "rule-ai", "rule-ask"];

/** The three rule modes, in the order the console offers them. */
export const SENTINEL_RULE_MODES: readonly SentinelRuleMode[] = ["rule-block", "rule-ai", "rule-ask"];

/** Lifecycle of a persistent goal. Only the model ends one successfully. */
export type SentinelGoalStatus = "active" | "paused" | "blocked" | "completed";

/** Why an active goal stopped. Manual covers the operator's pause and abort. */
export type SentinelGoalPauseReason = "manual" | "limit" | "no-progress" | "interrupted" | "loop-guard";

/** The initial run, or one automatic continuation. */
export type SentinelGoalRoundKind = "initial" | "continue";

/** How a round ended, for the timeline. */
export type SentinelGoalRoundOutcome = "continued" | "completed" | "blocked" | "paused" | "aborted" | "error";

/** Token and cost counters. Cost is null when the endpoint reports no price. */
export interface SentinelGoalUsage {
	input: number;
	output: number;
	total: number;
	cost: number | null;
}

/** What the model last reported through `goal_progress`. */
export interface SentinelGoalProgress {
	done: string[];
	todo: string[];
	blockers: string[];
}

/** One acceptance criterion with the verdict given at completion. */
export interface SentinelGoalCriterionResult {
	criterion: string;
	met: boolean;
	evidence: string;
}

/** The evidence a completed goal carries. */
export interface SentinelGoalCompletion {
	summary: string;
	evidence: string[];
	/** Findings submitted to the hub during this goal, as verified by the runtime. */
	submitted: number;
	/** Required when nothing was submitted: why the run found nothing to report. */
	findingsNote: string;
	criteria: SentinelGoalCriterionResult[];
	at: number;
}

/** The blocker report that stopped a goal. */
export interface SentinelGoalBlocked {
	reason: string;
	evidence: string[];
	/** Consecutive rounds the same blocker was reported. */
	streak: number;
	at: number;
}

/** One round of a goal: the initial run, or one automatic continuation. */
export interface SentinelGoalRound {
	/** 0 is the initial run; continuations count up from 1. */
	index: number;
	kind: SentinelGoalRoundKind;
	startedAt: number;
	endedAt?: number;
	/** Tool calls the round made; zero for three rounds running trips the fuse. */
	toolCalls: number;
	usage?: SentinelGoalUsage;
	/** Closing summary: what `goal_progress` said, or the round's last prose. */
	summary?: string;
	summaryFromTool?: boolean;
	outcome?: SentinelGoalRoundOutcome;
	blockerReason?: string;
}

/**
 * One persistent goal. Stored in the session file as a state entry, so it
 * survives a reload, a compaction, and a branch switch with the session it
 * belongs to.
 */
export interface SentinelGoal {
	id: string;
	objective: string;
	/** Acceptance criteria; empty means the operator left them out. */
	criteria: string[];
	/** Automatic continuations allowed. The initial run is not counted. */
	roundLimit: number;
	roundsUsed: number;
	/** Consecutive rounds without a tool call. */
	noProgressStreak: number;
	/** Consecutive rounds reporting the same blocker. */
	blockerStreak: number;
	status: SentinelGoalStatus;
	pauseReason?: SentinelGoalPauseReason;
	pauseNote?: string;
	/** Usage when the goal started, so the bar can show what this goal cost. */
	baseline: SentinelGoalUsage;
	progress: SentinelGoalProgress;
	rounds: SentinelGoalRound[];
	lastBlocker?: string;
	/** Findings submitted to the hub while this goal ran. */
	submitted: number;
	completion?: SentinelGoalCompletion;
	blocked?: SentinelGoalBlocked;
	createdAt: number;
	startedAt: number;
	endedAt?: number;
	updatedAt: number;
}

/** A goal as the console shows it: the stored record plus live counters. */
export interface SentinelGoalView extends SentinelGoal {
	/** Main-agent usage since the goal started. */
	usage: SentinelGoalUsage;
	/** Sub-agent work of this goal. Shown for context; it does not consume rounds. */
	subagent: { runs: number; turns: number };
	/** Whether the goal's session has a run in flight right now. */
	running: boolean;
}

/** Lifecycle of a Swarm team coordinator's persistent Goal. Only the coordinator reads or changes it. */
export type SentinelTeamGoalStatus = "active" | "completed" | "blocked";

/** Why an active team Goal stopped advancing automatically. */
export type SentinelTeamGoalPauseReason = "limit" | "no-progress";

/** What the coordinator last recorded through `swarm_goal_progress`. */
export interface SentinelTeamGoalProgress {
	done: string[];
	todo: string[];
	blockers: string[];
}

/** One acceptance criterion with the verdict given when the coordinator completes the Goal. */
export interface SentinelTeamGoalCriterionResult {
	criterion: string;
	met: boolean;
	evidence: string;
}

/** The evidence a completed team Goal carries. */
export interface SentinelTeamGoalCompletion {
	summary: string;
	evidence: string[];
	criteria: SentinelTeamGoalCriterionResult[];
	at: number;
}

/** The blocker report that lets a team Goal finish without being met. */
export interface SentinelTeamGoalBlocked {
	reason: string;
	evidence: string[];
	at: number;
}

/**
 * A Swarm team coordinator's persistent Goal: one objective extracted from the
 * operator's task brief, worked across automatic continuation rounds until the
 * coordinator proves every acceptance criterion met or reports a blocker.
 */
export interface SentinelTeamGoal {
	id: string;
	/** Goal objective extracted from the team's task brief. */
	objective: string;
	/** Acceptance criteria; completion must give a verdict and evidence for each one, in order. */
	criteria: string[];
	status: SentinelTeamGoalStatus;
	/** Automatic continuation rounds used since the Goal started or the operator last resumed. */
	roundsUsed: number;
	/** Consecutive automatic rounds that made no tool call. */
	noProgressStreak: number;
	pauseReason?: SentinelTeamGoalPauseReason;
	progress: SentinelTeamGoalProgress;
	completion?: SentinelTeamGoalCompletion;
	blocked?: SentinelTeamGoalBlocked;
	createdAt: number;
	updatedAt: number;
	endedAt?: number;
}

/** USD prices per million tokens, matching pi's model schema. */
export interface SentinelModelCostRates {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

/** Best-effort prompt cache lifetime in seconds, per retention tier. */
export interface SentinelModelPromptCache {
	short?: number;
	long?: number;
}

/**
 * Extra request fields sent for one thinking level, merged into the provider payload.
 * The console edits the `off` entry; the other levels exist for hand-written files.
 */
export type SentinelRequestOverridesByThinkingLevel = Partial<Record<ModelThinkingLevel, Record<string, unknown>>>;

/**
 * What pi needs to know about a model beyond its id. Absent fields fall back to
 * pi's own defaults (128k context, 16k output, no reasoning, text only, no
 * prices, no cache lifetime). `api` defaults to OpenAI Chat Completions.
 */
export interface SentinelModelCapabilities {
	api?: string;
	contextWindow?: number;
	maxTokens?: number;
	reasoning?: boolean;
	/** New sessions use this model-specific default, stored in SDK settings. */
	defaultThinkingLevel?: ThinkingLevel;
	/** Omitted preserves advanced settings; null clears a previous model's template. */
	thinkingLevelMap?: ThinkingLevelMap | null;
	compat?: Model<Api>["compat"] | null;
	/** Omitted preserves advanced settings; null clears a previous model's fields. */
	requestOverridesByThinkingLevel?: SentinelRequestOverridesByThinkingLevel | null;
	/** Model-specific HTTP headers. Values are never returned to the browser. */
	headers?: Record<string, string> | null;
	input?: Array<"text" | "image">;
	cost?: SentinelModelCostRates;
	promptCache?: SentinelModelPromptCache;
}

/** Model endpoint configuration persisted in models.json. */
export interface SentinelModelConfig {
	baseUrl: string;
	apiKey: string;
	modelId: string;
	/** Present when the operator declared capabilities for this model. */
	capabilities?: SentinelModelCapabilities;
}

/** The jobs a model can be assigned to. */
export type SentinelModelRoleName =
	| "main"
	| "judge"
	| "reviewer"
	| "supervisor"
	| "commander"
	| "executor"
	| "verifier"
	| "monitor"
	| "guard";

/**
 * One row of the model library as the settings screen sees it. The key itself is
 * never sent to the client; `hasKey` only says whether one is stored.
 */
export interface SentinelModelEntryView {
	id: string;
	name: string;
	baseUrl: string;
	modelId: string;
	hasKey: boolean;
	/** Roles currently pointing at this entry. */
	roles: SentinelModelRoleName[];
	api: string;
	contextWindow: number | null;
	maxTokens: number | null;
	reasoning: boolean;
	defaultThinkingLevel?: ThinkingLevel;
	availableThinkingLevels?: ThinkingLevel[];
	thinkingLevelMap?: ThinkingLevelMap;
	compat?: Model<Api>["compat"];
	requestOverridesByThinkingLevel?: SentinelRequestOverridesByThinkingLevel;
	/** Names only; request-header values can contain credentials. */
	customHeaders?: string[];
	input: Array<"text" | "image">;
	cost: SentinelModelCostRates | null;
	promptCache: SentinelModelPromptCache | null;
}

/**
 * One channel (provider) in the built-in catalog. The add-model form picks a
 * channel first, then a model inside it, so the operator never needs a model id.
 */
export interface SentinelBuiltinChannel {
	provider: string;
	name: string;
	/** Protocol most models of this channel speak; a model's own value wins. */
	api: string;
	/** Primary endpoint for display; `baseUrls` holds every variant for matching. */
	baseUrl: string;
	baseUrls: string[];
	modelCount: number;
	/** Belongs to the short list of direct vendors shown above "更多渠道". */
	featured: boolean;
}

/** One built-in catalog entry offered as a capability template. */
export interface SentinelBuiltinModelDefaults {
	provider: string;
	providerName: string;
	/** Catalog id; differs from the typed id when this is an approximate match. */
	modelId: string;
	api: string;
	contextWindow: number;
	maxTokens: number;
	reasoning: boolean;
	defaultThinkingLevel: ThinkingLevel;
	availableThinkingLevels: ThinkingLevel[];
	thinkingLevelMap: ThinkingLevelMap | null;
	compat: Model<Api>["compat"] | null;
	input: Array<"text" | "image">;
	cost: SentinelModelCostRates;
	promptCache: SentinelModelPromptCache | null;
	/** No same-id entry existed; the form offers this as a choice only. */
	approximate?: true;
}

/** One built-in catalog model offered as a ready-made preset in the editor. */
export interface SentinelBuiltinModelPreset extends SentinelBuiltinModelDefaults {
	/** Catalog display name; prefills an empty name field. */
	name: string;
	/** Catalog endpoint; prefills an empty Base URL field. */
	baseUrl: string;
}

/** What a role resolves to right now, so the screen can show the effective endpoint. */
export interface SentinelResolvedModelView {
	entryId: string;
	entryName: string;
	modelId: string;
	/** True when the role resolved through 主模型 instead of its own entry. */
	followedMain: boolean;
}

/**
 * The whole model screen: the library, the role assignments (entry id, or
 * "follow-main" for judge/reviewer, or null for an unset main), and what each
 * role currently resolves to.
 */
export interface SentinelModelLibraryView {
	entries: SentinelModelEntryView[];
	roles: {
		main: string | null;
		judge: string;
		reviewer: string;
		supervisor: string;
		commander: string;
		executor: string;
		verifier: string;
		monitor: string;
		guard: string;
	};
	reviewerAuto: boolean;
	resolved: {
		main: SentinelResolvedModelView | null;
		judge: SentinelResolvedModelView | null;
		reviewer: SentinelResolvedModelView | null;
		supervisor: SentinelResolvedModelView | null;
		commander: SentinelResolvedModelView | null;
		executor: SentinelResolvedModelView | null;
		verifier: SentinelResolvedModelView | null;
		monitor: SentinelResolvedModelView | null;
		guard: SentinelResolvedModelView | null;
	};
}

export type {
	SentinelNotifyChannel,
	SentinelNotifyChannelConfig,
	SentinelNotifyConfig,
	SentinelNotifyDelivery,
	SentinelNotifyGroup,
	SentinelNotifyKind,
	SentinelNotifyKinds,
	SentinelNotifyStatus,
	SentinelNotifyTarget,
} from "./notify-types.ts";

/**
 * One mounted tool of the live session, listed on the permissions screen so the
 * operator can check what the switches actually produced.
 */
export interface SentinelToolInfo {
	name: string;
	/** Where the tool came from, e.g. "base", "extension", "sdk", "mcp". */
	source: string;
	/** Whether the model sees it right now (as opposed to codemode/deferred only). */
	active: boolean;
}

/** Result of probing an endpoint configuration without saving it. */
export interface SentinelTestResult {
	ok: boolean;
	/** Human-readable summary in Chinese for direct display. */
	message: string;
	/** Technical detail, e.g. the response body excerpt or error cause. */
	detail?: string;
}

/** What the 守门模型 concurrency test measured: several judgments sent at once. */
export interface SentinelJudgeLoadReport {
	/** Judgments sent at once. */
	concurrency: number;
	/** Judgments that answered a verdict within the gatekeeper's timeout. */
	succeeded: number;
	/** Time from sending to answering, over the judgments that succeeded. Absent when none did. */
	latencyMs?: { min: number; median: number; avg: number; max: number };
	/** Why each failed judgment failed. */
	failures: string[];
}

/** A bash command awaiting operator approval. */
export interface SentinelApprovalRequest {
	id: string;
	command: string;
	cwd: string;
	/** Which agent issued the command, e.g. "主代理" or "子代理". */
	source?: string;
	/** The dangerous-command rule the request matched; absent when the mode itself asked. */
	rule?: SentinelApprovalRule;
}

/** The rule an approval request names: enough for the card to say why it asks. */
export interface SentinelApprovalRule {
	id: string;
	title: string;
	level: SentinelRuleLevel;
}

// ---------------------------------------------------------------------------
// Gatekeeper (审批)
// ---------------------------------------------------------------------------

/**
 * What the gatekeeper decided about one bash command.
 *
 * `failed` is deliberately separate from `allow`: a judgment that never arrived
 * is allowed through, but it is a different event from the gatekeeper reading
 * the command and clearing it, and the audit page has to keep them apart.
 */
export type SentinelGateDecisionKind = "allow" | "block" | "failed";

/**
 * Who let the call through. Every tool call lands in exactly one bucket:
 *
 * - `ai`    the gatekeeper judged it — bash and droid_shell in AI 审批, plus MCP
 *           and plugin tools while the MCP switch is on. The only bucket with a
 *           verdict, a latency and a token cost.
 * - `human` 审批模式: the operator approved or rejected it in the queue.
 * - `auto`  nobody looked: 自动执行 mode, an allow-listed prefix, or a tool the
 *           judge does not cover (read, edit, write, …).
 *
 * The audit page shows the first bucket as 「AI 审批」 and the other two as
 * 「自动审批」, which together cover every call exactly once.
 */
export type SentinelGateApproval = "ai" | "human" | "auto";

/** One gatekeeper judgment, as stored and as streamed to the console. */
export interface SentinelGateDecision {
	id: string;
	/** Epoch milliseconds when the judgment started. */
	at: number;
	projectId: string | null;
	projectName: string | null;
	/** Session that issued the command. */
	sessionId: string | null;
	/** Which agent issued it: 主代理 / 子代理 / 工程成员「X」 (工程任务「X」 on records from before Swarm). */
	source: string;
	tool: string;
	command: string;
	/** The stored command was cut to the per-record cap. */
	commandTruncated?: boolean;
	cwd: string | null;
	/** Who let it through; see SentinelGateApproval. */
	approval: SentinelGateApproval;
	decision: SentinelGateDecisionKind;
	/** The gatekeeper's BLOCK reason, or the failure text for `failed`. */
	reason?: string;
	latencyMs: number;
	/** Endpoint that produced the verdict, e.g. "judge-stub". */
	model?: string;
	/** Display name of the library entry the endpoint came from. */
	modelFrom?: string;
	inputTokens?: number;
	outputTokens?: number;
	totalTokens?: number;
	/** Raw error text when the judgment could not be completed. */
	error?: string;
}

/** Audit list filters; every field is optional and they combine with AND. */
export interface SentinelGateFilter {
	decision?: SentinelGateDecisionKind;
	projectId?: string;
	sessionId?: string;
	/** Exact source label, e.g. "子代理". */
	source?: string;
	/**
	 * Which buckets to include. An array because the page's 「自动审批」 tab is
	 * two buckets at once (human + auto); an empty or absent list means all three.
	 */
	approval?: SentinelGateApproval[];
	/** Case-insensitive substring match on the command and the reason. */
	search?: string;
	/** Only judgments at or after this epoch millisecond. */
	since?: number;
}

/** Counts and cost figures for the audit page header. */
export interface SentinelGateStats {
	total: number;
	byDecision: Record<SentinelGateDecisionKind, number>;
	/** Rows per approval bucket, so each tab can summarise itself. */
	byApproval: Record<SentinelGateApproval, number>;
	/** block / total, 0 when nothing was judged yet. */
	blockRate: number;
	avgLatencyMs: number;
	/** Judge tokens spent; never counted into a session's own usage. */
	totalTokens: number;
	/** Judgments in the last 24 hours, so the page can show whether it is alive. */
	last24h: number;
	/** Judgments that ended in a failure (all of which were allowed through). */
	failures: number;
	/**
	 * Blocks written by a rule in rule mode. They are filed under `auto` with a
	 * block verdict, so they count in `byApproval.auto` and `byDecision.block`
	 * without being an allow or a person's rejection.
	 */
	ruleBlocks: number;
	lastFailureAt: number | null;
	/** When the judge last answered at all, block included. */
	lastSuccessAt: number | null;
	lastError: string | null;
}

/** One page of audit records, newest first. */
export interface SentinelGatePage {
	items: SentinelGateDecision[];
	/** Records matching the filter, not the page size. */
	total: number;
	page: number;
	pageSize: number;
}

/**
 * MCP tool judging: the gatekeeper's second entrance.
 *
 * bash is judged inside the bash tool, at the point where the command would
 * enter the container. MCP tools — plugin tools included — have no such seam, so
 * they are judged on the agent's `tool_call` event instead. The switch exists
 * because every judged call costs one model round-trip: an operator who only
 * cares about shell commands can leave it off, and one who wants plugins watched
 * without the noise of every custom MCP server can narrow it further.
 */
export interface SentinelMcpToolGate {
	/** Judge MCP tool calls at all, in AI 审批 mode only. */
	enabled: boolean;
	/**
	 * Include plugin-host tools (server names `plugin-*`). Those are the ones that
	 * can drive managed hosts, so they are the most worth watching — and the
	 * noisiest, because a single plugin exposes dozens of tools.
	 */
	includePlugins: boolean;
}

/** Gatekeeper settings persisted in gatekeeper.json. */
export interface SentinelGatekeeperConfig {
	/** Console-wide default mode; a session may override it. */
	mode: SentinelMode;
	/** How long one judgment may take before it counts as a failure. */
	timeoutMs: number;
	/** Judgments allowed in flight at once; 0 means no limit. */
	concurrency: number;
	/** Which non-shell tools the judge also sees. */
	mcpTools: SentinelMcpToolGate;
}

/** Live gatekeeper state carried in every snapshot. */
export interface SentinelGatekeeperView {
	/** The console-wide default. */
	globalMode: SentinelMode;
	/** Mode in effect for the active session (its override, or the global default). */
	sessionMode: SentinelMode;
	/** The active session's own choice; null means it follows the global default. */
	sessionOverride: SentinelMode | null;
	/** The endpoint the 守门模型 role resolves to; null when nothing resolves. */
	judgeResolved: SentinelResolvedModelView | null;
	/** Judgments that failed and were allowed through. */
	failures: number;
	lastFailureAt: number | null;
	/** When the judge last answered; newer than `lastFailureAt` means it recovered. */
	lastSuccessAt: number | null;
	lastError: string | null;
}

// ---------------------------------------------------------------------------
// Command rules (规则模式)
// ---------------------------------------------------------------------------

/**
 * How dangerous a rule's command is. Among the rules a command matched, the one
 * with the highest level is named to the model and the operator.
 */
export type SentinelRuleLevel = "critical" | "high" | "medium";

/** How a custom rule compares itself with the command text. */
export type SentinelRuleMatch = "exact" | "prefix" | "suffix" | "regex";

/** The levels a rule may carry, most dangerous first. */
export const SENTINEL_RULE_LEVELS: readonly SentinelRuleLevel[] = ["critical", "high", "medium"];

/** The ways a custom rule can compare itself with the command text. */
export const SENTINEL_RULE_MATCHES: readonly SentinelRuleMatch[] = ["exact", "prefix", "suffix", "regex"];

/** One built-in rule as the settings page shows and edits it. */
export interface SentinelCommandRuleView {
	id: string;
	/** What the rule is called, in the language of the console. */
	title: string;
	/** One sentence on what it matches. */
	description: string;
	level: SentinelRuleLevel;
	enabled: boolean;
}

/** A rule the operator wrote, compared with the command as it was written. */
export interface SentinelCustomCommandRule {
	id: string;
	title: string;
	match: SentinelRuleMatch;
	/** The text to compare, or the regular expression for `regex`. */
	pattern: string;
	level: SentinelRuleLevel;
	enabled: boolean;
}

/**
 * The rules of the rule modes: the built-in ones with the operator's changes
 * applied, and the operator's own. They say what counts as dangerous; which
 * rule mode is on says what happens to a match. When the browser saves this
 * back, only `id` and `enabled` of a built-in row are kept.
 */
export interface SentinelCommandRules {
	builtin: SentinelCommandRuleView[];
	custom: SentinelCustomCommandRule[];
}

/** One rule a command matched. */
export interface SentinelCommandRuleHit {
	id: string;
	title: string;
	level: SentinelRuleLevel;
	/** What in the command matched, in one sentence. */
	reason: string;
}

/** The rules a command matched. Empty means every rule mode would simply run it. */
export interface SentinelCommandRuleTestResult {
	hits: SentinelCommandRuleHit[];
}

/** How a project's tools run: in a Docker container or directly on this host. */
export type SentinelExecutorKind = "container" | "local";

/**
 * One executor: either a Docker environment (work container + gateway sidecar)
 * shared by one or more projects, or the built-in host executor. The local
 * executor has no container, proxy, gateway, or security monitoring.
 */
export interface SentinelExecutorInfo {
	id: string;
	name: string;
	kind: SentinelExecutorKind;
	container: string;
	state: "running" | "stopped" | "missing";
	/** Created together with its only project; removed with it. */
	auto?: boolean;
	/** The operator stopped this executor container on purpose. */
	manualStop: boolean;
	/** How many projects are linked to this executor. */
	projectCount: number;
	/** Display names of the linked projects, for the executor row. */
	projectNames: string[];
	/** Persistent isolated gateway. */
	gateway?: boolean;
	/** Proxy profile: absent follows the default, null means none. */
	proxyId?: string | null;
	proxyName?: string | null;
	proxyNode?: string;
	proxyNodeName?: string | null;
	/** Last successful exit-IP probe of the executor; the local result lives in console memory. */
	egressIp?: ProjectEgressIp | null;
}

/** A registered project (named working directory). */
export interface SentinelProjectInfo {
	id: string;
	name: string;
	cwd: string;
	/** Cached project disk usage; absent while the first scan is running. */
	storage?: ProjectStorageUsage;
	/** Docker container executing this project's tools. */
	container?: string | null;
	/** Project directory inside the executor container (`/work/<hash>`); absent when it is `/work`. */
	containerRoot?: string;
	/** Executor (Docker environment) linked to this project. */
	executorId?: string;
	/** How the linked executor runs commands; older payloads omit it. */
	executorKind?: SentinelExecutorKind;
	/** Executor display name, for the project row. */
	executorName?: string;
	/** How many projects share the linked executor. */
	executorProjectCount?: number;
	/** Sessions recorded for this project, counted from the session directory. */
	sessionCount?: number;
	/** Docker's view of the container: absent when there is no container at all. */
	state?: "running" | "stopped" | "missing";
	/** The operator stopped this container on purpose, so it needs an explicit start. */
	manualStop?: boolean;
	/** Project traffic auditing; disabled until the operator enables it. */
	trafficAudit?: boolean;
	/** Findings recorded for this project, so its deletion can state what it takes. */
	vulnCount?: number;
	/** Inventory assets recorded for this project, for the same reason. */
	assetCount?: number;
	/** Gatekeeper judgments recorded for this project, for the same reason. */
	gateCount?: number;
	/**
	 * Proxy this project's container is created with: absent follows the default
	 * on the 代理 page, `null` means no proxy, an id names a profile.
	 */
	proxyId?: string | null;
	/** Name of the profile that id resolves to, for the row's tag. */
	proxyName?: string | null;
	/**
	 * The node of that profile's subscription, when the project pins one. Absent
	 * follows the profile's own choice, which is what most projects do.
	 */
	proxyNode?: string;
	/** Name of the node that will actually be used, resolved; null when there is none. */
	proxyNodeName?: string | null;
}

/** One directory entry in the project work directory. */
export interface SentinelFileEntry {
	name: string;
	/** Absolute path in the project's file namespace (`/work/...`). */
	path: string;
	type: "dir" | "file";
	size: number;
	/** Unix seconds. */
	mtime: number;
}

/** Bounded inline view of one file. */
export interface SentinelFilePreview {
	path: string;
	kind: "text" | "image" | "binary";
	size: number;
	truncated: boolean;
	/** Present for kind "text". */
	text?: string;
	/** Base64 payload, present for kind "image". */
	data?: string;
	mimeType?: string;
}

/**
 * The operator's shell in a project (a container or the host).
 *
 * Each project keeps its shell alive when that project's panel closes.
 */
export interface SentinelTerminalSession {
	status: "running" | "exited";
	projectId: string;
	projectName: string;
	/** Empty for a local executor terminal. */
	container: string;
	cols: number;
	rows: number;
	startedAt: number;
	/** Exit code once the shell is gone; null while it runs. */
	code: number | null;
}

/** Lifecycle of one sub-agent run. */
export type SentinelSubagentStatus = "running" | "done" | "error" | "aborted";

/** One normalized step of a sub-agent's process, in order. */
export interface SentinelSubagentEvent {
	seq: number;
	kind: "text" | "thinking" | "tool_start" | "tool_end" | "turn" | "status";
	at: number;
	text?: string;
	toolName?: string;
	toolCallId?: string;
	args?: unknown;
	output?: string;
	isError?: boolean;
	status?: SentinelSubagentStatus;
	note?: string;
	/** How long the call ran, on `tool_end` only; lets the panel show a slow step. */
	durationMs?: number;
	/** Set on commander `text` events typed by the operator, for the chat feed. */
	from?: "operator";
	/** Set when the stored payload exceeded the per-step cap and was cut down. */
	truncated?: boolean;
}

/** A sub-agent run: live state plus the summary retained in the history list. */
export interface SentinelSubagentRun {
	id: string;
	sessionId: string;
	task: string;
	status: SentinelSubagentStatus;
	turns: number;
	startedAt: string;
	endedAt?: string;
	result?: string;
	error?: string;
	/** Buffered process steps; only sent for one run on demand, never in a snapshot. */
	events?: SentinelSubagentEvent[];
}

/** Severity buckets of the vulnerability hub. */
export type SentinelVulnSeverity = "critical" | "high" | "medium" | "low" | "info";

/**
 * Lifecycle of one finding. Submissions start confirmed; reviewer progress is independent.
 */
export type SentinelVulnStatus = "confirmed" | "false_positive" | "fixed";

/** One piece of supporting evidence: a command with its output, or a container file. */
export interface SentinelVulnEvidence {
	kind: "command" | "file";
	command?: string;
	output?: string;
	/** Absolute path inside the project container (/work/...), previewed in place. */
	path?: string;
	note?: string;
}

/** One entry of a finding's timeline: a status change or a free-text remark. */
export interface SentinelVulnNote {
	at: string;
	author: "agent" | "operator" | "system";
	text: string;
	statusFrom?: SentinelVulnStatus | "pending";
	statusTo?: SentinelVulnStatus | "pending";
}

/**
 * One finding in the hub. `packet` holds the raw request or packet that proves
 * it, which is why it is a required field rather than part of the description.
 */
/** The dedicated reviewer LLM's verdict on one finding. */
export interface SentinelVulnReview {
	/** queued = waiting; running = model request in progress; done = verdict applied; failed = endpoint/parse error; skipped = automatic review disabled or operator acted first. */
	state: "queued" | "running" | "done" | "failed" | "skipped";
	/** The reviewer's own rating, present when state is "done". */
	severity?: SentinelVulnSeverity;
	cvss?: number;
	cvssVector?: string;
	/** solid = evidence supports the finding; dubious = it does not (hallucination suspects). */
	verdict?: "solid" | "dubious";
	/** One-paragraph justification, always in Chinese for the operator. */
	reason?: string;
	/** Which model produced the verdict, e.g. "gpt-4o-mini". */
	model?: string;
	/** Failure reason, present when state is "failed". */
	error?: string;
	/**
	 * The agent's own rating, kept beside the reviewer's verdict.
	 *
	 * The record carries these numbers until the reviewer rules — and keeps
	 * them after a failed review — so the console can say 「自评」 instead of
	 * presenting an unverified number as a calibrated one.
	 */
	agentSeverity?: SentinelVulnSeverity;
	agentCvss?: number;
	at: number;
}

export interface SentinelVulnPoc {
	filename: string;
	script: string;
	command: string;
	successCriteria: string;
	output: string;
}

export interface SentinelVulnerability {
	/** The reviewer LLM's verdict; a fresh submission starts as "queued". */
	review: SentinelVulnReview;
	id: string;
	/** Human-readable id, `<project prefix>-<sequence>`, e.g. "E2E-PROJECT-0003". */
	label: string;
	/** Sequence within the project, starting at 1. */
	number: number;
	projectId: string;
	projectName: string;
	/** Main session the submission belongs to. */
	sessionId?: string;
	/** Engineering provenance: the engine and task this finding came from. */
	engineId?: string;
	taskId?: string;
	/** Session display name at submission time, for records whose session is gone. */
	sessionName?: string;
	/** Inventory asset this finding was linked to, when the submitter named one. */
	assetId?: string;
	/** Asset label snapshot, so the hub can show it after the asset is gone. */
	assetLabel?: string;
	/** Who submitted it: "主代理" or "子代理 <runId>". */
	source: string;
	title: string;
	severity: SentinelVulnSeverity;
	/** CVSS base score, 0.0-10.0. */
	cvss: number;
	/** Optional CVSS vector string. */
	cvssVector?: string;
	status: SentinelVulnStatus;
	/** Affected target: host, URL, IP:port or service. */
	target: string;
	/** Vulnerability class, e.g. "SQL 注入" or "未授权访问". */
	category?: string;
	/** 平台：web（默认）或 android（Droid 插件提交的移动端发现）。 */
	platform: "web" | "android";
	/** android 时可选：目标应用的包名与版本。 */
	appPackage?: string;
	appVersion?: string;
	description: string;
	/** Raw request or packet, verbatim. */
	packet: string;
	repro?: string;
	/** Required for new Agent submissions; absent on historical records. */
	poc?: SentinelVulnPoc;
	remediation?: string;
	references?: string[];
	createdAt: string;
	updatedAt: string;
	evidence: SentinelVulnEvidence[];
	notes: SentinelVulnNote[];
	/** True when the CVSS score maps to a different bucket than `severity`. */
	severityMismatch: boolean;
	/**
	 * Set while the record sits in the project's recycle bin: when it was moved
	 * there, by whom ("操作员" or the agent's source), and the reason given.
	 */
	deletedAt?: string;
	deletedBy?: string;
	deleteReason?: string;
}

/** A finding without its heavy fields, for the list and for the agent's query. */
export type SentinelVulnSummary = Omit<SentinelVulnerability, "packet" | "evidence" | "notes" | "poc">;

/** List filters; every field is optional and they combine with AND. */
export interface SentinelVulnFilters {
	/** Restrict to selected records; an empty selection matches nothing. */
	ids?: string[];
	status?: SentinelVulnStatus;
	/** Match any selected level; omitted or empty means all levels. */
	severity?: SentinelVulnSeverity[];
	/** Case-insensitive substring match on the affected target. */
	target?: string;
	/** Case-insensitive substring match on label, title, category, description and source. */
	search?: string;
	/** Exact session the finding was submitted from. */
	sessionId?: string;
	/** Exact engineering engine (工程) the finding came from. */
	engineId?: string;
	/** Exact engineering task inside that engine. */
	taskId?: string;
	/** Exact inventory asset the finding is linked to. */
	assetId?: string;
	/** Only records the reviewer marked as dubious (hallucination suspects). */
	dubious?: boolean;
	/** true lists the project's recycle bin, the deleted records, instead of the live ones. */
	deleted?: boolean;
}

/** What a review changes. The operator's always; the agent's only until the operator has acted on the record. */
export interface SentinelVulnUpdate {
	status?: SentinelVulnStatus;
	severity?: SentinelVulnSeverity;
	cvss?: number;
	/** Appended to the timeline. */
	note?: string;
}

/** Counts for the hub page header. */
export interface SentinelVulnStats {
	total: number;
	bySeverity: Record<SentinelVulnSeverity, number>;
	byStatus: Record<SentinelVulnStatus, number>;
	/** Findings in the project's recycle bin; not part of `total`. */
	recycled: number;
}

/** One page of the hub's list. */
export interface SentinelVulnPage {
	items: SentinelVulnSummary[];
	/** Matches for the filter, not the page size. */
	total: number;
	page: number;
	pageSize: number;
	hasMore: boolean;
}

// ---------------------------------------------------------------------------
// 资产库（Agent 上报的资产台账）
// ---------------------------------------------------------------------------

/**
 * What one inventory row describes. A row is one reachable endpoint, not a
 * container for every field: a URL, an IP:port service, a bare IP, or a bare
 * domain. The agent reports what it actually touched; the operator decides what
 * it means.
 */
export type SentinelAssetKind = "domain" | "ip" | "service" | "url";

/** Operator workflow state; the agent never writes it directly. */
export type SentinelAssetState = "pending" | "testing" | "tested" | "out_of_scope";

/** One test record's conclusion; `note` is an observation, not a conclusion. */
export type SentinelAssetOutcome = "note" | "clean" | "suspicious" | "vulnerable" | "unreachable";

/** One entry of an asset's timeline. */
export interface SentinelAssetEntry {
	seq: number;
	/** record = test/remark (counted); status = operator state change (not counted). */
	kind: "record" | "status";
	at: string;
	author: "agent" | "operator";
	/** Agent-side provenance, e.g. "主代理" or "子代理 <runId>". */
	source?: string;
	outcome: SentinelAssetOutcome;
	/** Command or method used, e.g. "nmap -sV". */
	method?: string;
	/** Observation text; may be empty for a bare outcome. */
	text: string;
	/** Set on the entry created by linking a hub finding. */
	vulnLabel?: string;
}

/** One asset without its timeline, for lists and for the agent's query. */
export interface SentinelAssetSummary {
	/** Editable operator/agent remark, separate from the test timeline. */
	remark?: string;
	id: string;
	/** Human-readable id, `<project prefix>-A<sequence>`, e.g. "E2E-A0001". */
	label: string;
	number: number;
	projectId: string;
	projectName: string;
	kind: SentinelAssetKind;
	/** Canonical identifier: domain, IP, IP:port, or URL. */
	name: string;
	/** Owning host: the domain/IP, or the URL host including a non-default port. */
	host: string;
	domain?: string;
	ip?: string;
	port?: number;
	transport?: "tcp" | "udp";
	protocol?: string;
	url?: string;
	title?: string;
	server?: string;
	tech?: string;
	tags: string[];
	status: SentinelAssetState;
	/** Who first reported it: "主代理" / "子代理 <runId>" / "工程成员「…」". */
	source: string;
	sessionId?: string;
	engineId?: string;
	taskId?: string;
	sessionName?: string;
	/** Number of timeline records, excluding status changes. */
	testCount: number;
	/** Latest conclusive outcome; notes never overwrite it. */
	lastOutcome?: SentinelAssetOutcome;
	lastTestedAt?: string;
	firstSeenAt: string;
	lastSeenAt: string;
	createdAt: string;
	updatedAt: string;
}

export interface SentinelAsset extends SentinelAssetSummary {
	entries: SentinelAssetEntry[];
}

/** One asset with the findings linked to it. */
export interface SentinelAssetDetail {
	asset: SentinelAsset;
	vulns: SentinelVulnSummary[];
}

/** List filters; every field is optional and they combine with AND. */
export interface SentinelAssetFilters {
	/** Literal substring match on the editable remark. */
	remark?: string;
	kind?: SentinelAssetKind;
	status?: SentinelAssetState;
	/** true = has a conclusive record; false = none. Notes do not count. */
	tested?: boolean;
	/** Case-insensitive substring on label, name, host, URL, title, tags and source. */
	search?: string;
}

/** Export format: Markdown text, or an Excel workbook as Base64. */
export type SentinelAssetExportFormat = "markdown" | "xlsx";

/** Operator edits; the agent writes through asset_report / asset_note instead. */
export interface SentinelAssetUpdate {
	status?: SentinelAssetState;
	/** Replaces the whole tag list; an empty array clears it. */
	tags?: string[];
	/** Appended as an operator record; defaults to note when outcome is absent. */
	outcome?: SentinelAssetOutcome;
	note?: string;
}

/** Counts for the inventory page header. */
export interface SentinelAssetStats {
	total: number;
	byKind: Record<SentinelAssetKind, number>;
	byStatus: Record<SentinelAssetState, number>;
	/** Assets with at least one conclusive record, regardless of status. */
	tested: number;
	untested: number;
}

/** What deleting the selected assets would take with them. */
export interface SentinelAssetDeletePreview {
	count: number;
	records: number;
	/** Findings whose asset link would be cleared (the findings themselves stay). */
	vulns: number;
}

// ---------------------------------------------------------------------------
// POC 库（Nuclei 模板中心）
// ---------------------------------------------------------------------------

/** Severity buckets mirror the hub's; nuclei uses the same five. */
export type SentinelPocSeverity = SentinelVulnSeverity;

/**
 * One imported Nuclei template. The library is read-only for the agent: the
 * yaml never enters the project container, and the only agent-facing tools
 * (poc_search / poc_read) hand back text. Firing a template means writing your
 * own yaml into the working directory and running nuclei on it via bash.
 */
export interface SentinelPoc {
	/** The template's own `info.id`, which imports dedupe on. */
	id: string;
	name: string;
	severity: SentinelPocSeverity;
	tags: string[];
	/** CVE ids extracted at import time. */
	references: string[];
	/** Full template yaml, verbatim. */
	content: string;
	/** File the template was imported from. */
	sourceFile: string;
	importedAt: string;
}

/** A template without its yaml, for lists. */
export type SentinelPocSummary = Omit<SentinelPoc, "content">;

/** List filters; every field is optional and they combine with AND. */
export interface SentinelPocFilters {
	/** Case-insensitive substring match on id, name, tags and CVE ids. */
	search?: string;
	severity?: SentinelPocSeverity;
	/** Exact tag match, e.g. "cve". */
	tag?: string;
}

export interface SentinelPocStats {
	total: number;
	bySeverity: Record<SentinelPocSeverity, number>;
}

// ---------------------------------------------------------------------------
// POC 订阅（远程 zip 源）
// ---------------------------------------------------------------------------

/**
 * One subscription source: a zip URL the operator subscribes to. Sync only
 * upserts (by template id) and never deletes — the library grows, and removing
 * a template stays a manual decision.
 */
export interface SentinelPocSource {
	id: string;
	name: string;
	url: string;
	/** Optional single auth header (e.g. Authorization). Present = one is set; the value itself never leaves the server. */
	headerName?: string;
	/** True when the stored source carries a header value. */
	headerSet: boolean;
	/** Hours between automatic syncs; 0 = manual only. */
	intervalHours: number;
	enabled: boolean;
	lastSyncAt: string | null;
	/** Newest outcome, mirrored at the top of `history`. */
	lastResult: SentinelPocSyncRecord | null;
	/** Recent sync outcomes, newest first (bounded server-side). */
	history: SentinelPocSyncRecord[];
}

/** Save payload: `id` absent creates a source; an empty header value keeps the stored one. */
export interface SentinelPocSourceSave {
	id?: string;
	name: string;
	url: string;
	headerName?: string;
	headerValue?: string;
	intervalHours: number;
	enabled: boolean;
}

/** One sync outcome kept on the source. */
export interface SentinelPocSyncRecord {
	at: string;
	ok: boolean;
	/** "manual" = operator clicked; "auto" = the interval timer fired. */
	trigger: "manual" | "auto";
	durationMs: number;
	imported: number;
	replaced: number;
	skipped: number;
	error?: string;
}

/** What one import batch produced. */
export interface SentinelPocImportOutcome {
	/** Newly inserted templates. */
	imported: number;
	/** Templates whose id already existed and were overwritten. */
	replaced: number;
	skipped: { name: string; reason: string }[];
}

// ---------------------------------------------------------------------------
// 开源漏洞监测（Open-source vulnerability watch）
// ---------------------------------------------------------------------------

/**
 * What the monitor model said about one commit. `pending` means it was stored
 * but not judged yet; `failed` keeps the commit for a retry instead of turning
 * an endpoint error into a verdict.
 */
export type SentinelCodeVerdict = "pending" | "security" | "not_security" | "failed";

/** How a monitor decides when the next check is due. */
export type SentinelCodeScheduleKind = "interval" | "cron";

/** What started a check; kept in the audit log. */
export type SentinelCodeCheckTrigger = "manual" | "auto" | "batch" | "one-shot";

/** Lifecycle of one check run. */
export type SentinelCodeCheckStatus = "running" | "ok" | "error";

/** Queue lifecycle of a check request. */
export type SentinelCodeJobStatus = "queued" | "running" | "done" | "failed";

/** Which slice of the project activity feed to read. */
export type SentinelCodeActivityFilter =
	| "attention"
	| "review"
	| "failed"
	| "dispatch_failed"
	| "pending"
	| "reproducing"
	| "finished"
	| "all";

export interface SentinelCodeActivityCounts {
	attention: number;
	review: number;
	failed: number;
	dispatchFailed: number;
	pending: number;
	anomalies: number;
	reproducing: number;
	finished: number;
}

export interface SentinelCodeActivityView {
	items: SentinelCodeCommit[];
	total: number;
	page: number;
	pageSize: number;
	counts: SentinelCodeActivityCounts;
}

/** Server-side progress of a bulk monitor import. */
export interface SentinelCodeImportState {
	total: number;
	processed: number;
	succeeded: number;
	failed: number;
	current: string | null;
	running: boolean;
	errors: { url: string; error: string }[];
}

/** One queued or recently executed check request. */
export interface SentinelCodeCheckJob {
	id: string;
	monitorId: string;
	projectId: string;
	/** GitHub host, used for per-host concurrency. */
	host: string;
	trigger: SentinelCodeCheckTrigger;
	status: SentinelCodeJobStatus;
	/** Starts do not count; this is how many runs were launched. */
	attempts: number;
	maxAttempts: number;
	/** Earliest time the queue may start it, in epoch milliseconds. */
	nextRunAt: number;
	createdAt: number;
	startedAt: number | null;
	endedAt: number | null;
	error: string | null;
	/** Check-log row produced by the latest attempt. */
	checkId: string | null;
}

/**
 * Where a security commit stands after the operator's or the monitor's action.
 * "dispatching" marks a reproduce run in flight, so a page refresh (or a server
 * restart recovery) still shows the truth instead of snapping back to "new".
 */
export type SentinelCodeCommitStatus = "new" | "dispatching" | "dispatched" | "ignored";

export type SentinelCodeReproductionStage = "git" | "engineering" | "paused" | "completed" | "stopped" | "failed";

/**
 * Coarse vulnerability class the judge must pick for a security verdict:
 * web (injection, XSS, SSRF, auth bypass, path traversal, …), memory (overflow,
 * OOB, UAF, double free, …) or other (crypto, DoS, info leak, …). Drives the
 * activity filter and the per-monitor auto-dispatch allowlist.
 */
export type SentinelVulnCategory = "web" | "memory" | "other";

/**
 * One watched repository.
 *
 * Polling is branch-scoped and stateful: `baselines` maps each watched branch to
 * the last commit already consumed, so a failed or capped check resumes where it
 * stopped instead of rescanning history. The token itself never leaves the
 * server; `tokenSet` only says one is stored.
 */
export interface SentinelCodeMonitor {
	id: string;
	projectId: string;
	projectName: string;
	name: string;
	/** Host as parsed from the URL, e.g. github.com or ghe.example.com. */
	host: string;
	owner: string;
	repo: string;
	repoUrl: string;
	/** REST base, e.g. https://api.github.com or https://ghe.example.com/api/v3. */
	apiBaseUrl: string;
	branches: string[];
	/** Branch → last consumed commit SHA. */
	baselines: Record<string, string>;
	tokenSet: boolean;
	/** Dispatch a confirmed finding to an engine without asking first. */
	autoDispatch: boolean;
	/** When set, auto-dispatch only these vulnerability classes; null means all. */
	autoDispatchCategories: SentinelVulnCategory[] | null;
	/** Also require at least one matching detailed tag; null means all types. */
	autoDispatchTags: CodeVulnTag[] | null;
	/** Minutes between automatic checks when `scheduleKind` is interval; 0 = manual. */
	intervalMinutes: number;
	scheduleKind: SentinelCodeScheduleKind;
	/** Five-field cron expression in server local time; null in interval mode. */
	cronExpression: string | null;
	/** Next firing, computed for display; null while a check is due or scheduled mode is off. */
	nextCheckAt: number | null;
	/** Whether a queued/running job currently exists for this monitor. */
	checkState: "idle" | "queued" | "running";
	/** This record represents one historical scan and is never polled. */
	oneShot: boolean;
	/** Number of recent commits requested by a one-time scan. */
	oneShotLimit: number | null;
	enabled: boolean;
	lastCheckAt: number | null;
	lastError: string | null;
	createdAt: number;
	/** Security verdicts that were not ignored. */
	findingCount: number;
	/** Security verdicts not yet dispatched. */
	pendingCount: number;
}

/** One commit the monitor fetched, with the judge's verdict and the handoff state. */
export interface SentinelCodeCommit {
	id: string;
	monitorId: string;
	projectId: string;
	branch: string;
	sha: string;
	shortSha: string;
	/** First line of the message, for lists. */
	title: string;
	message: string;
	author: string;
	/** Epoch milliseconds. */
	authoredAt: number;
	url: string;
	verdict: SentinelCodeVerdict;
	/** 0–1, the monitor model's own confidence; null before a verdict. */
	confidence: number | null;
	/** CVE or GHSA id when the commit names one. */
	cve: string | null;
	severity: SentinelVulnSeverity | null;
	/** Vulnerability class, e.g. "路径穿越" or "反序列化". */
	vulnType: string | null;
	/** Required coarse class on a security verdict; null otherwise. */
	vulnCategory: SentinelVulnCategory | null;
	/** Validated detailed tags; an empty list means a finding still needs classification. */
	vulnTags: CodeVulnTag[];
	reason: string | null;
	status: SentinelCodeCommitStatus;
	/** Persisted progress, synchronized with the linked engineering run. */
	reproductionStage: SentinelCodeReproductionStage | null;
	/** Engine started for this finding, once dispatched. */
	engineId: string | null;
	/** Another finding in the same monitor already covers this one. */
	duplicateOf: string | null;
	/** Why the last dispatch failed; cleared by a successful one. */
	error: string | null;
	additions: number;
	deletions: number;
	files: number;
	/** Bounded unified diff used for judging, kept for the detail view. */
	diff: string | null;
	createdAt: number;
	judgedAt: number | null;
}

/** One executed (or interrupted) check, for the detail page's log. */
export interface SentinelCodeCheckLog {
	id: string;
	monitorId: string;
	trigger: SentinelCodeCheckTrigger;
	status: SentinelCodeCheckStatus;
	startedAt: number;
	endedAt: number | null;
	/** Commits consumed by this pass. */
	commits: number;
	/** Security verdicts reached by this pass. */
	findings: number;
	/** Branch/API/model error, or the reason an interrupted run was closed. */
	error: string | null;
}

/** One monitor plus its commit history and recent checks, newest first. */
export interface SentinelCodeMonitorDetail {
	monitor: SentinelCodeMonitor;
	commits: SentinelCodeCommit[];
	checks: SentinelCodeCheckLog[];
	jobs: SentinelCodeCheckJob[];
}

/**
 * Create/update payload. On update an omitted token keeps the stored one; an
 * empty string clears it. New branches get their current HEAD as the baseline.
 */
export interface SentinelCodeMonitorInput {
	projectId: string;
	/** HTTPS, SSH or bare `host/owner/repo`. */
	url: string;
	/** Display name; defaults to `owner/repo`. */
	name?: string;
	/** Empty or omitted on update keeps the stored token. */
	token?: string;
	/** Override the derived REST base, e.g. `https://ghe.example.com/api/v3`. */
	apiBaseUrl?: string;
	branches: string[];
	intervalMinutes?: number;
	/** Omitted on update keeps the stored strategy. */
	scheduleKind?: SentinelCodeScheduleKind;
	/** Required when scheduleKind is cron; null/empty clears it. */
	cronExpression?: string | null;
	autoDispatch?: boolean;
	/** Categories eligible for auto-dispatch; null/empty means all categories. */
	autoDispatchCategories?: SentinelVulnCategory[] | null;
	/** Null allows all types; a nonempty list requires at least one matching tag. */
	autoDispatchTags?: CodeVulnTag[] | null;
	enabled?: boolean;
}

/** A one-time scan of recent commits on the repository's default branch. */
export interface SentinelCodeOneShotInput {
	projectId: string;
	url: string;
	token?: string;
	apiBaseUrl?: string;
	commitLimit: number;
	autoDispatch: boolean;
}

// ---------------------------------------------------------------------------
// 业务建模（Business modeling: the interfaces restored from traffic, and the
// models read out of the project's source）
// ---------------------------------------------------------------------------

/**
 * Lifecycle of one modeling run. `modeling` is the only live state; `done` is
 * the agent's own declaration, `manual` is the operator ending it, `failed`
 * marks a run that ended before it delivered anything.
 */
export type SentinelApiModelStatus = "modeling" | "done" | "manual" | "failed";

/** One field of a business entity the model inferred. */
export interface SentinelApiModelField {
	name: string;
	type?: string;
	description?: string;
}

/** One relation between two business entities. */
export interface SentinelApiModelRelation {
	target: string;
	kind?: string;
	description?: string;
}

/**
 * A business entity: the object the API is about (user, order, payment), not a
 * schema of the document. It is what makes the result a business model rather
 * than an endpoint list, and it is stored next to the OpenAPI document.
 */
export interface SentinelApiModelEntity {
	name: string;
	description?: string;
	fields?: SentinelApiModelField[];
	relations?: SentinelApiModelRelation[];
}

/**
 * One stored modeling run. It has two parts and either may be empty: the
 * interface document the agent restored from traffic (`openapi`, `entities`),
 * and what it read out of the project's source (`apis`, `logic`). Every run is
 * a new record; history is never overwritten.
 */
export interface SentinelApiModel {
	id: string;
	projectId: string | null;
	/** Session the run was started from; null when it could not be resolved. */
	sessionId: string | null;
	sessionPath: string | null;
	title: string;
	/** What was restored from traffic: a base URL, a host, or the operator's own words. Empty when this part was not done. */
	target: string;
	/** The part of the source that was read: a repository, a directory, or the operator's own words. Empty when this part was not done. */
	source: string;
	status: SentinelApiModelStatus;
	/** OpenAPI 3.x document, verbatim. It has no paths when interfaces were not restored. */
	openapi: Record<string, unknown>;
	entities: SentinelApiModelEntity[];
	/** The endpoints as the source shows them, in the order they were submitted. */
	apis: SentinelApiSourceMapping[];
	logic: SentinelBusinessLogicModel;
	pathCount: number;
	operationCount: number;
	/** How many submissions the run made; 0 means the agent never delivered. */
	submissions: number;
	/** Why the run ended without a model, when it did. */
	error?: string;
	createdAt: string;
	updatedAt: string;
	doneAt: string | null;
}

/** A run without the two bodies, for lists. */
export type SentinelApiModelSummary = Omit<SentinelApiModel, "openapi" | "entities" | "apis" | "logic"> & {
	entityCount: number;
	apiCount: number;
	stateMachineCount: number;
	ruleCount: number;
};

/** List filters; every field is optional and they combine with AND. */
export interface SentinelApiModelFilters {
	status?: SentinelApiModelStatus;
	projectId?: string;
	/** Case-insensitive substring match on title, target and source. */
	search?: string;
}

/** One line of a run's audit trail, with the counters as they stood at the time. */
export interface SentinelApiModelEvent {
	at: string;
	kind: "created" | "submitted" | "done" | "manual" | "failed";
	note?: string;
	pathCount?: number;
	operationCount?: number;
	entityCount?: number;
	apiCount?: number;
	stateMachineCount?: number;
	ruleCount?: number;
}

/** Live state of the modeling run in the viewed session, if any. */
export interface SentinelModelingState {
	runId: string;
	title: string;
	target: string;
	source: string;
	startedAt: string;
	pathCount: number;
	operationCount: number;
	entityCount: number;
	apiCount: number;
	stateMachineCount: number;
	ruleCount: number;
}

// ---------------------------------------------------------------------------
// The source half of a modeling record
// ---------------------------------------------------------------------------

/**
 * A place in the source, as the agent read it. `file` is the path inside the
 * project container (`/work/...`) and lines are 1-based. The console puts a
 * submitted path into this form; it does not check that the file or the line
 * exists, so a location is the agent's claim and nothing more.
 */
export interface SentinelCodeLocation {
	file: string;
	line: number;
	endLine?: number;
}

/** One step of an endpoint's call chain, from the handler inward. */
export interface SentinelCodeCallStep {
	layer: "service" | "repository" | "util" | "middleware" | "other";
	name: string;
	location: SentinelCodeLocation;
	note?: string;
}

/** A table an endpoint reads or writes, and where in the code that happens. */
export interface SentinelCodeDataAccess {
	operation: "read" | "write";
	table: string;
	columns?: string[];
	/** The function or mapper the access goes through, when that is not clear from the call chain. */
	via?: string;
	location: SentinelCodeLocation;
}

/** Where an endpoint's path checks the caller: login, permission, or ownership of the record. */
export interface SentinelCodeAuthCheck {
	kind: "authentication" | "authorization" | "ownership" | "other";
	note?: string;
	location: SentinelCodeLocation;
}

/** A call an endpoint's path makes to something outside the code base. */
export interface SentinelCodeExternalCall {
	kind: "http" | "rpc" | "mq" | "cache" | "file" | "other";
	target: string;
	note?: string;
	location: SentinelCodeLocation;
}

/**
 * One endpoint as the source shows it. The four lists are always present and
 * may be empty: an empty `authChecks` is the agent's finding that there is no
 * check on this path, which is not the same as not having looked.
 */
export interface SentinelApiSourceMapping {
	/** Upper case (`GET`, `POST`, ...), or `ANY` where one handler serves every method. */
	method: string;
	/** The route as the source declares it, placeholders included: `/api/orders/{id}`. */
	path: string;
	module?: string;
	summary?: string;
	handler: { name: string; location: SentinelCodeLocation };
	callChain: SentinelCodeCallStep[];
	dataAccess: SentinelCodeDataAccess[];
	authChecks: SentinelCodeAuthCheck[];
	externalCalls: SentinelCodeExternalCall[];
	/** `verified` was read in the source; `inferred` is concluded from reading part of it. */
	confidence?: "verified" | "inferred";
	notes?: string;
}

/** A business entity as the code models it: most often a table or a domain class. */
export interface SentinelCodeEntity {
	name: string;
	description?: string;
	/** The table or document store behind it. */
	table?: string;
	/** Who owns the records: the entity or role whose rows these are. */
	owner?: string;
	fields?: Array<{ name: string; meaning?: string }>;
	locations: SentinelCodeLocation[];
}

export interface SentinelCodeRelation {
	from: string;
	to: string;
	/** How the two are connected: `1:1`, `1:N`, `N:M`, or the code's own word for it. */
	kind: string;
	description?: string;
	locations: SentinelCodeLocation[];
}

export interface SentinelCodeTransition {
	from: string;
	to: string;
	/** What brings the change about, usually an endpoint: `POST /api/orders/{id}/pay`. */
	trigger?: string;
	/** What must hold before the change is allowed. */
	guard?: string;
	/** What the change writes, beyond the state itself. */
	effect?: string;
	locations: SentinelCodeLocation[];
}

export interface SentinelCodeStateMachine {
	/** What has the states: an entity, or an entity in a process (`订单`, `提现申请`). */
	subject: string;
	/** The column or field that holds the state. */
	field?: string;
	description?: string;
	states: Array<{ name: string; meaning?: string }>;
	transitions: SentinelCodeTransition[];
	/** The state a new record starts in. */
	initial?: string;
	locations: SentinelCodeLocation[];
}

export type SentinelCodeRuleKind = "precondition" | "postcondition" | "invariant" | "ownership";

/** One business rule: something the code enforces, or relies on, across endpoints. */
export interface SentinelCodeRule {
	/** Stable across submissions, so a corrected rule replaces the one it fixes. */
	id: string;
	kind: SentinelCodeRuleKind;
	/** What the rule is about: an entity, an endpoint, an operation. */
	subject: string;
	statement: string;
	/** The endpoints the rule touches, each as `METHOD /path`. */
	apis?: string[];
	note?: string;
	locations: SentinelCodeLocation[];
}

/** A dependency between two endpoints that lives in the business, not in one call. */
export interface SentinelCodeApiDependency {
	from: string;
	to: string;
	kind: "calls" | "requires" | "triggers" | "mutates" | "other";
	description?: string;
	locations: SentinelCodeLocation[];
}

/** The business logic of the source: what it enforces, beyond what each endpoint does. */
export interface SentinelBusinessLogicModel {
	entities: SentinelCodeEntity[];
	relations: SentinelCodeRelation[];
	stateMachines: SentinelCodeStateMachine[];
	rules: SentinelCodeRule[];
	apiDependencies: SentinelCodeApiDependency[];
}

// ---------------------------------------------------------------------------
// Engineering mode (工程模式)
// ---------------------------------------------------------------------------

/** Lifecycle of one engineering run. "queued" waits for a slot in its task group. */
export type SentinelEngineStatus = "queued" | "scheduled" | "running" | "paused" | "completed" | "stopped";

/** Scheduling state of a task group created from split tasks. */
export type SentinelEngineGroupStatus = "active" | "paused" | "completed" | "stopped";

/** Execution architecture of a stored engineering run. Legacy runs are read-only history. */
export type SentinelEngineArchitecture = "swarm" | "legacy";

/**
 * What an execution is: a penetration-testing engagement (工程) bound to targets,
 * doctrines and a report, or a generic multi-agent team (蜂群) driven by a task
 * brief with an optional report.
 */
export type SentinelEngineKind = "engagement" | "team";

/** Role of a named member inside a Swarm engineering team. */
export type SentinelSwarmMemberRole = "coordinator" | "executor" | "verifier";

/** External lifecycle state of a Swarm member. */
export type SentinelSwarmMemberStatus = "working" | "waiting" | "removed";

/** Internal runtime reason explaining why a member is working, waiting, or stopped. */
export type SentinelSwarmMemberStateReason =
	| "idle"
	| "working"
	| "queued_slot"
	| "paused"
	| "model_error"
	| "quota_error"
	| "budget_exhausted"
	| "removed"
	| "stopped";

/** Lifecycle of one hive partition inside a multi-hive Swarm run. */
export type SentinelSwarmHiveStatus = "open" | "closed";

/**
 * One partition of a multi-hive Swarm run (多蜂巢分区). Each hive owns its
 * members, blackboard posts, objects, assignments, artifacts, reviews and
 * coordinator Goal. The coordinator sees every hive; a member only reads and
 * is woken inside its own hive. Project-level assets, vulnerabilities,
 * credentials and authorization stay shared.
 */
export interface SentinelSwarmHive {
	id: string;
	engineId: string;
	/** Monotonic 1-based creation order inside the engine. */
	seq: number;
	name: string;
	/** Normalized name used to resolve hive references case-insensitively. */
	handle: string;
	description: string | null;
	status: SentinelSwarmHiveStatus;
	/** Coordinator-only Goal of this hive; null before it is set. */
	goal: SentinelTeamGoal | null;
	closedAt: number | null;
	closeNote: string | null;
	createdAt: number;
	updatedAt: number;
}

/** One named persistent member of a Swarm engineering run. */
export interface SentinelSwarmMember {
	id: string;
	engineId: string;
	/** Hive partition this member belongs to; null when multi-hive is off and for the coordinator. */
	hiveId?: string | null;
	role: SentinelSwarmMemberRole;
	/** Display name shown on the board and in @mentions. */
	name: string;
	/** Case-insensitive normalized mention handle, unique inside the engine. */
	handle: string;
	/** Optional group handle (for @group mentions). */
	groupName: string | null;
	presetId: string | null;
	presetName: string | null;
	/** Optional isolated workspace subdirectory under the project work dir. */
	workspace: string | null;
	/** Persistent pi session id, created on first start and reused across wakes. */
	sessionId: string | null;
	status: SentinelSwarmMemberStatus;
	stateReason: SentinelSwarmMemberStateReason;
	stateDetail: string | null;
	/** Short preview of this member's latest board post. */
	lastPostSeq: number | null;
	usage: SentinelGoalUsage | null;
	/** Findings submitted to the vulnerability hub by this member. */
	vulns: number;
	createdAt: number;
	updatedAt: number;
	removedAt: number | null;
}

/** Author role of a blackboard post. */
export type SentinelSwarmAuthorRole = "coordinator" | "executor" | "verifier" | "operator" | "system";

/** Category of a blackboard post. */
export type SentinelSwarmPostKind = "brief" | "message" | "assignment" | "artifact" | "review" | "steering" | "system";

/** Target type of an @mention inside a blackboard post. */
export type SentinelSwarmMentionKind = "member" | "group" | "all";

/** One resolved @mention attached to a blackboard post. */
export interface SentinelSwarmMention {
	/** Original token, e.g. "@recon" or "@all". */
	raw: string;
	kind: SentinelSwarmMentionKind;
	/** Normalized handle or "all". */
	target: string;
	/** Member ids active at send time that this mention resolved to. */
	memberIds: string[];
}

/** Structured reference from a blackboard post or artifact to raw evidence. */
export interface SentinelSwarmEvidenceRef {
	kind: "file" | "vuln" | "asset" | "command" | "url" | "session" | "other";
	/** Path, vulnerability label, asset id, command excerpt, or URL. */
	ref: string;
	label?: string;
}

/** One ordered message on the shared Swarm blackboard. */
export interface SentinelSwarmPost {
	id: string;
	engineId: string;
	/** Hive partition this post belongs to; null for engine-level notices and non-hive runs. */
	hiveId?: string | null;
	/** Monotonic 1-based sequence number inside the engine. */
	seq: number;
	authorMemberId: string | null;
	authorName: string;
	authorRole: SentinelSwarmAuthorRole;
	kind: SentinelSwarmPostKind;
	mentions: SentinelSwarmMention[];
	body: string;
	evidenceRefs: SentinelSwarmEvidenceRef[];
	assignmentId: string | null;
	artifactId: string | null;
	reviewId: string | null;
	createdAt: number;
}

/** Processing state of one board notification delivered to one member. */
export type SentinelSwarmDeliveryStatus = "pending" | "delivered" | "acked" | "skipped";

/** Notification record linking one board post to one notified member. */
export interface SentinelSwarmDelivery {
	id: string;
	engineId: string;
	postId: string;
	postSeq: number;
	recipientMemberId: string;
	status: SentinelSwarmDeliveryStatus;
	createdAt: number;
	deliveredAt: number | null;
	ackedAt: number | null;
}

/** How a board object was first added to the run. */
export type SentinelSwarmObjectSource = "target" | "assignment" | "tool" | "manual";

/**
 * Something the run works on: a host, service, repository, document, account,
 * process, dataset, or any other operator-defined object. `kind` is an open
 * vocabulary; `general` means not classified. Objects carry no lifecycle state
 * and are never deleted automatically.
 */
export interface SentinelSwarmObject {
	id: string;
	engineId: string;
	/** Hive partition this object belongs to; null for engine-level targets and non-hive runs. */
	hiveId?: string | null;
	/** Open vocabulary, e.g. general, host, service, repository, document, account. */
	kind: string;
	label: string;
	/** Optional identifier or location, such as an IP, URL, or repository path. */
	ref: string | null;
	note: string | null;
	/** Optional loose reference to an asset-library entry id; no fields are copied. */
	assetId: string | null;
	source: SentinelSwarmObjectSource;
	createdAt: number;
	updatedAt: number;
}

/** Lifecycle status of a coordinator assignment. */
export type SentinelSwarmAssignmentStatus =
	| "assigned"
	| "in_progress"
	| "submitted"
	| "in_review"
	| "approved"
	| "rework_required"
	| "insufficient_evidence"
	| "cancelled";

/** Public work assignment issued by the coordinator. */
export interface SentinelSwarmAssignment {
	id: string;
	engineId: string;
	/** Hive partition this assignment belongs to; null for non-hive runs. */
	hiveId?: string | null;
	seq: number;
	title: string;
	objective: string;
	target: string | null;
	/** Object this assignment belongs to; null means global work. */
	objectId: string | null;
	/** Open vocabulary, e.g. general, test, audit, check, incident, remediate, model. */
	kind: string;
	ownerMemberId: string;
	ownerName: string;
	verifierMemberId: string | null;
	verifierName: string | null;
	/** Scope constraints, forbidden operations, and resource ownership notes. */
	scopeRules: string;
	criteria: string[];
	/** Whether an independent verifier review is required before finishing the engine. */
	requiresReview: boolean;
	/**
	 * Whether the coordinator enabled multi-intent dispatch (explore_intents) for this
	 * assignment. Defaults to false; only the coordinator can turn it on or off.
	 */
	parallelIntents: boolean;
	/** Artifact version this assignment was derived from; immutable after creation. */
	sourceArtifactId: string | null;
	/** Review this assignment was derived from; immutable after creation. */
	sourceReviewId: string | null;
	status: SentinelSwarmAssignmentStatus;
	latestArtifactId: string | null;
	latestReviewId: string | null;
	createdAt: number;
	updatedAt: number;
}

/** Verification status of one versioned candidate artifact. */
export type SentinelSwarmArtifactStatus =
	| "submitted"
	| "approved"
	| "rework_required"
	| "insufficient_evidence"
	| "superseded";

/** What a conclusion states: general/unclassified, finding, profile, or record. */
export type SentinelSwarmArtifactKind = "general" | "finding" | "profile" | "record";

/** One versioned candidate deliverable submitted by an executor. */
export interface SentinelSwarmArtifact {
	id: string;
	engineId: string;
	/** Hive partition inherited from its assignment; null for non-hive runs. */
	hiveId?: string | null;
	assignmentId: string;
	/** 1-based version within the assignment; new versions supersede older ones. */
	version: number;
	/** Conclusion kind chosen when the version is submitted; immutable afterwards. */
	kind: SentinelSwarmArtifactKind;
	authorMemberId: string;
	authorName: string;
	summary: string;
	conclusion: string;
	evidenceRefs: SentinelSwarmEvidenceRef[];
	status: SentinelSwarmArtifactStatus;
	createdAt: number;
}

/** Outcome of an independent verifier review. */
export type SentinelSwarmReviewVerdict = "approved" | "rework_required" | "insufficient_evidence";

/** Independent review bound to one exact artifact version. */
export interface SentinelSwarmReview {
	id: string;
	engineId: string;
	/** Hive partition inherited from its assignment; null for non-hive runs. */
	hiveId?: string | null;
	assignmentId: string;
	artifactId: string;
	artifactVersion: number;
	verifierMemberId: string;
	verifierName: string;
	verdict: SentinelSwarmReviewVerdict;
	summary: string;
	issues: string[];
	checkedEvidence: SentinelSwarmEvidenceRef[];
	createdAt: number;
}

/** Runtime-enforced exclusive lock over a shared account, device, target state, or output path. */
export interface SentinelSwarmResourceLock {
	engineId: string;
	/** Hive of the member or assignment holding the lock; null for non-hive runs. */
	hiveId?: string | null;
	resourceKey: string;
	ownerMemberId: string;
	ownerName: string;
	assignmentId: string | null;
	acquiredAt: number;
}

/** Primitive kinds stored on an executor's private local blackboard. */
export type SentinelSwarmLocalBoardItemKind = "fact" | "intent" | "dead_end" | "hint";

/** One keyed entry on a private local blackboard. */
export interface SentinelSwarmLocalBoardItem {
	key: string;
	content: string;
	createdAt: number;
	updatedAt: number;
	/** Intent only: `blocked` waits on the facts named in `requires`; omitted reads as `open`. */
	status?: "open" | "blocked";
	/** Intent only: fact keys this intent waits on (max 8, normalized). Omitted reads as empty. */
	requires?: string[];
	/** Provenance: manual (omitted), auto-captured by the engine, or fork (inherited via fork or owner transfer). */
	source?: "manual" | "auto" | "fork";
}

/**
 * An executor's private local blackboard for one assignment. Isolated from the
 * shared blackboard: never broadcast, never wakes members, and only readable by
 * the owning executor and its local sub-agents.
 */
export interface SentinelSwarmLocalBoard {
	engineId: string;
	memberId: string;
	assignmentId: string;
	goal: string;
	origin: string;
	facts: SentinelSwarmLocalBoardItem[];
	intents: SentinelSwarmLocalBoardItem[];
	deadEnds: SentinelSwarmLocalBoardItem[];
	hints: SentinelSwarmLocalBoardItem[];
	revision: number;
	createdAt: number;
	updatedAt: number;
}

/** One asset a Swarm run's members reported or tested, with the members it is credited to. */
export interface SentinelSwarmAssetOutput {
	asset: SentinelAssetSummary;
	/** Member ids: the reporter when this run first reported it, plus members whose timeline records name them. */
	memberIds: string[];
}

/** Full blackboard state loaded when opening a Swarm engineering run. */
export interface SentinelSwarmBoardSnapshot {
	engineId: string;
	posts: SentinelSwarmPost[];
	deliveries: SentinelSwarmDelivery[];
	locks: SentinelSwarmResourceLock[];
	/** Findings this run's members submitted to the vulnerability hub; recycled records are excluded. */
	vulns: SentinelVulnSummary[];
	/** Assets this run's members reported or tested, with their member attribution. */
	assets: SentinelSwarmAssetOutput[];
}

/**
 * How an engine's workers get their commands approved. Engineering mode is
 * unattended, so `review` is not offered: a worker would park on an approval
 * queue nobody is watching. `ai` routes every worker command through the
 * gatekeeper instead. The two rule modes apply the dangerous-command rules to
 * a worker's command; a match that would need the operator (no judge answered
 * under `rule-ai`) blocks there, for the same reason `review` is absent, so
 * `rule-ask` is not offered.
 */
export type SentinelEngineGateMode = "auto" | "ai" | "rule-block" | "rule-ai";

/** Lifecycle of one engine task. Paused means interrupted (e.g. a restart). */
export type SentinelEngineTaskStatus = "queued" | "running" | "done" | "failed" | "blocked" | "aborted" | "paused";

/** One line of the operator's target list: a target plus an optional note. */
export interface SentinelEngineTarget {
	target: string;
	note?: string;
}

/**
 * One step of a scheduled engineering run. The timeline is one-shot: the times
 * are absolute epoch milliseconds, and `timezone` is carried only for display
 * (the browser that created the plan, e.g. Asia/Shanghai).
 */
export type SentinelEngineScheduleAction = "start" | "pause" | "resume" | "deadline";

export type SentinelEngineSchedulePhase = "waiting_start" | "running" | "paused" | "finished";

export type SentinelEngineScheduleFinishReason =
	| "completed"
	| "deadline"
	| "manual"
	| "canceled"
	| "start_failed"
	| "missed"
	| "restart";

/** Persisted plan for one engine; null when the engine was started immediately. */
export interface SentinelEngineSchedule {
	/** IANA zone of the operator when the plan was made; display only. */
	timezone: string;
	startAt: number;
	pauseAt: number | null;
	resumeAt: number | null;
	deadlineAt: number | null;
	/** Start a fresh engineering run each day after the prior run completes. */
	repeatDaily: boolean;
	phase: SentinelEngineSchedulePhase;
	/** Actions already applied, so a restarted scheduler never repeats them. */
	applied: SentinelEngineScheduleAction[];
	finishedReason: SentinelEngineScheduleFinishReason | null;
	finishedAt: number | null;
}

/** Operator input for a schedule; the server fills phase/applied/finished fields. */
export interface SentinelEngineScheduleInput {
	timezone: string;
	startAt: number;
	pauseAt?: number | null;
	resumeAt?: number | null;
	deadlineAt?: number | null;
	repeatDaily?: boolean;
}

/** Per-engine knobs; per-task limits derive from these unless overridden. */
export interface SentinelEngineLimits {
	/** How many tasks of this engine may run at the same time. */
	concurrency: number;
	/** Automatic continuation rounds per task. */
	roundLimit: number;
	/** Total tokens per task; null means no token limit. */
	tokenLimit: number | null;
	/** Wall-clock minutes per task; null means no time limit. */
	timeLimitMin: number | null;
	/** Dispatch attempts allowed per target (the first one counts). */
	maxRetries: number;
}

/**
 * A commander-requested continuation waiting for a worker slot. It is stored on
 * the task row, not in memory, so a service restart while it is queued does not
 * silently drop the instruction.
 */
export interface SentinelEngineTaskContinue {
	/** What the worker should do next, on top of its existing conversation. */
	instruction: string;
	/** Extra automatic rounds; empty means keep the goal's existing criteria. */
	criteria: string[];
	/** Additional continuation rounds to grant, not a total. */
	roundLimit: number;
	requestedAt: number;
}

/** One task the commander dispatched. Executed by its own agent session. */
export interface SentinelEngineTask {
	id: string;
	engineId: string;
	title: string;
	/** Self-contained instructions for the worker, written by the commander. */
	objective: string;
	target: string | null;
	/** Directory inside the project work dir this task owns. */
	workspace: string;
	status: SentinelEngineTaskStatus;
	/** Which dispatch attempt for its target this is; 1 is the first. */
	attempt: number;
	/** Acceptance criteria the commander attached; the worker's goal enforces them. */
	criteria: string[];
	roundLimit: number;
	/**
	 * A requested continuation that has not started yet. While it is set and the
	 * task is queued, the next worker reopens the task's own session file instead
	 * of starting a new conversation.
	 */
	pendingContinue: SentinelEngineTaskContinue | null;
	/**
	 * Which preset agent this task runs as, fixed at dispatch. `presetName` is
	 * copied in rather than resolved from the preset library, so the board still
	 * shows what a finished task ran as after the preset is deleted or renamed.
	 */
	presetId: string | null;
	presetName: string | null;
	/** pi session id of the worker, once it exists. */
	sessionId: string | null;
	startedAt: number | null;
	endedAt: number | null;
	summary: string | null;
	error: string | null;
	usage: SentinelGoalUsage | null;
	/** Findings submitted to the hub while this task ran. */
	vulns: number;
	/**
	 * The task was interrupted by a scheduled pause and should be continued on
	 * the next scheduled resume. A service restart clears this: safe restart
	 * policy leaves interruption recovery to the operator.
	 */
	autoResume: boolean;
}

/**
 * What an engineering run's worker sessions may mount, chosen when the run is
 * created and fixed for its tasks. A worker never toggles these itself: the
 * conversation switches only apply to an ordinary chat.
 */
export interface SentinelEngineCapabilities {
	/** Worker sessions mount the Android toolset (device, apk, frida, capture). */
	droid: boolean;
	/** Worker sessions mount the iOS toolset; independent of Android. */
	ios: boolean;
	/** Worker sessions may read the project's credentials through the credential tools. */
	credentials: boolean;
	/** Private per-executor local blackboard (local_board tool + digest + mirror). Defaults true. */
	localBoard: boolean;
	/** Multi-hive partitioning (多蜂巢分区): members, posts, objects, assignments and Goals are isolated per hive. Defaults false. */
	hives: boolean;
}

/**
 * One task group created from split tasks: at most `concurrency` member runs
 * may occupy a slot (running or paused) at the same time; the rest wait in
 * order and start as slots free up.
 */
export interface SentinelEngineGroup {
	id: string;
	projectId: string;
	projectName: string;
	name: string;
	/** Run kind shared by every member of the group. */
	kind: SentinelEngineKind;
	/** Max member runs occupying a slot (running or paused) at once. */
	concurrency: number;
	status: SentinelEngineGroupStatus;
	/** Why scheduling is paused; null when not paused. */
	pauseNote: string | null;
	createdAt: number;
	/** When scheduling first started; null while a manually saved group waits to start. */
	startedAt: number | null;
	endedAt: number | null;
}

/** An engineering run: Swarm team (new) or read-only legacy commander run. */
export interface SentinelEngine {
	/**
	 * The template the final report is written against, of either kind: it says
	 * whether the report is a Markdown document or a web page. Frozen when the
	 * engine was created or its template last changed. Null on a "team" run with
	 * no template chosen (it then saves only a final conclusion and archives no
	 * report), and on an engagement that predates required templates, which cannot
	 * start until one is chosen.
	 */
	reportTemplate?: AnyReportTemplateSnapshot | null;
	id: string;
	/** Execution architecture: "swarm" for new runs, "legacy" for read-only historical runs. */
	architecture: SentinelEngineArchitecture;
	/** Run kind: "engagement" is a penetration-testing run; "team" is a generic swarm team (蜂群). */
	kind: SentinelEngineKind;
	/** Task description of a "team" run; null for an engagement. */
	brief: string | null;
	/**
	 * Coordinator-only persistent Goal of a Swarm run; null before the coordinator
	 * extracts it, and always null for a legacy run.
	 */
	goal: SentinelTeamGoal | null;
	submissionSource?: string;
	projectId: string;
	projectName: string;
	name: string;
	/** Task group this run belongs to; null when created on its own. */
	groupId?: string | null;
	/** 1-based order inside its task group; null outside a group. */
	groupSeq?: number | null;
	status: SentinelEngineStatus;
	pauseNote: string | null;
	/** Engagement target list; empty for a "team" run. */
	targets: SentinelEngineTarget[];
	/** Command doctrine ids; empty for a "team" run. */
	doctrines: string[];
	/**
	 * Preset agents the coordinator may assign to members. Empty means no restriction:
	 * the brief lists every enabled preset. A non-empty list narrows the choice,
	 * and member creation refuses a preset outside it.
	 */
	presetIds: string[];
	/**
	 * Whether a member may run without a preset, as the default agent.
	 */
	presetOptional: boolean;
	/** Whether this run may use independent verifier members and reviews. Older records without it read as enabled. */
	verifiersEnabled?: boolean;
	limits: SentinelEngineLimits;
	/** How this engine's member commands are gated; see SentinelEngineGateMode. */
	gateMode: SentinelEngineGateMode;
	/**
	 * What this run's member sessions may mount.
	 */
	capabilities: SentinelEngineCapabilities;
	createdAt: number;
	/** When the coordinator first started; null while the plan is still waiting. */
	startedAt: number | null;
	endedAt: number | null;
	/** One-shot schedule; null for engines created with "start now". */
	schedule: SentinelEngineSchedule | null;
	/** Final report markdown, once the coordinator declared the engine done. */
	report: string | null;
	/** Completed report versions, oldest first; bodies are fetched with engine_report_snapshot.version. */
	reportVersions: { version: number; createdAt: number }[];
	/** Explicit reproduction conclusion, when this run reproduces a security fix. */
	reproduction?: CodeReproductionResult | null;
	/** Hive partitions when multi-hive is enabled; empty otherwise and for legacy runs. */
	hives?: SentinelSwarmHive[];
	/** Swarm members; empty for legacy runs. */
	members: SentinelSwarmMember[];
	/** Swarm board objects; empty for legacy runs. */
	objects: SentinelSwarmObject[];
	/** Swarm assignments; empty for legacy runs. */
	assignments: SentinelSwarmAssignment[];
	/** Swarm candidate artifacts; empty for legacy runs. */
	artifacts: SentinelSwarmArtifact[];
	/** Swarm independent reviews; empty for legacy runs. */
	reviews: SentinelSwarmReview[];
	/** Total blackboard posts recorded for this Swarm run. */
	postCount: number;
	/** Legacy tasks, populated only for read-only historical runs; empty for Swarm runs. */
	tasks: SentinelEngineTask[];
}

/**
 * One step of the coordinator's decision log or a member's process, in the same
 * shape as the sub-agent events so the console can render both alike.
 */
export type SentinelEngineEvent = SentinelSubagentEvent;

// ---------------------------------------------------------------------------
// Playbooks (打法库)
// ---------------------------------------------------------------------------

/**
 * When a playbook is brought in. Every line of `all` must appear in the text of
 * a tool call, and at least one line of `any` when `any` is not empty. A line
 * is a keyword (not case-sensitive), `@` plus the name of a built-in signal, or
 * `re:` plus a regular expression.
 */
export interface SentinelPlaybookMatch {
	all: string[];
	any: string[];
}

/** One playbook card: when it applies, the short hint, and the full text behind `playbook_read`. */
export interface SentinelPlaybook {
	id: string;
	name: string;
	/** One line on when the playbook applies; the supervisor reads it to judge relevance. */
	when: string;
	tags: string[];
	match: SentinelPlaybookMatch;
	/** What a hint carries: a few hundred characters at most. */
	summary: string;
	builtin: boolean;
	/** A disabled card is neither hinted nor returned by `playbook_read`. */
	enabled: boolean;
	createdAt: number;
	updatedAt: number;
}

/** A card with its body, as the settings page edits it. */
export interface SentinelPlaybookView extends SentinelPlaybook {
	text: string;
	/** The body file is gone; the card can still be edited and will write a new one. */
	textMissing: boolean;
}

/** What the settings page sends to create a card, or to update the one with `id`. */
export interface SentinelPlaybookSave {
	id?: string;
	name: string;
	when: string;
	tags?: string[];
	match: SentinelPlaybookMatch;
	summary: string;
	text: string;
	/** Defaults to true on create, and to the stored value on update. */
	enabled?: boolean;
}

/** One card a piece of text matched in the settings page's try-out box. */
export interface SentinelPlaybookTestHit {
	id: string;
	name: string;
	/** The text around the first condition that matched, so the operator sees why. */
	evidence: string;
}

export interface SentinelPlaybookTestResult {
	hits: SentinelPlaybookTestHit[];
}

/** A built-in signal a trigger names with `@`. The patterns stay in the console; only names and labels are sent. */
export interface SentinelPlaybookSignal {
	name: string;
	/** What it recognises, in the console's language. */
	label: string;
}

// ---------------------------------------------------------------------------
// Supervisor (观察 / 介入)
// ---------------------------------------------------------------------------

/** Two operator-visible modes. Both only observe; intervention never blocks. */
export type SentinelSupervisorMode = "observe" | "intervene";

/** How the supervisor weights its attention; never relaxes safety rules. */
export type SentinelSupervisorStrategy = "steady" | "validation" | "offensive" | "stealth" | "guarded";

/** One operator-defined strategy: a named overlay on top of a base preset. */
export interface SentinelSupervisorCustomStrategy {
	id: string;
	name: string;
	base: SentinelSupervisorStrategy;
	/** Short line shown in the picker. */
	description: string;
	/** Extra focus/advice guidance; cannot relax safety rules. */
	instructions: string;
	createdAt: number;
	updatedAt: number;
}

/** How a pending intervention is delivered when the mode is intervene. */
export type SentinelSupervisorDelivery = "auto" | "confirm";

export type SentinelSupervisorStatus = "waiting" | "running" | "stopped" | "error";

export type SentinelSupervisorProgress = "advancing" | "stalled" | "looping" | "unknown";

export type SentinelSupervisorTrigger =
	| "batch"
	| "duplicate"
	| "no-progress"
	| "error-streak"
	| "long-call"
	| "manual"
	| "settled"
	/** A tool call matched a playbook card the supervisor has not judged yet. */
	| "knowledge-cue";

export type SentinelSupervisorAdviceStatus = "pending" | "sent" | "ignored";

/** A strategy selected for one conversation: a preset base or a saved custom strategy. */
export interface SentinelSupervisorStrategyRef {
	strategy: SentinelSupervisorStrategy;
	customStrategyId: string | null;
}

/** A resolved strategy snapshot carried with a live view or an audit row. */
export interface SentinelSupervisorStrategyEntry extends SentinelSupervisorStrategyRef {
	name: string;
	instructions: string;
}

/** Global settings shown under 设置 → 模型. */
export interface SentinelSupervisorConfig {
	/** Master switch; the per-conversation arm remains the actual gate. */
	enabled: boolean;
	batchToolCalls: number;
	duplicateThreshold: number;
	noProgressCalls: number;
	errorStreak: number;
	longToolCallMs: number;
	timeoutMs: number;
	redactSecrets: boolean;
	/** Default for a new conversation; the operator can override it before arming. */
	defaultStrategy: SentinelSupervisorStrategy;
	/** Ordered default selection for a new conversation; can contain several strategies. */
	defaultStrategies?: SentinelSupervisorStrategyRef[];
	/** Global operator-defined strategies, available in every project. */
	customStrategies: SentinelSupervisorCustomStrategy[];
	/** When set, a new conversation defaults to this custom strategy. */
	defaultCustomStrategyId: string | null;
}

/** One endpoint/test pair the supervisor inferred from an episode. */
export interface SentinelSupervisorTested {
	target: string;
	test: string;
	result: string;
}

/** Compact observation of one tool call; full output stays in the session file. */
export interface SentinelSupervisorCall {
	callId: string;
	at: number;
	tool: string;
	args: string;
	status: "ok" | "error" | "running";
	durationMs: number | null;
	outputBytes: number;
	outputHash: string;
	outputHead: string;
	outputTail: string;
	httpStatus: number | null;
	newEndpoints: string[];
	newParams: string[];
	/** A new endpoint, parameter, or tool-reported finding landed on this call. */
	newEvidence: boolean;
	signals: string[];
}

export interface SentinelSupervisorUsage {
	input: number;
	output: number;
	total: number;
}

/** What the supervisor asks the main agent to do; only intervene mode sends it. */
export interface SentinelSupervisorAdviceDraft {
	needed: boolean;
	reason: string;
	doNotRepeat: string[];
	nextActions: string[];
}

/** One structured episode produced from a batch of calls. */
export interface SentinelSupervisorEpisode {
	id: string;
	sessionId: string;
	seq: number;
	at: number;
	trigger: SentinelSupervisorTrigger;
	phase: string;
	intent: string;
	actions: string[];
	outcomes: string[];
	tested: SentinelSupervisorTested[];
	deadEnds: string[];
	newEvidence: string[];
	openQuestions: string[];
	nextCandidates: string[];
	duplicateSignals: string[];
	progress: SentinelSupervisorProgress;
	confidence: number;
	advice: SentinelSupervisorAdviceDraft | null;
	model: string | null;
	usage: SentinelSupervisorUsage | null;
	error: string | null;
	durationMs: number;
	/** The playbook cards this episode offered the supervisor; absent on episodes older than playbooks. */
	knowledgeCandidates?: string[];
	/** The offered cards the supervisor judged relevant to what the agent is doing. */
	knowledge?: string[];
}

/** The playbook card a knowledge hint names. */
export interface SentinelSupervisorAdvicePlaybook {
	id: string;
	name: string;
}

/**
 * One intervention record, whether auto-sent or awaiting operator confirmation.
 * A knowledge hint is an advice record too; only a hint carries `playbooks`.
 */
export interface SentinelSupervisorAdvice {
	id: string;
	sessionId: string;
	episodeId: string;
	at: number;
	delivery: SentinelSupervisorDelivery;
	status: SentinelSupervisorAdviceStatus;
	text: string;
	sentAt: number | null;
	playbooks?: SentinelSupervisorAdvicePlaybook[];
}

/** The rolling state, merged deterministically from episodes. */
export interface SentinelSupervisorState {
	phase: string;
	intent: string;
	progress: SentinelSupervisorProgress;
	tested: SentinelSupervisorTested[];
	deadEnds: string[];
	newEvidence: string[];
	openQuestions: string[];
	nextCandidates: string[];
	duplicateSignals: string[];
}

/** Live view of one supervised conversation, carried in the snapshot and pushed live. */
export interface SentinelSupervisorView {
	sessionId: string;
	sessionPath: string | null;
	sessionName: string;
	projectId: string | null;
	projectName: string | null;
	/** Set when this conversation is an engineering task's worker session. */
	engineId: string | null;
	taskId: string | null;
	mode: SentinelSupervisorMode;
	delivery: SentinelSupervisorDelivery;
	strategy: SentinelSupervisorStrategy;
	strategyCustomId: string | null;
	strategyName: string;
	strategyInstructions: string;
	/** Every selected strategy; older persisted sessions omit it. */
	strategies?: SentinelSupervisorStrategyEntry[];
	strategyNote: string;
	status: SentinelSupervisorStatus;
	armedAt: number;
	startedAt: number | null;
	endedAt: number | null;
	model: SentinelResolvedModelView | null;
	state: SentinelSupervisorState;
	episodeCount: number;
	callCount: number;
	lastEpisodeAt: number | null;
	lastCallAt: number | null;
	usage: SentinelSupervisorUsage;
	lastError: string | null;
	running: boolean;
	pendingAdvice: SentinelSupervisorAdvice | null;
	recentCalls: SentinelSupervisorCall[];
	/** Latest supervisor log lines, so a reopened window is not blank. */
	logs: SentinelSupervisorLog[];
}

/** One global-audit row in 工作台 → 监督. */
export interface SentinelSupervisorAuditItem {
	sessionId: string;
	sessionPath: string | null;
	sessionName: string;
	projectId: string | null;
	projectName: string | null;
	/** Engineering provenance; null for an ordinary conversation. */
	engineId: string | null;
	taskId: string | null;
	mode: SentinelSupervisorMode;
	delivery: SentinelSupervisorDelivery;
	strategy: SentinelSupervisorStrategy;
	strategyCustomId: string | null;
	strategyName: string;
	strategyInstructions: string;
	/** Every selected strategy; older persisted sessions omit it. */
	strategies?: SentinelSupervisorStrategyEntry[];
	strategyNote: string;
	status: SentinelSupervisorStatus;
	armedAt: number;
	startedAt: number | null;
	endedAt: number | null;
	updatedAt: number;
	episodeCount: number;
	callCount: number;
	phase: string;
	intent: string;
	progress: SentinelSupervisorProgress;
	adviceCount: number;
	usage: SentinelSupervisorUsage;
	lastError: string | null;
}

export interface SentinelSupervisorAuditStats {
	total: number;
	advancing: number;
	stalled: number;
	looping: number;
	stopped: number;
	/** Sessions with at least one pending advice. */
	pendingAdvice: number;
}

export interface SentinelSupervisorAuditPage {
	items: SentinelSupervisorAuditItem[];
	total: number;
	page: number;
	pageSize: number;
	stats: SentinelSupervisorAuditStats;
}

/** One supervisor log line, kept for the floating window and the audit detail. */
export interface SentinelSupervisorLog {
	at: number;
	kind: string;
	text: string;
}

export interface SentinelSupervisorDetail {
	session: SentinelSupervisorAuditItem;
	episodes: SentinelSupervisorEpisode[];
	logs: SentinelSupervisorLog[];
	advice: SentinelSupervisorAdvice[];
}

/** Snapshot of the runtime state sent on connect and after state changes. */
export interface SentinelStateSnapshot {
	mode: SentinelMode;
	streaming: boolean;
	cwd: string;
	/** Active project; null means no project is selected and the chat is unavailable. */
	project: SentinelProjectInfo | null;
	model: { provider: string; id: string } | null;
	modelConfigured: boolean;
	/** Reasoning effort for the active session; "off" when the model has no reasoning. */
	thinkingLevel: ThinkingLevel;
	/** Levels the active model accepts, in ascending effort order. */
	availableThinkingLevels: ThinkingLevel[];
	activeSessionId: string | null;
	/** Serialized AgentMessage[] for the active session. */
	messages: unknown[];
	/** Bash commands awaiting an operator decision, oldest first. */
	pendingApprovals: SentinelApprovalRequest[];
	/** Command prefixes (first word) auto-approved this session, e.g. ["nmap"]. */
	allowedPrefixes: string[];
	/** Session ids with an active run (background included). */
	runningSessions: string[];
	/** Sub-agent runs of the active session, newest first, without their process steps. */
	subagents: SentinelSubagentRun[];
	/** Total runs of the active session; `subagents` is only the newest page. */
	subagentTotal: number;
	/** Persistent goal of the active session, with live counters; null when there is none. */
	goal: SentinelGoalView | null;
	/** Operator status of the active session, as a label the agent never sees. */
	sessionStatus: SentinelSessionStatus | null;
	/** The preset agent the active session was created with; null means the default agent. */
	preset: SentinelSessionPresetView | null;
	/**
	 * The modeling run in the active session, with live counters; null when this
	 * session is not modeling. The modeling tools are declared in every agent
	 * session; this says whether a run is in force here.
	 */
	modeling: SentinelModelingState | null;
	/** Which mode applies and how the gatekeeper model is doing. */
	gatekeeper: SentinelGatekeeperView;
	/**
	 * Compaction (or branch summarization) is running for the active session. It
	 * blocks prompts, and a slow model can hold it for minutes, so the console has
	 * to show it and offer a way out.
	 */
	compacting: boolean;
	/** When the current compaction started, for the elapsed time; null when idle. */
	compactionStartedAt: number | null;
	/** Whether the viewed conversation mounts the Android toolset (per session). */
	droidEnabled: boolean;
	/** Whether the viewed conversation mounts the iOS toolset (per session). */
	iosEnabled: boolean;
	credentialsEnabled: boolean;
	/** Whether the viewed conversation has opted into report submission and evidence tools. */
	reportsEnabled: boolean;
	/** The template the viewed conversation's reports are written against, with its kind; null while no template is chosen. */
	reportTemplate?: {
		id: string;
		name: string;
		revision: string;
		kind: ReportTemplateKind;
	} | null;
	/** Supervision of the viewed conversation; null when it was never armed. */
	supervisor: SentinelSupervisorView | null;
	/** Global supervision settings shown under 设置 → 模型. */
	supervisorConfig: SentinelSupervisorConfig;
}

/** A point the conversation can branch from. */
export interface SentinelForkPoint {
	entryId: string;
	text: string;
}

/** Client-to-server messages. */
export type SentinelClientMessage =
	| {
			type: "prompt";
			text: string;
			streamingBehavior?: "steer" | "followUp";
			images?: ImageContent[];
			notify?: boolean;
	  }
	| { type: "abort" }
	| { type: "compact" }
	/** Cancel a compaction that is still running (a stalled model request). */
	| { type: "abort_compaction" }
	| {
			type: "start_goal";
			objective: string;
			/** One criterion per line; empty means the operator left them out. */
			criteria?: string[];
			roundLimit: number;
	  }
	| { type: "pause_goal" }
	| { type: "resume_goal"; extraRounds?: number }
	| { type: "clear_goal" }
	| { type: "set_thinking_level"; level: ThinkingLevel }
	/** Sets the active session's own mode; null makes it follow the global default. */
	| { type: "set_mode"; mode: SentinelMode | null }
	/** Sets the console-wide default every session without an override follows. */
	| { type: "set_global_mode"; mode: SentinelMode }
	| {
			type: "decide";
			decision: { id: string; approved: boolean; command?: string; alwaysAllowPrefix?: boolean };
	  }
	| { type: "decide_all"; approved: boolean }
	| { type: "allow_prefix"; prefix: string }
	| { type: "remove_allowed_prefix"; prefix: string }
	| { type: "new_session"; presetId?: string }
	/** Re-brief the viewed session; `presetId: null` drops back to the default agent. */
	| { type: "set_session_preset"; presetId: string | null }
	| { type: "switch_session"; path: string }
	| { type: "rename_session"; path: string; name: string }
	| { type: "set_session_status"; path?: string; status: SentinelSessionStatus | null }
	| { type: "delete_session"; path: string }
	| { type: "list_sessions" }
	| { type: "navigate"; entryId: string; summarize?: boolean }
	| { type: "rename_branch"; entryId: string; label: string }
	| { type: "get_tree" }
	| { type: "get_state" }
	| { type: "get_model_library" }
	/** Create (`id` omitted) or update one library entry. `apiKey: null` keeps the stored key. */
	| {
			type: "save_model_entry";
			id?: string;
			name: string;
			baseUrl: string;
			apiKey: string | null;
			modelId: string;
			/**
			 * When present this is the complete capability declaration: fields the
			 * object omits are cleared. Omitted entirely means "keep what is stored".
			 */
			capabilities?: SentinelModelCapabilities;
	  }
	/** Look up same-id entries in pi's built-in catalog, for the editor's fill button. */
	| { type: "lookup_model_defaults"; modelId: string; baseUrl: string }
	/**
	 * Channels (providers) in pi's built-in catalog. `query` also matches model
	 * names, so searching "claude" finds Anthropic. `requestId` keeps several
	 * keystrokes from racing.
	 */
	| { type: "list_model_channels"; requestId: number; query: string }
	/** Every catalog model of one channel, fetched after the channel is picked. */
	| { type: "list_channel_models"; requestId: number; provider: string }
	| { type: "remove_model_entry"; id: string }
	| { type: "duplicate_model_entry"; id: string }
	/** Point a role at an entry id, at "follow-main", or (main only) at null. */
	| { type: "set_model_role"; role: SentinelModelRoleName; target: string | null }
	| { type: "set_reviewer_auto"; enabled: boolean }
	/** Probe one library entry with a plain chat request. */
	| { type: "test_model_entry"; id: string }
	| { type: "get_permissions" }
	| { type: "save_permissions"; config: SentinelPermissionsConfig }
	| { type: "get_notify_config" }
	| { type: "save_notify_config"; config: SentinelNotifyConfig }
	| { type: "test_notify"; target: SentinelNotifyTarget }
	| { type: "get_stats" }
	| { type: "list_projects" }
	/** `executorId` links the project to an existing executor; absent creates one for it. */
	| {
			type: "add_project";
			name: string;
			proxyId?: string | null;
			proxyNode?: string;
			executorId?: string;
	  }
	/** What a removal covers: the container only, or the project and its data. */
	| { type: "remove_project"; id: string; confirmName: string; scope: "container" | "data" }
	/** Stop the container deliberately: it stays, but using the project needs an explicit start. */
	| { type: "stop_project"; id: string }
	/** Start (or recreate, when it is gone) the project container. */
	| { type: "start_project"; id: string }
	/** Replace a project's container so changed settings (network mode) apply. */
	| { type: "recreate_project"; id: string }
	| { type: "switch_project"; id: string }
	/** Replace the project's executor container so changed settings apply. */
	| { type: "recreate_executor"; id: string }
	| { type: "stop_executor"; id: string }
	| { type: "start_executor"; id: string }
	| { type: "list_executors" }
	/** `name` plus optional proxy; creates a Docker environment with no projects yet. */
	| {
			type: "add_executor";
			name: string;
			proxyId?: string | null;
			proxyNode?: string;
	  }
	| { type: "rename_executor"; id: string; name: string }
	| { type: "remove_executor"; id: string; confirmName: string }
	/** Set or clear one executor's proxy; `proxyId` absent clears it. */
	| { type: "set_executor_proxy"; executorId: string; proxyId?: string | null; proxyNode?: string }
	/** Move a running executor's node now, and record the choice for later. */
	| { type: "switch_executor_node"; executorId: string; nodeTag: string }
	/** Re-link a project to another executor without moving its work directory. */
	| { type: "set_project_executor"; projectId: string; executorId: string }
	| { type: "list_files"; path: string }
	| { type: "read_file"; path: string }
	| { type: "write_file"; path: string; text: string }
	| { type: "upload_file"; path: string; data: string }
	| { type: "download_file"; path: string }
	| { type: "delete_path"; path: string }
	| { type: "rename_path"; from: string; to: string }
	| { type: "make_directory"; path: string }
	/** Start an async tar.gz of one folder; progress and completion arrive as messages. */
	| { type: "download_folder"; path: string }
	| { type: "cancel_folder_archive"; id: string }
	/** Open (or attach to) the operator's shell in a project container. */
	| { type: "terminal_open"; projectId: string; cols: number; rows: number }
	| { type: "terminal_input"; projectId: string; data: string }
	/** Ends the shell; the panel's 「结束终端」. */
	| { type: "terminal_close"; projectId: string }
	| { type: "list_subagents"; offset?: number; limit?: number }
	| { type: "get_subagent"; id: string }
	| { type: "abort_subagent"; id: string }
	| { type: "steer_subagent"; id: string; text: string }
	/** `withIds` also returns the id of every match, for selecting a whole filtered result. */
	| { type: "list_vulns"; filters?: SentinelVulnFilters; page?: number; pageSize?: number; withIds?: boolean }
	| { type: "get_vuln"; id: string }
	| { type: "update_vuln"; id: string; patch: SentinelVulnUpdate }
	/**
	 * How much a deletion would take with the records, for the dialog. `purge` asks
	 * what erasing them from the recycle bin would take, instead of moving them there.
	 */
	| { type: "preview_vuln_delete"; ids: string[]; purge?: boolean }
	/** Move records to the project's recycle bin, where the operator restores or erases them. */
	| { type: "delete_vulns"; ids: string[] }
	/** Put records back from the recycle bin. */
	| { type: "restore_vulns"; ids: string[] }
	/** Erase records for good. Only records already in the recycle bin are erased. */
	| { type: "purge_vulns"; ids: string[] }
	| { type: "export_vulns"; filters?: SentinelVulnFilters }
	/** `force` is the hub's manual re-review: it overwrites an already-settled verdict. */
	| { type: "retry_vuln_review"; id: string; force?: boolean }
	| { type: "review_confirmed_vulns" }
	/**
	 * Open a new conversation that retests these findings: the agent re-runs each
	 * record's POC and reports what it found on the record's timeline. Status,
	 * severity and CVSS are left for the operator to change afterwards.
	 */
	| { type: "retest_vulns"; ids: string[] }
	/**
	 * Run a record's POC in its project's container, in a process of its own. A run
	 * of it that is already going is joined instead of started twice. `cols` and
	 * `rows` are the size of the terminal the output is shown in.
	 */
	| { type: "run_vuln_poc"; id: string; cols: number; rows: number }
	/** Input for a running POC, as typed: a question the script asks is answered with it. */
	| { type: "vuln_poc_input"; runId: string; data: string }
	/** Stop a running POC: an interrupt first, a kill if the script does not end. */
	| { type: "stop_vuln_poc"; runId: string }
	| { type: "list_assets"; filters?: SentinelAssetFilters; page?: number; pageSize?: number }
	| { type: "get_asset"; id: string }
	| { type: "update_asset"; id: string; patch: SentinelAssetUpdate }
	/** How much deleting these assets would take with them, for the dialog. */
	| { type: "preview_asset_delete"; ids: string[] }
	| { type: "delete_assets"; ids: string[] }
	| { type: "export_assets"; filters?: SentinelAssetFilters; format?: SentinelAssetExportFormat }
	| { type: "list_pocs"; filters?: SentinelPocFilters; page?: number; pageSize?: number }
	| { type: "get_poc"; id: string }
	| { type: "delete_poc"; id: string }
	| { type: "list_poc_sources" }
	/** Create or update a source; an empty `headerValue` keeps the stored one. */
	| { type: "save_poc_source"; source: SentinelPocSourceSave }
	| { type: "delete_poc_source"; id: string }
	| { type: "sync_poc_source"; id: string }
	/** One-click official sync: create the built-in official source if missing, then sync it. */
	| { type: "sync_official_pocs" }
	| { type: "get_environment" }
	| { type: "check_environment" }
	| { type: "build_image"; sources?: SentinelSources }
	| { type: "abort_image_build" }
	| { type: "set_sources"; sources: SentinelSources }
	| { type: "set_container_network"; network: SentinelContainerNetwork }
	| { type: "get_proxy_config" }
	/** Create or update one profile; `id` absent creates. */
	| { type: "save_proxy"; proxy: SentinelProxyInput }
	/** Re-read one profile's subscription: fetch, parse, cache. */
	| { type: "refresh_proxy_subscription"; id: string }
	/** Which node a subscription profile should use. */
	| { type: "set_proxy_node"; id: string; nodeTag: string }
	/** Measure every node of one subscription against a URL. */
	| { type: "test_proxy_nodes"; id: string; url: string }
	/**
	 * Fetch a URL through one profile's exit, in a throwaway container. The result
	 * is stored on the profile and arrives with the next `proxy_config`.
	 */
	| { type: "test_proxy_connection"; id: string; url: string }
	| { type: "delete_proxy"; id: string }
	/** Which profile a project without a choice of its own follows; null = none. */
	| { type: "set_default_proxy"; id: string | null }
	/** The sing-box image every sidecar runs. */
	| { type: "set_proxy_image"; image: string }
	/** Pull that image. */
	| { type: "pull_singbox_image" }
	/** Set or clear one project's proxy; `proxyId` absent clears it. */
	| { type: "set_project_proxy"; projectId: string; proxyId?: string | null; proxyNode?: string }
	/** Move a running project's node now, and record the choice for later. */
	| { type: "switch_project_node"; projectId: string; nodeTag: string }
	| { type: "get_asset_config" }
	/** Save one platform's switch and key; the key is write-only. */
	| { type: "save_asset_platform"; platform: SentinelAssetPlatformInput }
	| { type: "set_asset_query_limit"; limit: number }
	/**
	 * Probe one platform without saving anything. `key` and `baseUrl` override
	 * the stored values so they can be verified before they are written.
	 */
	| { type: "test_asset_platform"; platform: SentinelAssetPlatform; key?: string; baseUrl?: string }
	| { type: "get_websearch_config" }
	/** Add or update one pool key; the key material is write-only. */
	| { type: "save_websearch_key"; key: SentinelWebSearchKeyInput }
	| { type: "delete_websearch_key"; id: string }
	| { type: "set_websearch_query_limit"; limit: number }
	/** Probe one pool key without saving; `key` overrides the stored secret, `provider` selects the service for a draft key. */
	| { type: "test_websearch_key"; id?: string; key?: string; provider?: SentinelWebSearchProvider }
	| { type: "get_mcp_servers" }
	/** Add or replace one custom MCP server. The name is the identity; renaming is delete + add. */
	| { type: "save_mcp_server"; server: SentinelMcpServerInput }
	| { type: "delete_mcp_server"; name: string }
	/**
	 * Flip one server's switch from the permissions page, which lists the same servers.
	 * It sends the one field rather than a whole entry, so a page holding a stale copy of
	 * a URL or a token cannot write that copy back over the stored one.
	 */
	| { type: "set_mcp_server_enabled"; name: string; enabled: boolean }
	/**
	 * Probe one server without saving anything, so a draft can be checked before it
	 * is written. `draft` overrides the stored entry; without it the stored one is probed.
	 */
	| { type: "test_mcp_server"; name: string; draft?: SentinelMcpServerInput }
	| { type: "get_plugins" }
	/** Add or update one host. An empty token keeps the stored one. */
	| { type: "save_plugin_host"; host: SentinelPluginHostInput }
	| { type: "delete_plugin_host"; id: string }
	| { type: "test_plugin_host"; id: string }
	/** Read an uploaded plugin package (zip, or a bare plugin.json); nothing is installed yet. */
	| { type: "inspect_plugin_package"; name: string; data: string }
	| {
			type: "install_plugin";
			hostId: string;
			manifest: SentinelPluginManifest;
			/** The uploaded zip, base64. The host extracts and builds it. */
			package: string;
			/** Explicit consent to run the Dockerfile on the plugin host. */
			allowBuild: boolean;
			allowHostNetwork: boolean;
			allowPrivileged: boolean;
			config: Record<string, string>;
	  }
	| { type: "uninstall_plugin"; hostId: string; pluginId: string; purge: boolean }
	| { type: "start_plugin"; hostId: string; pluginId: string }
	| { type: "stop_plugin"; hostId: string; pluginId: string }
	| { type: "set_plugin_enabled"; hostId: string; pluginId: string; enabled: boolean }
	/** Pin or unpin a plugin's UI on the console sidebar (local preference). */
	| { type: "set_plugin_sidebar"; hostId: string; pluginId: string; pinned: boolean }
	| { type: "list_official_plugins" }
	| { type: "get_plugin_build_log"; hostId: string; pluginId: string }
	/** Install a package bundled with the console; the server supplies manifest and bytes. */
	| {
			type: "install_official_plugin";
			hostId: string;
			pluginId: string;
			allowBuild: boolean;
			allowHostNetwork: boolean;
			allowPrivileged: boolean;
			config: Record<string, string>;
	  }
	/** Empty secret values keep the stored secret; other empty values clear the key. */
	| { type: "save_plugin_config"; hostId: string; pluginId: string; values: Record<string, string> }
	| { type: "get_plugin_logs"; hostId: string; pluginId: string }
	| { type: "list_plugin_artifacts"; hostId: string; pluginId: string }
	/** Pull one artifact into the active project's evidence directory. */
	| { type: "fetch_plugin_artifact"; hostId: string; pluginId: string; path: string }
	/** The plugin's own frontend was opened; recorded in the audit log. */
	| { type: "plugin_ui_open"; hostId: string; pluginId: string }
	/** One bridge call from the plugin frontend; the server validates the method. */
	| {
			type: "plugin_ui_call";
			requestId: string;
			hostId: string;
			pluginId: string;
			method: string;
			params: unknown;
	  }
	| { type: "list_engines" }
	| { type: "engine_create"; input: SentinelEngineCreateInput }
	/**
	 * Create one task group from split tasks. All inputs are validated first and
	 * the group and its queued member runs are written in one transaction.
	 */
	| {
			type: "engine_group_create";
			/** Task group name, trimmed; required. */
			name: string;
			/** Max member runs occupying a slot (running or paused), 1..inputs.length. */
			concurrency: number;
			/** One create input per task, in queue order; at least 2. Must not set schedule or manualStart. */
			inputs: SentinelEngineCreateInput[];
			/** "manual" saves the group pending; omitted or "now" starts dispatching immediately. */
			start?: "now" | "manual";
	  }
	/** Change a task group's concurrency cap; raising fills slots now, lowering waits for natural ends. */
	| { type: "engine_group_set_concurrency"; id: string; concurrency: number }
	/** Pause group scheduling only: running tasks keep running, no queued task starts. */
	| { type: "engine_group_pause"; id: string }
	/** Start a saved task group or resume its paused scheduling, filling free slots in order. */
	| { type: "engine_group_resume"; id: string }
	/** Stop a task group: stop running/paused members and cancel queued members; cannot be resumed. */
	| { type: "engine_group_stop"; id: string }
	/** Delete an ended or stopped task group together with all its member runs. */
	| { type: "engine_group_delete"; id: string }
	/** Start the selected queued members within the group's free concurrency slots, in group order. */
	| { type: "engine_group_start_members"; id: string; ids: string[] }
	/** Resume the selected paused members of a task group; the group's scheduling state is unchanged. */
	| { type: "engine_group_resume_members"; id: string; ids: string[] }
	/** Pause the selected running members of a task group; paused members keep occupying slots. */
	| { type: "engine_group_pause_members"; id: string; ids: string[] }
	/** Terminate the selected queued, running or paused members of a task group; freed slots refill and stopped members cannot resume. */
	| { type: "engine_group_abort_members"; id: string; ids: string[] }
	/** Change an engine's command gate; refused while a member is working. */
	| { type: "engine_set_gate_mode"; id: string; gateMode: SentinelEngineGateMode }
	/**
	 * Replace this engine's preset whitelist. An empty list means "no restriction":
	 * the coordinator may give any enabled preset to a member.
	 */
	| { type: "engine_set_presets"; id: string; presetIds: string[] }
	/**
	 * Whether a member may be added without a preset, running as the default
	 * agent. False means every member must be given one of the allowed presets,
	 * and adding one without it is refused with the list of choices.
	 */
	| { type: "engine_set_preset_optional"; id: string; optional: boolean }
	/**
	 * Replace the template the engine's final report is written against; the
	 * template's kind says whether the report is a Markdown document or a web
	 * page. Refused while the engine runs or after it finished: a running
	 * coordinator already holds its template, and a finished report has been written.
	 */
	/**
	 * Replace the template the engine's final report is written against; the
	 * template's kind says whether the report is a Markdown document or a web
	 * page. Refused while the engine runs or after it finished: a running
	 * coordinator already holds its template, and a finished report has been written.
	 */
	| { type: "engine_set_report_template"; id: string; templateId: string }
	| { type: "engine_pause"; id: string }
	| { type: "engine_resume"; id: string }
	| { type: "engine_abort"; id: string }
	/** Replace the plan of an engine that has not started yet. */
	| { type: "engine_set_schedule"; id: string; schedule: SentinelEngineScheduleInput }
	/** Stop the plan without stopping a run that is already in progress. */
	| { type: "engine_cancel_schedule"; id: string }
	| { type: "engine_delete"; id: string }
	| { type: "engine_add_targets"; id: string; targets: string }
	/** Operator steering requirement sent to the Swarm coordinator. */
	| { type: "engine_steer_coordinator"; id: string; text: string; replaceBrief?: boolean }
	/** Fetch the Swarm blackboard posts, deliveries, and resource locks for one engine. */
	| { type: "engine_board"; id: string }
	/** Fetch one Swarm member's raw execution events (tool calls and status transitions). */
	| { type: "engine_member_events"; memberId: string }
	/** Fetch one Swarm executor's private local blackboards, read-only, for the operator's view. */
	| { type: "engine_local_board"; memberId: string }
	/** Open one Swarm member's persisted conversation in the chat view. */
	| { type: "engine_open_member_session"; memberId: string }
	/** Read-only legacy task execution events. */
	| { type: "engine_task_events"; taskId: string }
	/** Open a legacy task's persisted conversation in the chat view. */
	| { type: "engine_open_task_session"; taskId: string }
	/** Read coordinator / legacy commander execution events. */
	| { type: "engine_commander_events"; id: string }
	| { type: "engine_report_snapshot"; id: string; version?: number }
	| { type: "list_doctrines" }
	| {
			type: "save_doctrine";
			input: {
				id?: string;
				name: string;
				text: string;
				nameHint?: string;
				targetsHint?: string;
				defaultCapabilities?: Partial<SentinelEngineCapabilities>;
			};
	  }
	| { type: "delete_doctrine"; id: string }
	| { type: "list_presets" }
	/**
	 * Create or update a preset agent. `id` is present only when updating: the id
	 * is generated from the name, so the client never invents one.
	 */
	| {
			type: "save_preset";
			input: {
				id?: string;
				name: string;
				description?: string;
				tags?: string[];
				/** The composer hint while this preset is active; omitted or empty keeps the default. */
				placeholder?: string;
				text: string;
				enabled?: boolean;
			};
	  }
	| { type: "delete_preset"; id: string }
	| { type: "set_preset_enabled"; id: string; enabled: boolean }
	/** Export the selected presets, or all of them when `ids` is omitted. */
	| { type: "export_presets"; ids?: string[] }
	/** Import an export file's text; existing presets are never overwritten. */
	| { type: "import_presets"; content: string }
	| { type: "get_gatekeeper_config" }
	| { type: "get_command_rules" }
	| { type: "set_ui_language"; language: UiLanguage }
	| { type: "save_gatekeeper_config"; config: SentinelGatekeeperConfig }
	/** Replaces the rules and their settings; only what differs from the defaults is stored. */
	| { type: "save_command_rules"; rules: SentinelCommandRules }
	/** Runs one command past the stored rules and reports what would happen; nothing is executed. */
	| { type: "test_command_rules"; command: string }
	| { type: "get_playbooks" }
	/** Creates a playbook card, or replaces the one with `id`. */
	| { type: "save_playbook"; playbook: SentinelPlaybookSave }
	| { type: "delete_playbook"; id: string }
	/** Runs a piece of text past the stored cards' triggers; nothing is executed and no hint is sent. */
	| { type: "test_playbooks"; text: string }
	/**
	 * Probes whatever the 守门模型 role resolves to. Without `concurrency` it is
	 * one connectivity check; with it, that many real judgments go out at once
	 * (clamped to 1–20) and the answer says how many answered and how fast.
	 */
	| { type: "test_judge"; concurrency?: number }
	| { type: "gate_audit_query"; filter?: SentinelGateFilter; page?: number; pageSize?: number }
	| { type: "gate_audit_stats"; filter?: SentinelGateFilter }
	/** Arm supervision before the conversation's first message. */
	| {
			type: "supervisor_arm";
			mode: SentinelSupervisorMode;
			delivery: SentinelSupervisorDelivery;
			strategy: SentinelSupervisorStrategy;
			/** Multiple selections; takes precedence over the legacy singular fields. */
			strategies?: SentinelSupervisorStrategyRef[];
			/** Set when the operator picked a saved custom strategy. */
			customStrategyId?: string | null;
			/** Optional operator note, capped at 200 characters. */
			note?: string;
	  }
	| { type: "supervisor_stop" }
	/** Change the per-conversation mode/delivery; applies to the next episode. */
	| {
			type: "supervisor_set_mode";
			mode: SentinelSupervisorMode;
			delivery: SentinelSupervisorDelivery;
	  }
	/** Change the per-conversation strategy; applies to the next episode. */
	| {
			type: "supervisor_set_strategy";
			strategy: SentinelSupervisorStrategy;
			customStrategyId?: string | null;
			strategies?: SentinelSupervisorStrategyRef[];
			note?: string;
	  }
	| { type: "supervisor_run_now" }
	/** Full output of one call, read from the session file by callId. */
	| { type: "supervisor_call_output"; callId: string }
	| {
			type: "supervisor_audit";
			page?: number;
			pageSize?: number;
			projectId?: string;
			/** Keep only the worker sessions of this engineering run. */
			engineId?: string;
			taskId?: string;
			search?: string;
			mode?: SentinelSupervisorMode;
			progress?: SentinelSupervisorProgress;
			strategy?: SentinelSupervisorStrategy;
			customStrategyId?: string;
	  }
	| { type: "supervisor_detail"; sessionId: string }
	| { type: "supervisor_advice_action"; id: string; action: "send" | "ignore" }
	| { type: "save_supervisor_config"; config: SentinelSupervisorConfig }
	| { type: "test_supervisor" }
	/**
	 * Start business modeling in the viewed session. No payload: it only sends
	 * the modeling instruction to the agent, which decides from what the project
	 * holds whether to restore interfaces from traffic, read the source, or do
	 * both. The record is opened by the agent's first submission.
	 */
	| { type: "start_modeling" }
	/** End the run in the viewed session (the operator's own way out). */
	| { type: "end_modeling" }
	/** The Android device page: pull the full gateway state. */
	| { type: "droid_state" }
	| { type: "droid_token_create"; label: string }
	| { type: "droid_token_delete"; id: string }
	| { type: "droid_device_rename"; id: string; name: string }
	| { type: "droid_device_remove"; id: string }
	| { type: "droid_set_enabled"; enabled: boolean }
	| { type: "droid_set_listen"; host: string; port: number }
	/** The iOS device page: same listener controls, same token list. */
	| { type: "ios_set_listen"; host: string; port: number }
	/** Set the console-wide Frida port shared by Android and iOS (default 27042). */
	| { type: "set_frida_port"; port: number }
	| { type: "ios_state" }
	| { type: "ios_token_create"; label: string }
	| { type: "ios_token_delete"; id: string }
	| { type: "ios_device_rename"; id: string; name: string }
	| { type: "ios_device_remove"; id: string }
	| { type: "ios_set_enabled"; enabled: boolean }
	| { type: "credentials_set_enabled"; enabled: boolean }
	/**
	 * Turning reports on takes a template, and nothing is chosen by default:
	 * `templateId` names one, of either kind, unless the conversation froze one
	 * earlier, which turning reports back on resumes. Naming another replaces it.
	 */
	| { type: "reports_set_enabled"; enabled: boolean; templateId?: string }
	| { type: "credentials_verify"; projectId: string; refs: { id: string; revision: string }[] }
	/** Close a record from the page, for a run whose session is no longer loaded. */
	| { type: "end_api_model"; id: string }
	| { type: "list_api_models"; filters?: SentinelApiModelFilters }
	| { type: "get_api_model"; id: string }
	| { type: "delete_api_model"; id: string }
	/**
	 * Render one run as a downloadable file; the browser turns it into a
	 * download. `json` and `yaml` are the interface document; `record` and
	 * `markdown` are the whole run, both halves.
	 */
	| { type: "export_api_model"; id: string; format: "json" | "yaml" | "record" | "markdown" }
	/** Open-source watch: every monitor of every project; the page filters. */
	| { type: "list_code_monitors" }
	/** Probe a repository's branches before a monitor exists, for the multi-select. */
	| {
			type: "code_monitor_branches";
			requestId: number;
			projectId: string;
			url: string;
			/** An existing monitor lets the server reuse its stored token. */
			monitorId?: string;
			token?: string;
			apiBaseUrl?: string;
	  }
	| { type: "create_code_monitor"; input: SentinelCodeMonitorInput }
	| { type: "scan_code_history"; input: SentinelCodeOneShotInput }
	| { type: "update_code_monitor"; id: string; input: SentinelCodeMonitorInput }
	| { type: "delete_code_monitor"; id: string }
	| { type: "delete_code_monitors"; ids: string[] }
	| { type: "import_code_monitors"; inputs: SentinelCodeMonitorInput[] }
	| { type: "get_code_monitor_import" }
	| { type: "dismiss_code_monitor_import" }
	| {
			type: "list_code_activity";
			requestId: number;
			projectId: string;
			filter: SentinelCodeActivityFilter;
			/** Optional vuln-category narrowing on top of the status filter. */
			category?: SentinelVulnCategory | null;
			tag?: CodeVulnTag | null;
			search?: string;
			page: number;
			pageSize: number;
	  }
	| { type: "check_code_monitor"; id: string; trigger?: SentinelCodeCheckTrigger }
	| { type: "get_code_monitor"; id: string }
	/** Start a reproduction engine for one confirmed finding. */
	| { type: "dispatch_code_commit"; id: string }
	| { type: "ignore_code_commit"; id: string }
	| { type: "rejudge_code_commit"; id: string }
	/** Batch-apply one schedule to several monitors. */
	| {
			type: "set_code_monitors_schedule";
			ids: string[];
			scheduleKind: SentinelCodeScheduleKind;
			intervalMinutes?: number;
			cronExpression?: string | null;
	  }
	/** Batch-apply auto-dispatch settings; an omitted field keeps its current value. */
	| {
			type: "set_code_monitors_dispatch";
			ids: string[];
			autoDispatch?: boolean;
			autoDispatchCategories?: SentinelVulnCategory[] | null;
			autoDispatchTags?: CodeVulnTag[] | null;
	  }
	/** Project-wide check and queue logs, for the troubleshooting tab. */
	| { type: "list_code_monitor_logs"; projectId: string };

/** Server-to-client messages. */
export type SentinelServerMessage =
	| { type: "snapshot"; snapshot: SentinelStateSnapshot }
	| { type: "session_event"; event: AgentSessionEvent }
	| { type: "sessions"; sessions: SentinelSessionListEntry[] }
	| { type: "tree"; tree: SessionTreeNode[]; leafId: string | null; forkPoints: SentinelForkPoint[] }
	/** The whole model screen: library, role assignments, resolved endpoints. */
	| { type: "model_library"; library: SentinelModelLibraryView }
	| { type: "model_defaults"; modelId: string; matches: SentinelBuiltinModelDefaults[] }
	| {
			type: "model_channels";
			requestId: number;
			query: string;
			channels: SentinelBuiltinChannel[];
	  }
	| {
			type: "channel_models";
			requestId: number;
			provider: string;
			presets: SentinelBuiltinModelPreset[];
	  }
	| { type: "model_test_result"; result: SentinelTestResult }
	| {
			type: "permissions";
			config: SentinelPermissionsConfig;
			effectiveSubagent: SentinelPermissionSet;
			presets: SentinelPermissionPreset[];
			tools: SentinelToolInfo[];
	  }
	| { type: "notify_config"; config: SentinelNotifyConfig; status: SentinelNotifyStatus }
	| { type: "notify_test_result"; result: SentinelTestResult }
	| { type: "stats"; stats: SentinelStats }
	| { type: "projects"; projects: SentinelProjectInfo[]; activeProjectId: string | null }
	| { type: "executors"; executors: SentinelExecutorInfo[]; error?: string }
	| { type: "files"; path: string; entries: SentinelFileEntry[] }
	| { type: "file_preview"; preview: SentinelFilePreview }
	| { type: "file_download"; path: string; size: number; data: string; mimeType: string }
	| { type: "file_result"; action: string; path: string; ok: boolean; error?: string }
	| { type: "folder_archive_started"; id: string; path: string; filename: string }
	| { type: "folder_archive_progress"; id: string; bytes: number }
	| { type: "folder_archive_ready"; id: string; filename: string; size: number; warning?: string }
	| { type: "folder_archive_failed"; id?: string; error: string }
	| { type: "folder_archive_cancelled"; id: string }
	/**
	 * The answer to `terminal_open`, and the broadcast when a shell ends. `opened`
	 * carries the scrollback the panel missed while it was closed.
	 */
	| {
			type: "terminal_state";
			projectId: string;
			outcome: "opened" | "failed" | "closed";
			session?: SentinelTerminalSession;
			replay?: string;
			error?: string;
	  }
	| { type: "terminal_output"; projectId: string; data: string }
	| { type: "terminal_exit"; projectId: string; code: number | null }
	| { type: "official_plugins"; plugins: SentinelOfficialPluginView[] }
	| { type: "plugin_build_log"; hostId: string; pluginId: string; log: string }
	| { type: "subagents"; runs: SentinelSubagentRun[]; offset: number; total: number }
	| { type: "subagent_run"; run: SentinelSubagentRun }
	| { type: "subagent_event"; runId: string; event: SentinelSubagentEvent }
	| { type: "subagent_result"; action: string; id: string; ok: boolean; error?: string }
	| {
			type: "vulns";
			items: SentinelVulnSummary[];
			stats: SentinelVulnStats;
			total: number;
			page: number;
			pageSize: number;
			hasMore: boolean;
			/** The id of every match, only when the request asked for it. */
			ids?: string[];
	  }
	/**
	 * A write changed the findings; clients ask again for the page they are
	 * showing. The counts ride along: the sidebar badge and the dashboard show
	 * them without the hub being open.
	 */
	| { type: "vulns_changed"; stats: SentinelVulnStats }
	| { type: "vuln"; vuln: SentinelVulnerability }
	| { type: "vuln_result"; action: string; id?: string; ok: boolean; error?: string }
	| { type: "vuln_delete_preview"; count: number; evidence: number; notes: number }
	| { type: "vulns_deleted"; count: number }
	| { type: "vulns_restored"; count: number }
	| { type: "vulns_purged"; count: number }
	| { type: "vulns_export"; filename: string; markdown: string }
	| { type: "vuln_review_result"; id: string; ok: boolean; error?: string }
	/** A retest conversation was opened for these findings and its run has started. */
	| { type: "vuln_retest_started"; sessionId: string; sessionPath: string; ids: string[]; count: number }
	/**
	 * A POC's process is running. It goes to every console, so one already showing
	 * the record's run follows it. `command` is the record's command as it runs,
	 * pointing at the copy of the script this run wrote; `replay` is the output a
	 * run that was already going has produced so far.
	 */
	| {
			type: "vuln_poc_started";
			runId: string;
			vulnId: string;
			command: string;
			cwd: string;
			startedAt: number;
			replay?: string;
	  }
	/** `run_vuln_poc` could not start anything, and nothing is running for the record. */
	| { type: "vuln_poc_failed"; id: string; error: string }
	| { type: "vuln_poc_output"; runId: string; data: string }
	/** A POC's process ended. `stopped` says the operator ended it, not the script. */
	| { type: "vuln_poc_exit"; runId: string; code: number | null; durationMs: number; stopped: boolean }
	| {
			type: "assets";
			items: SentinelAssetSummary[];
			stats: SentinelAssetStats;
			/** Matches for the current filter, not the page size. */
			total: number;
			page: number;
			pageSize: number;
			hasMore: boolean;
	  }
	/** A write changed the library; clients re-query with their own page. */
	| { type: "assets_changed" }
	| { type: "asset"; detail: SentinelAssetDetail }
	| { type: "asset_result"; action: string; id?: string; ok: boolean; error?: string }
	| { type: "asset_delete_preview"; count: number; records: number; vulns: number }
	| { type: "assets_deleted"; count: number }
	| { type: "assets_export"; filename: string; format: SentinelAssetExportFormat; content: string }
	| {
			type: "pocs";
			items: SentinelPocSummary[];
			stats: SentinelPocStats;
			total: number;
			page: number;
			pageSize: number;
	  }
	| { type: "poc"; poc: SentinelPoc }
	| { type: "poc_result"; action: string; id?: string; ok: boolean; error?: string }
	| { type: "poc_sources"; sources: SentinelPocSource[] }
	| { type: "poc_source_result"; action: string; id?: string; ok: boolean; error?: string }
	| { type: "code_monitors"; monitors: SentinelCodeMonitor[] }
	| { type: "code_monitor_import"; state: SentinelCodeImportState | null }
	| { type: "code_activity"; requestId: number; view: SentinelCodeActivityView }
	| { type: "code_activity_error"; requestId: number; error: string }
	| { type: "code_monitor_detail"; detail: SentinelCodeMonitorDetail }
	/** Answer to `list_code_monitor_logs`: project-wide check and queue history. */
	| {
			type: "code_monitor_logs";
			checks: SentinelCodeCheckLog[];
			jobs: SentinelCodeCheckJob[];
	  }
	/** Answer to `code_monitor_branches`; `error` is set when the probe failed. */
	| { type: "code_monitor_branches"; requestId: number; branches?: string[]; error?: string }
	| {
			type: "code_monitor_result";
			action: string;
			id?: string;
			ok: boolean;
			error?: string;
			/** Extra outcome line, e.g. how many commits a check consumed. */
			detail?: string;
	  }
	| {
			type: "environment";
			report: SentinelEnvReport;
			building: boolean;
			proxyPull?: { pulling: boolean; log: string[] };
	  }
	| { type: "image_build_log"; line: string }
	| { type: "image_build_result"; ok: boolean; error?: string }
	| { type: "sources_saved"; sources: SentinelSources; error?: string }
	| { type: "container_network_saved"; network: SentinelContainerNetwork; error?: string }
	/**
	 * The whole proxy configuration. `error` is the reason the request that
	 * produced it was refused; `push` marks a change the console did not ask for
	 * (a scheduled subscription refresh), which must not release a pending form.
	 */
	| { type: "proxy_config"; config: SentinelProxyConfigView; error?: string; push?: boolean }
	| { type: "singbox_pull_started" }
	| { type: "singbox_pull_log"; line: string }
	| { type: "singbox_pull_result"; ok: boolean; error?: string }
	/**
	 * A project's proxy choice was stored. `applied` says whether a running
	 * sidecar took it now, as opposed to it waiting for the next rebuild.
	 */
	| { type: "project_proxy_saved"; projectId: string; error?: string; applied?: boolean }
	| { type: "executor_proxy_saved"; executorId: string; error?: string; applied?: boolean }
	| { type: "asset_config"; config: SentinelAssetConfigView }
	| { type: "asset_test_result"; platform: SentinelAssetPlatform; result: SentinelTestResult }
	| { type: "websearch_config"; config: SentinelWebSearchConfigView }
	| { type: "websearch_test_result"; result: SentinelTestResult }
	| { type: "mcp_servers"; config: SentinelMcpConfigView }
	| { type: "mcp_test_result"; name: string; result: SentinelMcpTestResult }
	| { type: "plugins"; view: SentinelPluginsView }
	| { type: "plugin_manifest"; manifest: SentinelPluginManifest; source: string }
	| { type: "plugin_logs"; hostId: string; pluginId: string; logs: string }
	| { type: "plugin_artifacts"; hostId: string; pluginId: string; artifacts: SentinelPluginArtifact[] }
	| { type: "plugin_artifact_saved"; hostId: string; pluginId: string; path: string; savedTo: string }
	/** Capability token for the iframe URL, issued after an authenticated open. */
	| { type: "plugin_ui_opened"; token: string }
	| { type: "plugin_ui_result"; requestId: string; ok: boolean; result?: unknown; error?: string }
	| { type: "engines"; engines: SentinelEngine[]; groups: SentinelEngineGroup[] }
	| { type: "engine_update"; engine: SentinelEngine }
	/** One task group changed: scheduling state, concurrency cap, pause note or completion. */
	| { type: "engine_group_update"; group: SentinelEngineGroup }
	| { type: "engine_post"; engineId: string; post: SentinelSwarmPost }
	| { type: "engine_board"; board: SentinelSwarmBoardSnapshot }
	| { type: "engine_member_event"; memberId: string; event: SentinelEngineEvent }
	| { type: "engine_member_events"; memberId: string; events: SentinelEngineEvent[] }
	/** Reply to `engine_local_board`: one executor's private local boards, one per assignment. */
	| { type: "engine_local_board"; memberId: string; boards: SentinelSwarmLocalBoard[] }
	| { type: "engine_commander_event"; engineId: string; event: SentinelEngineEvent }
	/** Reply to `engine_task_events`: a legacy task's stored execution events. Legacy tasks never run again, so there is no live push. */
	| { type: "engine_task_events"; taskId: string; events: SentinelEngineEvent[] }
	| { type: "engine_commander_events"; id: string; events: SentinelEngineEvent[] }
	| { type: "engine_report"; id: string; markdown: string; filename: string }
	| { type: "doctrines"; doctrines: SentinelDoctrineView[] }
	| { type: "doctrine_saved"; doctrine: SentinelDoctrineView; error?: string }
	| { type: "doctrine_deleted"; id: string; ok: boolean; error?: string }
	| { type: "presets"; presets: SentinelPresetView[] }
	| { type: "preset_saved"; preset: SentinelPresetView | null; error?: string }
	| { type: "preset_deleted"; id: string; ok: boolean; error?: string }
	/** The export file's text; the browser turns it into a download. */
	| { type: "presets_export"; filename: string; content: string }
	| {
			type: "presets_imported";
			imported: SentinelPresetView[];
			skipped: Array<{ name: string; reason: string }>;
			error?: string;
	  }
	| { type: "gatekeeper_config"; config: SentinelGatekeeperConfig }
	| { type: "command_rules"; rules: SentinelCommandRules }
	/** The answer to `test_command_rules`: what the stored rules make of that command. */
	| { type: "command_rules_test_result"; result: SentinelCommandRuleTestResult }
	| { type: "playbooks"; playbooks: SentinelPlaybookView[]; signals: SentinelPlaybookSignal[] }
	/** The answer to `test_playbooks`: the cards whose triggers the text matched. */
	| { type: "playbooks_test_result"; result: SentinelPlaybookTestResult }
	| { type: "ui_config"; language: UiLanguage }
	/** The answer to `test_judge`: one sample judgment, or what several sent at once measured. */
	| {
			type: "judge_test_result";
			result: SentinelTestResult;
			/** The raw one-line answer, when one judgment actually came back. */
			raw?: string;
			/** What the run measured, when the test sent more than one judgment. */
			load?: SentinelJudgeLoadReport;
	  }
	| { type: "gate_audit"; page: SentinelGatePage }
	| {
			type: "gate_audit_stats";
			stats: SentinelGateStats;
			/**
			 * Rows per approval bucket, with every filter but `approval` applied.
			 * The tab strip is navigation, not a result: its counts must not
			 * collapse to zero for the tab that is not selected, which is what
			 * happens when the tab's own approval filter is left in.
			 */
			tabCounts: Record<SentinelGateApproval, number>;
	  }
	/** One judgment, streamed live so an open audit page prepends it. */
	| { type: "gate_decision"; decision: SentinelGateDecision }
	| { type: "api_models"; items: SentinelApiModelSummary[] }
	| { type: "api_model"; model: SentinelApiModel; events: SentinelApiModelEvent[] }
	| { type: "api_model_result"; action: string; id?: string; ok: boolean; error?: string }
	| { type: "api_model_export"; filename: string; format: "json" | "yaml" | "record" | "markdown"; text: string }
	| {
			type: "droid_state";
			/** The viewed conversation's switch; device and token lists are global. */
			enabled: boolean;
			devices: DroidDevice[];
			tokens: DroidToken[];
			/** The dedicated reverse listener, when it is bound. */
			listen: { host: string; port: number } | null;
			/** What the operator picked (may differ from `listen` when it failed to bind). */
			listenConfig: { host: string; port: number } | null;
			/** Non-internal IPv4 addresses of the server, for the listen picker. */
			lanIps: string[];
			/** Console-wide frida-server port, shared by Android and iOS tools; default 27042. */
			fridaPort: number;
	  }
	| {
			type: "ios_state";
			/** The viewed conversation's switch; device and token lists are global. */
			enabled: boolean;
			devices: IosDevice[];
			tokens: IosToken[];
			listen: { host: string; port: number } | null;
			listenConfig: { host: string; port: number } | null;
			lanIps: string[];
			/** SHA-256 of the console's leaf certificate, for wss pinning. */
			certPin: string | null;
			/** Console-wide frida-server port, shared by Android and iOS tools; default 27042. */
			fridaPort: number;
	  }
	| { type: "supervisor_state"; supervisor: SentinelSupervisorView | null }
	| {
			type: "supervisor_episode";
			episode: SentinelSupervisorEpisode;
			calls: SentinelSupervisorCall[];
	  }
	| { type: "supervisor_log"; sessionId: string; log: SentinelSupervisorLog }
	| { type: "supervisor_advice"; advice: SentinelSupervisorAdvice }
	| { type: "supervisor_config"; config: SentinelSupervisorConfig }
	| { type: "supervisor_audit"; page: SentinelSupervisorAuditPage }
	| { type: "supervisor_detail"; detail: SentinelSupervisorDetail }
	| {
			type: "supervisor_call_output";
			callId: string;
			text: string;
			truncated: boolean;
			error?: string;
	  }
	| { type: "supervisor_test_result"; result: SentinelTestResult; raw?: string }
	| { type: "error"; message: string };

/**
 * One environment prerequisite. `blocking` items decide whether the console runs
 * at all: Docker is not optional here, because every tool call is a `docker exec`
 * into a project container.
 */
export interface SentinelEnvItem {
	id: string;
	/** Section the item is listed under, e.g. Docker 运行时. */
	group: string;
	label: string;
	status: "ok" | "warn" | "fail" | "skipped";
	detail: string;
	/** What to do about a warn or fail. */
	hint?: string;
	blocking: boolean;
}

/**
 * Base image and package mirrors for the toolbox image build. Empty means the
 * official source; the values are baked into the image at build time.
 */
export interface SentinelSources {
	baseImage: string;
	aptMirror: string;
	pipIndex: string;
	npmRegistry: string;
	goProxy: string;
}

/**
 * Asset-mapping platforms the console can query. All three are read-only
 * internet-wide search engines: the console calls them directly with the
 * operator's key, and the key never enters the project container.
 */
export type SentinelAssetPlatform = "fofa" | "quake" | "hunter";

/**
 * The outcome of the most recent call to one platform, kept for the settings
 * screen so a failure stays visible after the session that hit it is gone.
 */
export interface SentinelAssetStatus {
	/** Epoch milliseconds of the attempt, or null when the platform was never called. */
	at: number | null;
	ok: boolean;
	/** Failure text as the platform or the transport reported it. */
	error?: string;
	/** Quota line as the platform reported it, e.g. "剩余 39366 点". */
	quota?: string;
}

/** One platform as the settings screen shows it; the key itself never leaves the host. */
export interface SentinelAssetPlatformView {
	id: SentinelAssetPlatform;
	label: string;
	/** Operator switch. Off means the platform's tool is not mounted at all. */
	enabled: boolean;
	/** A key is stored. Only this fact is sent to the browser, never the key. */
	hasKey: boolean;
	/** Custom origin or reverse-proxy prefix; empty means the official platform URL. */
	baseUrl: string;
	/**
	 * The key was probed and the platform answered. A platform is only handed to
	 * the agent when this is true, so an unusable key never becomes a tool that
	 * fails on every call.
	 */
	verified: boolean;
	status: SentinelAssetStatus;
}

/** The whole asset-mapping configuration as the console sees it. */
export interface SentinelAssetConfigView {
	platforms: SentinelAssetPlatformView[];
	/**
	 * Queries one session may send across all platforms; 0 means unlimited. The
	 * budget exists because all three platforms meter queries, and an agent
	 * working a large scope can burn a day's quota in minutes.
	 */
	sessionQueryLimit: number;
	/** How many platforms are usable right now (enabled, keyed, and verified). */
	usable: number;
}

/** Saving one platform: the key is write-only and never read back. */
export interface SentinelAssetPlatformInput {
	id: SentinelAssetPlatform;
	enabled: boolean;
	/** null keeps the stored key, "" clears it, anything else replaces it. */
	key: string | null;
	/** undefined keeps the stored URL, "" restores the official URL. */
	baseUrl?: string;
}

/** Web-search providers that can coexist in the key pool. */
export type SentinelWebSearchProvider = "tavily" | "deepseek";

/**
 * Web-search key-pool configuration. The pool can mix Tavily and DeepSeek keys
 * and rotates them by remaining credits/quota, so the view is a list rather
 * than a fixed platform row.
 */
export interface SentinelWebSearchKeyView {
	id: string;
	label: string;
	/** Which service serves this key. */
	provider: SentinelWebSearchProvider;
	enabled: boolean;
	hasKey: boolean;
	/** Whether the last test or call succeeded; informational only and never gates mounting. */
	verified: boolean;
	status: SentinelAssetStatus;
	/** Last 4 characters of the stored key, so rows can be told apart. */
	tail?: string;
	/** Credits left and the cap they relate to, when a usage probe has run. */
	usage?: { remaining: number | null; limit: number | null };
}

export interface SentinelWebSearchConfigView {
	keys: SentinelWebSearchKeyView[];
	sessionQueryLimit: number;
	/** How many keys are usable right now (enabled and keyed). */
	usable: number;
}

/** Add or update one pool key. An absent id adds; a replaced key clears its last status. */
export interface SentinelWebSearchKeyInput {
	id?: string;
	label: string;
	/** Which service serves the key; omitted keeps the stored provider or defaults to tavily. */
	provider?: SentinelWebSearchProvider;
	/** null keeps the stored secret; omitted on add is an error. */
	key?: string | null;
	enabled: boolean;
}

/**
 * How a custom MCP server is reached. `stdio` spawns a command on the console
 * host, outside the project container. `http` talks to a remote streamable-HTTP
 * endpoint, and `sse` to the older HTTP+SSE one, where the server names the
 * message endpoint on a long-lived stream.
 */
export type SentinelMcpTransport = "stdio" | "http" | "sse";

/** Exposure of a server's tools, as the MCP extension accepts it. */
export type SentinelMcpExposure = "codemode" | "deferred" | "direct" | "hidden";

/** The outcome of the last connection attempt, kept for the settings screen. */
export interface SentinelMcpStatus {
	/** Epoch milliseconds of the attempt, or null when it was never connected. */
	at: number | null;
	ok: boolean;
	/** Failure text as the connection or the transport reported it. */
	error?: string;
	/** Tools the server offered at the last successful connect. */
	tools?: number;
	/** Resources it listed at the last successful connect. */
	resources?: number;
}

/** One custom server as the settings screen shows it, editor fields included. */
export interface SentinelMcpServerView {
	name: string;
	enabled: boolean;
	transport: SentinelMcpTransport;
	/** Command line for stdio, URL for http: the one-line summary of the row. */
	target: string;
	command: string;
	args: string[];
	env: Record<string, string>;
	cwd: string;
	url: string;
	headers: Record<string, string>;
	description: string;
	exposure: SentinelMcpExposure;
	/** Per-request timeout in seconds; null means the extension's own default (60). */
	timeout: number | null;
	/**
	 * stdio only: the operator accepted that the command runs on the console host.
	 * A server without it is stored but never mounted.
	 */
	hostExecAcknowledged: boolean;
	status: SentinelMcpStatus;
}

/** The whole custom-MCP configuration as the console sees it. */
export interface SentinelMcpConfigView {
	servers: SentinelMcpServerView[];
	/** Servers a session mounts right now (enabled, acknowledged, and within the tool budget). */
	mounted: number;
	/** The 权限 → MCP switch. Off means no server is mounted at all. */
	permissionOn: boolean;
	/** Config file the entries are stored in, shown on the page. */
	path: string;
}

/** Saving one custom server. */
export interface SentinelMcpServerInput {
	name: string;
	enabled: boolean;
	transport: SentinelMcpTransport;
	command: string;
	args: string[];
	env: Record<string, string>;
	cwd: string;
	url: string;
	headers: Record<string, string>;
	description: string;
	exposure: SentinelMcpExposure;
	timeout: number | null;
	hostExecAcknowledged: boolean;
}

/**
 * A plugin host as the console lists it. The token is never part of the view:
 * saving a host without one keeps the stored token.
 */
export interface SentinelPluginHostView {
	id: string;
	name: string;
	url: string;
	/** Discovered from a `plugin-host --local` state file on this machine. */
	local: boolean;
	status: {
		at: number | null;
		ok: boolean;
		error?: string;
		version?: string;
		mode?: "local" | "remote";
		docker?: { ok: boolean; version?: string; error?: string };
	};
}

/** Runtime state of one installed plugin, as the host reports it. */
export type SentinelPluginState = "running" | "starting" | "stopped" | "failed" | "missing";

/** One installed plugin on one host. */
export interface SentinelPluginView {
	hostId: string;
	hostName: string;
	hostLocal: boolean;
	manifest: SentinelPluginManifest;
	state: SentinelPluginState;
	healthy: boolean;
	/** The console-side switch; off means its tools are not mounted. */
	enabled: boolean;
	/** Pinned to the console sidebar by the operator. */
	pinned: boolean;
	/** Config keys that have a stored value. */
	configured: string[];
	/** Stored values of non-secret fields; secrets only appear in `configured`. */
	values: Record<string, string>;
	hostPort: number | null;
	installedAt: number;
	lastError: string | null;
}

/** One bundled official plugin, as listed before installation. */
export interface SentinelOfficialPluginView {
	manifest: SentinelPluginManifest;
	/** Zip size, for the "why is this slow" hint. */
	sizeBytes: number;
}

/** Everything the plugin center page renders. */
export interface SentinelPluginsView {
	hosts: SentinelPluginHostView[];
	plugins: SentinelPluginView[];
	/** Hosts that did not answer, one line each. */
	problems: string[];
}

/** Add or edit one host. `id` present means edit. */
export interface SentinelPluginHostInput {
	id?: string;
	name: string;
	url: string;
	/** Empty on an edit keeps the stored token. */
	token: string;
}

/** One file under a plugin's artifacts directory. */
export interface SentinelPluginArtifact {
	path: string;
	size: number;
}

/** One connection probe, with what the server offered when it answered. */
export interface SentinelMcpTestResult extends SentinelTestResult {
	state: "connected" | "needs-auth" | "failed";
	/** Tool names the server offered, when it connected. */
	tools: string[];
	resources: number;
	/** Server instructions from `initialize`, when it sent any. */
	instructions?: string;
}

export interface SentinelEnvReport {
	/** ISO timestamp of the check that produced this report. */
	at: string;
	/** Every blocking item is ok. */
	ok: boolean;
	items: SentinelEnvItem[];
	/** Console address, shown in the environment page. */
	url: string;
	/** Build sources as configured (empty fields mean the official source). */
	sources: SentinelSources;
	/** Network mode new and rebuilt project containers are created with. */
	containerNetwork: SentinelContainerNetwork;
	/** Proxy profiles as configured, for the environment page's summary. */
	proxies: SentinelProxyConfigView;
}

/**
 * How a project container joins the network. `host` shares the host's namespace,
 * so listeners inside the container are reachable from the target and `127.0.0.1`
 * means the host; `bridge` keeps Docker's own address and publishes nothing.
 *
 * A project with a proxy gets neither: its container shares the network namespace
 * of that project's sing-box sidecar, so every packet takes the tunnel.
 */
export type SentinelContainerNetwork = "host" | "bridge";

/**
 * How the proxy is described. `off` runs no sidecar at all; `simple` covers a
 * SOCKS5 or HTTP endpoint (a local Clash, a VPS); `subscription` takes a URL
 * whose nodes are fetched, parsed and cached; `wireguard` and `openvpn` are
 * tunnels rather than proxies, and their sidecars run `wg-quick` and the OpenVPN
 * client instead of sing-box.
 */
export type SentinelProxyMode = "off" | "simple" | "subscription" | "wireguard" | "openvpn";

/** A SOCKS5 or HTTP endpoint, the whole of what `simple` mode needs. */
export interface SentinelSimpleProxy {
	type: "socks5" | "http";
	server: string;
	port: number;
	username: string;
	password: string;
	/** HTTPS upstream for `http`; ignored by SOCKS5. */
	tls: boolean;
}

/**
 * One node of a subscription, already translated into a sing-box outbound.
 *
 * Stored, not recomputed: the console must be able to write a sidecar
 * configuration on a machine that cannot reach the provider, and the parse is a
 * guess that the operator may want to correct by hand later.
 */
export interface SentinelProxyNode {
	/** Unique inside the profile; it is what the selector and the route name. */
	tag: string;
	/** What the provider called it, for the picker. */
	name: string;
	/** The sing-box outbound type, for the picker. */
	protocol: string;
	/** The outbound itself, already tagged. */
	outbound: Record<string, unknown>;
	/**
	 * Round trip through this node to the test URL, in milliseconds; null when the
	 * request did not come back. Absent until the node has been tested.
	 */
	latencyMs?: number | null;
	/** When `latencyMs` was measured. */
	testedAt?: number;
}

/**
 * One WireGuard tunnel.
 *
 * The configuration is pasted whole — that is what a provider hands out, and it
 * carries keys, address, MTU, keepalive and the peer in the spelling `wg-quick`
 * already understands. The console adds only the two decisions that are not in
 * the file: the resolver the container should use (Docker's own resolver runs
 * outside the tunnel, so leaving it unset would leak every lookup) and whether to
 * drop the direct default route once the tunnel is up.
 */
export interface SentinelWireGuard {
	/** `wg0.conf` as pasted. */
	config: string;
	/** Resolver for the container; empty uses the file's own `DNS =` line. */
	dns: string;
	/** Remove the direct default route after the tunnel is up. */
	killSwitch: boolean;
}

/**
 * One OpenVPN tunnel.
 *
 * The configuration is pasted whole — a provider hands out a single `.ovpn` with
 * the certificates inlined, and that file already carries the cipher, the remote
 * and the routes. The console adds what a file cannot say: the credentials for
 * `auth-user-pass` (kept out of the pasted text and mounted as their own file),
 * the resolver the container should use when the pasted file names none, and
 * whether to drop the direct default route once the tunnel is up.
 */
export interface SentinelOpenVpn {
	/** The `.ovpn` as pasted, inline certificates and all. */
	config: string;
	/** Resolver for the container; empty falls back to the `dhcp-option DNS` the server pushes. */
	dns: string;
	/** Username for `auth-user-pass`; empty means the configuration needs none. */
	username: string;
	password: string;
	/** Remove the direct default route after the tunnel is up. */
	killSwitch: boolean;
}

/** Where a subscription profile's nodes come from, and how the last read went. */
export interface SentinelProxySubscription {
	url: string;
	/** Sent as `User-Agent`; providers switch format on it. */
	userAgent: string;
	/** When the nodes were last read successfully; 0 means never. */
	updatedAt: number;
	/** Why the last read failed, or null when it did not. */
	error: string | null;
	/** Re-read every N hours; 0 turns the timer off. */
	intervalHours: number;
}

/**
 * Effective proxy settings for one project: what the sing-box configuration is
 * generated from. Never stored — a project points at a profile, and the console
 * resolves the two together.
 */
export interface SentinelProxySettings {
	mode: SentinelProxyMode;
	simple: SentinelSimpleProxy;
	/** Cached nodes of a subscription profile. */
	nodes: SentinelProxyNode[];
	/** Which of `nodes` the generated selector defaults to. */
	nodeTag: string;
	/** The tunnel, when `mode` is `wireguard`. */
	wireguard: SentinelWireGuard;
	/** The tunnel, when `mode` is `openvpn`. */
	openvpn: SentinelOpenVpn;
	/** Image the sidecar runs; empty means the built-in default. */
	image: string;
	/** URL the generated `urltest` group uses to rank nodes. */
	testUrl: string;
	/**
	 * Send private destinations (RFC1918, loopback, link-local) out the direct
	 * path. On by default: a LAN target is not reachable through a remote exit.
	 */
	routePrivateDirect: boolean;
}

/**
 * The last connectivity test of one profile: whether traffic actually reached the
 * test URL through that exit.
 *
 * Stored rather than kept in the page: the question "is this proxy still working"
 * is asked once and then read many times, and a result that disappears on reload
 * would have to be paid for with another container every time.
 */
export interface SentinelProxyTest {
	ok: boolean;
	/** Round trip in milliseconds; null when the request did not come back. */
	latencyMs: number | null;
	/** When the test ran. */
	testedAt: number;
	/** The URL traffic was sent to; kept so an old result is never read as a new one. */
	url: string;
	/** Why it failed, or null when it worked. */
	error: string | null;
}

/**
 * One named proxy, managed on the 代理 page. A profile always describes something
 * that runs — "no proxy" is a project's choice, not a profile.
 */
export interface SentinelProxy {
	id: string;
	name: string;
	mode: Exclude<SentinelProxyMode, "off">;
	simple: SentinelSimpleProxy;
	/** Present when `mode` is `subscription`. */
	subscription: SentinelProxySubscription | null;
	/** Present when `mode` is `wireguard`. */
	wireguard: SentinelWireGuard;
	/** Present when `mode` is `openvpn`. */
	openvpn: SentinelOpenVpn;
	/** Cached nodes; only a subscription profile has any. */
	nodes: SentinelProxyNode[];
	/** Which node the generated selector defaults to. */
	nodeTag: string;
	/** Why the nodes of the last parse were skipped, for the picker. */
	skipped: { name: string; reason: string }[];
	routePrivateDirect: boolean;
	/** Absent until the profile has been tested. */
	test?: SentinelProxyTest | null;
	createdAt: number;
}

/** Everything the 代理 page renders. */
export interface SentinelProxyConfigView {
	proxies: SentinelProxy[];
	/**
	 * Proxy a project follows when it has no choice of its own; null means new
	 * projects start without one.
	 */
	defaultId: string | null;
	/** Image every sidecar runs, whatever profile it uses. */
	image: string;
	/** Whether that image is present locally. */
	imagePresent: boolean;
	/** URL the batch latency test fetches through each node. */
	testUrl: string;
}

/** One profile as the page saves it; `id` absent creates a new one. */
export interface SentinelProxyInput {
	id?: string;
	name: string;
	mode: Exclude<SentinelProxyMode, "off">;
	simple: SentinelSimpleProxy;
	/** The tunnel, when `mode` is `wireguard`. */
	wireguard: SentinelWireGuard;
	/** The tunnel, when `mode` is `openvpn`. */
	openvpn: SentinelOpenVpn;
	/** Subscription URL and user agent; the nodes themselves are fetched here. */
	subscriptionUrl: string;
	subscriptionUserAgent: string;
	/** Re-read every N hours; 0 turns the timer off. */
	subscriptionIntervalHours: number;
	/** Which cached node the profile should use; empty picks the first. */
	nodeTag: string;
	routePrivateDirect: boolean;
}

/** A doctrine as the wire shows it (same shape as the stored one). */
export interface SentinelDoctrineView {
	id: string;
	name: string;
	text: string;
	builtin: boolean;
	/** Placeholder of the 工程名称 field when this doctrine is picked; absent means the generic one. */
	nameHint?: string;
	/** Placeholder of the 目标清单 field; absent means the generic one. */
	targetsHint?: string;
	/** Capabilities a new run starts with when this doctrine is picked; absent means none. */
	defaultCapabilities?: Partial<SentinelEngineCapabilities>;
}

/**
 * One preset agent: a named block of extra system-prompt context.
 *
 * Metadata only. The prompt body lives in `presets/<id>.md` and is loaded on
 * demand, so the session list can be read without pulling every preset's text
 * into memory.
 */
export interface SentinelPreset {
	id: string;
	name: string;
	description: string;
	tags: string[];
	/**
	 * The composer's idle hint while this preset is in force, e.g. "说说这次要
	 * 看的目标". Empty means the console's default text. It is metadata for the
	 * operator, not context: it never reaches the model.
	 */
	placeholder: string;
	enabled: boolean;
	createdAt: number;
	updatedAt: number;
}

/** A preset as the settings screen needs it: metadata plus the loaded body. */
export interface SentinelPresetView extends SentinelPreset {
	text: string;
	/** The body file is gone; the entry is unusable until the operator rewrites it. */
	textMissing: boolean;
	/** Rough token cost of `text`, so a huge preset is visible before it is used. */
	tokens: number;
}

/**
 * The preset agent a session was created with, as the console shows it. `null`
 * on the snapshot means the session runs the plain default agent.
 */
export interface SentinelSessionPresetView {
	id: string;
	/** The current name; falls back to the id when the preset was deleted. */
	name: string;
	/** The preset is gone or its body file is missing: the session runs the default agent. */
	missing: boolean;
	/** The preset's composer hint; empty when it has none, or when the preset is gone. */
	placeholder: string;
}

/** Operator input when creating an engineering run. */
export interface SentinelEngineCreateInput {
	/** Run kind; omitted means "engagement". A "team" run is a generic swarm team (蜂群). */
	kind?: SentinelEngineKind;
	/**
	 * Task description for a "team" run: required and non-empty when `kind` is
	 * "team", ignored for an engagement.
	 */
	brief?: string;
	/**
	 * Names the template the final report is written against, of either kind; its
	 * kind is what the report is. Required for an engagement (no template is taken
	 * by default); optional for a team — omitted means the team only saves a final
	 * conclusion and archives no report.
	 */
	reportTemplateId?: string;
	name: string;
	/** One target per line, `target [note]`; blank lines dropped. Required for an engagement, ignored for a team. */
	targets?: string;
	/** Required for an engagement (at least one); ignored for a team. */
	doctrines?: string[];
	/** Preset agents the coordinator may assign; empty or omitted means no restriction. */
	presetIds?: string[];
	/** Whether a member may run without a preset; omitted means it may. */
	presetOptional?: boolean;
	/** Whether this run may use independent verifiers and reviews; omitted defaults off for a new run (both team and engagement). */
	verifiersEnabled?: boolean;
	limits: SentinelEngineLimits;
	/** Defaults to `auto` when omitted. */
	gateMode?: SentinelEngineGateMode;
	/**
	 * What the run's member sessions may mount. `droid`, `ios`, `credentials`
	 * and `hives` default off when omitted; `localBoard` defaults on (or to
	 * `SENTINEL_SWARM_LOCAL_BOARD` when set) when omitted.
	 */
	capabilities?: Partial<SentinelEngineCapabilities>;
	/** When set, the engine is saved as scheduled instead of starting immediately. */
	schedule?: SentinelEngineScheduleInput;
	/**
	 * When true, the engine is saved without checking the environment or starting
	 * the coordinator; the operator starts it later with `engine_resume`. Cannot be
	 * combined with `schedule`.
	 */
	manualStart?: boolean;
}
