/**
 * The vulnerability hub's agent-facing tools.
 *
 * `vuln_submit` is how a finding reaches the hub: the agent states the target,
 * the severity, a CVSS score, and the raw packet that proves it, and the record
 * lands as confirmed with independent model review progress. `vuln_list` and `vuln_get`
 * let it read back what the project already holds, so a second pass reports a
 * new finding instead of re-submitting an old one.
 *
 * `vuln_update` and `vuln_delete` are how it corrects what it submitted. Both
 * take a reason, both land on the record's timeline, and both stop at a record
 * the operator has already ruled on: from there only the operator changes it. A
 * deletion is never final on its own — it moves the record to the project's
 * recycle bin, where the operator puts it back or erases it for good.
 *
 * `vuln_retest_report` belongs to a retest conversation alone: it appends what
 * re-running a finding's POC showed, and changes nothing else. The status is the
 * operator's to set afterwards, so a retest conversation mounts this tool with
 * the two read tools instead of the four writing ones.
 */

import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { toContainerWorkPath } from "./files.ts";
import type {
	SentinelVulnEvidence,
	SentinelVulnerability,
	SentinelVulnFilters,
	SentinelVulnPoc,
	SentinelVulnSeverity,
	SentinelVulnStatus,
	SentinelVulnUpdate,
} from "./protocol.ts";
import { normalizeVulnPoc, vulnPocSchema } from "./vuln-poc.ts";
import { RETEST_RESULT_LABELS, type RetestResult, retestConclusionText } from "./vuln-retest.ts";
import {
	isSeverityMismatch,
	SENTINEL_VULN_SEVERITY_LABELS,
	SENTINEL_VULN_STATUS_LABELS,
	severityForCvss,
	type VulnerabilityStore,
} from "./vulnerabilities.ts";

/** Longest tool output handed back to the model, so one record cannot flood the context. */
const MAX_TOOL_OUTPUT = 8000;

/** Longest title accepted. A finding title is a label, not a paragraph. */
export const MAX_VULN_TITLE_CHARS = 40;

/**
 * Leading decoration an agent attaches when it echoes its own plan: the plan
 * number in brackets, a task id, a list marker. Only *leading* groups are
 * stripped, so a trailing "(CWE-307)" stays part of the title.
 */
const TITLE_LEAD = /^(?:[【[（(][^】\]）)]{0,60}[】\]）)]|\d+\s*[.、)）]|[-*#])\s*/;

/** Closing punctuation a one-line title does not need. */
const TITLE_TAIL = /[。．.；;，,、：:\s]+$/;

/**
 * Turn a submitted title into a one-line label.
 *
 * Agents that carry a plan number through a run tend to prefix it to every
 * output, so the hub ended up with titles like
 * "【计划编号 PLAN-0109】结论更正：/api/report/export 非 SSRF（建议撤销）".
 * The plan number, the round, and the verdict are process notes: they belong in
 * the description, and the title is only the flaw.
 */
export function normalizeVulnTitle(raw: string): string {
	let title = raw.replace(/\s+/g, " ").trim();
	for (;;) {
		const next = title.replace(TITLE_LEAD, "").trim();
		// A title that is nothing but decoration keeps its original text, so the
		// operator still sees what the agent tried to submit.
		if (next === title || next === "") return title.replace(TITLE_TAIL, "").trim();
		title = next;
	}
}

function clip(text: string, limit = MAX_TOOL_OUTPUT): string {
	if (text.length <= limit) return text;
	return `${text.slice(0, limit)}\n…（输出已截断，共 ${text.length} 字符）`;
}

/**
 * Map the host paths an agent may have copied from the file tools to the
 * container name the hub and its preview use. A path outside both the project
 * work directory and `/work` is left alone, so the hub still shows what was
 * submitted instead of hiding it.
 */
export function evidencePathsToContainer(vuln: SentinelVulnerability, hostWorkDir: string): SentinelVulnerability {
	if (vuln.evidence.length === 0) return vuln;
	return {
		...vuln,
		evidence: vuln.evidence.map((item) => {
			if (item.kind !== "file" || !item.path) return item;
			const mapped = toContainerWorkPath(item.path, hostWorkDir);
			return mapped ? { ...item, path: mapped } : item;
		}),
	};
}

/** Normalize and validate the file entries of a submission, before it is stored. */
function normalizeEvidencePaths(
	evidence: SentinelVulnEvidence[] | undefined,
	hostWorkDir: string,
): { evidence?: SentinelVulnEvidence[]; error?: string } {
	if (!evidence?.length) return {};
	const normalized: SentinelVulnEvidence[] = [];
	for (const item of evidence) {
		if (item.kind !== "file") {
			normalized.push(item);
			continue;
		}
		const raw = item.path?.trim();
		if (!raw) {
			return { error: "证据类型为 file 时必须提供 path（容器内 /work 下的文件路径）。" };
		}
		const mapped = toContainerWorkPath(raw, hostWorkDir);
		if (!mapped) {
			return {
				error: `证据文件路径不在项目工作目录内：${raw}。请使用容器路径 /work/...，或项目工作目录下的宿主路径。`,
			};
		}
		normalized.push({ ...item, path: mapped });
	}
	return { evidence: normalized };
}

function severityTag(severity: SentinelVulnSeverity, cvss: number): string {
	const mismatch = isSeverityMismatch(severity, cvss) ? `，与 CVSS 档位（${severityForCvss(cvss)}）不一致` : "";
	return `${severity}/${SENTINEL_VULN_SEVERITY_LABELS[severity]} CVSS ${cvss.toFixed(1)}${mismatch}`;
}

function renderFull(vuln: SentinelVulnerability): string {
	const lines = [
		`${vuln.label} ${vuln.title}`,
		`等级：${severityTag(vuln.severity, vuln.cvss)}${vuln.cvssVector ? ` · 向量 ${vuln.cvssVector}` : ""}`,
		`状态：${SENTINEL_VULN_STATUS_LABELS[vuln.status]}`,
		`目标：${vuln.target}`,
	];
	if (vuln.category) lines.push(`类型：${vuln.category}`);
	if (vuln.platform === "android") {
		lines.push(
			`平台：安卓${vuln.appPackage ? ` · 包名 ${vuln.appPackage}${vuln.appVersion ? `（${vuln.appVersion}）` : ""}` : ""}`,
		);
	}
	lines.push(`来源：${vuln.source}`, `提交时间：${vuln.createdAt}`);
	if (vuln.assetLabel) lines.push(`关联资产：${vuln.assetLabel}`);
	lines.push("", "漏洞详情：", vuln.description);
	if (vuln.packet.trim()) lines.push("", "原始数据包：", vuln.packet);
	if (vuln.poc)
		lines.push(
			"",
			`POC 文件：${vuln.poc.filename}`,
			"执行命令：",
			vuln.poc.command,
			"成功判定：",
			vuln.poc.successCriteria,
			"实际输出：",
			vuln.poc.output,
			"完整脚本：",
			vuln.poc.script,
		);
	if (vuln.repro) lines.push("", "复现步骤：", vuln.repro);
	if (vuln.evidence.length > 0) {
		lines.push("", "证据：");
		for (const [index, item] of vuln.evidence.entries()) {
			lines.push(`  ${index + 1}. ${item.note ?? ""}`.trimEnd());
			if (item.path) lines.push(`     容器文件：${item.path}`);
			if (item.command) lines.push(`     命令：${item.command}`);
			if (item.output) lines.push(`     输出：${item.output}`);
		}
	}
	if (vuln.remediation) lines.push("", "修复建议：", vuln.remediation);
	if (vuln.references?.length) lines.push("", `参考：${vuln.references.join("、")}`);
	if (vuln.notes.length > 0) {
		lines.push("", "处理时间线：");
		for (const note of vuln.notes) lines.push(`  - ${note.at} ${note.author}：${note.text}`);
	}
	return clip(lines.join("\n"));
}

/** Result details of the hub tools; the same shape on the success and failure paths. */
interface SubmitDetails {
	ok: boolean;
	id?: string;
	label?: string;
	severity?: SentinelVulnSeverity;
	status?: SentinelVulnStatus;
	error?: string;
}

interface ListDetails {
	ok: boolean;
	count: number;
	error?: string;
}

interface GetDetails {
	ok: boolean;
	id?: string;
	label?: string;
	status?: SentinelVulnStatus;
	error?: string;
}

interface RetestDetails {
	ok: boolean;
	id?: string;
	label?: string;
	result?: RetestResult;
	error?: string;
}

/** What a review changed, in the words the timeline uses. */
function describeChanges(before: SentinelVulnerability, after: SentinelVulnerability): string {
	const changes: string[] = [];
	if (before.status !== after.status)
		changes.push(`状态 ${SENTINEL_VULN_STATUS_LABELS[before.status]} → ${SENTINEL_VULN_STATUS_LABELS[after.status]}`);
	if (before.severity !== after.severity)
		changes.push(
			`等级 ${SENTINEL_VULN_SEVERITY_LABELS[before.severity]} → ${SENTINEL_VULN_SEVERITY_LABELS[after.severity]}`,
		);
	if (before.cvss !== after.cvss) changes.push(`CVSS ${before.cvss.toFixed(1)} → ${after.cvss.toFixed(1)}`);
	return changes.length > 0 ? changes.join("，") : "仅追加备注";
}

/**
 * Whether the operator has acted on a record: their review, remark or restore is
 * on its timeline. From there only the operator changes it. The status alone does
 * not tell: the agent may have moved that itself.
 */
function operatorReviewed(vuln: SentinelVulnerability): boolean {
	return vuln.notes.some((note) => note.author === "operator");
}

export interface VulnerabilityToolOptions {
	store: VulnerabilityStore;
	/** Active project; undefined means no project is selected and nothing may be submitted. */
	getProject: () => { id: string; name: string } | undefined;
	/** Main session of the submission, for the record. */
	getSessionId: () => string | undefined;
	/** Display name of that session at submission time, when it has one. */
	getSessionName?: () => string | undefined;
	/** Engineering provenance, when a task session submits the finding. */
	getEngineRef?: () => { engineId: string; taskId: string } | undefined;
	/**
	 * The findings this caller may see at all, as list filters. The commander of
	 * one engineering run reads that run's findings only; absent, every finding
	 * of the project is visible.
	 */
	scopeFilters?: () => SentinelVulnFilters;
	/** Who is calling, e.g. "主代理" or "子代理 <runId>". */
	getSource: () => string;
	/** Host project work directory; evidence paths under it are stored as /work/... */
	getWorkDir: () => string;
	/** Called after a record is created, so connected consoles refresh the hub page. */
	onChange?: () => void;
	/** Called once per created record, so a running goal can count it as its own finding. */
	onSubmit?: (vuln: SentinelVulnerability) => void;
	/** Resolve an inventory asset id/label; absent when asset_library_write is off. */
	resolveAsset?: (ref: string) => { id: string; label: string } | undefined;
	/** Append the hub link to the asset timeline, after the finding is stored. */
	linkAsset?: (assetId: string, vuln: SentinelVulnerability) => void;
	/**
	 * The findings this conversation was opened to retest. When set, the caller
	 * gets the two read tools and `vuln_retest_report`, and the report tool
	 * accepts these findings only.
	 */
	retestIds?: readonly string[];
}

const evidenceSchema = Type.Object({
	kind: Type.Union([Type.Literal("command"), Type.Literal("file")], {
		description: "command: a shell command with its output. file: a file inside the project container.",
	}),
	command: Type.Optional(Type.String({ description: "Command that produced the evidence (kind=command)" })),
	output: Type.Optional(Type.String({ description: "Key output of that command (kind=command)" })),
	path: Type.Optional(
		Type.String({
			description:
				"Absolute container path, e.g. /work/evidence/nmap.txt (kind=file). The host project directory is also accepted and stored as /work/...",
		}),
	),
	note: Type.Optional(Type.String({ description: "What this piece of evidence shows" })),
});

const submitSchema = Type.Object({
	title: Type.String({
		minLength: 1,
		description:
			"One-line finding title: vulnerability class plus affected object, at most 40 characters (e.g. '后台登录处 SQL 注入'). No 【】 prefix, plan number, round, verdict or fix advice; those go in description.",
	}),
	severity: Type.Union(
		[
			Type.Literal("critical"),
			Type.Literal("high"),
			Type.Literal("medium"),
			Type.Literal("low"),
			Type.Literal("info"),
		],
		{ description: "Severity bucket; it must agree with the CVSS score" },
	),
	cvss: Type.Number({ minimum: 0, maximum: 10, description: "CVSS base score, 0.0-10.0" }),
	cvssVector: Type.Optional(Type.String({ description: "Optional CVSS vector string" })),
	target: Type.String({ minLength: 1, description: "Affected target: host, URL, IP:port or service" }),
	category: Type.Optional(Type.String({ description: "Vulnerability class, e.g. 'SQL 注入' / '未授权访问'" })),
	description: Type.String({ minLength: 1, description: "What the flaw is and what it lets an attacker do" }),
	packet: Type.String({
		minLength: 1,
		description: "The raw request or packet that proves it, verbatim (HTTP request/response, or the packet bytes)",
	}),
	poc: vulnPocSchema,
	repro: Type.Optional(Type.String({ description: "Steps to reproduce, in order" })),
	remediation: Type.Optional(Type.String({ description: "How to fix it" })),
	references: Type.Optional(Type.Array(Type.String(), { description: "CVE/CWE ids or reference links" })),
	evidence: Type.Optional(
		Type.Array(evidenceSchema, { description: "Supporting commands, outputs, and container files" }),
	),
	platform: Type.Optional(
		Type.Union([Type.Literal("web"), Type.Literal("android")], {
			description:
				"Which surface the finding belongs to: web (default) or android. Use android for client-side app flaws and app-API findings found through the Droid toolset.",
		}),
	),
	appPackage: Type.Optional(
		Type.String({ description: "android only: target app package name, e.g. com.example.app" }),
	),
	appVersion: Type.Optional(Type.String({ description: "android only: target app versionName" })),
	asset: Type.Optional(
		Type.String({
			description:
				"Optional inventory asset id or label from asset_report (e.g. E2E-A0001). Links this finding to that asset; the asset detail then lists it.",
		}),
	),
});

const listSchema = Type.Object({
	status: Type.Optional(
		Type.Union([Type.Literal("confirmed"), Type.Literal("false_positive"), Type.Literal("fixed")], {
			description: "Only findings in this state",
		}),
	),
	severity: Type.Optional(
		Type.Union(
			[
				Type.Literal("critical"),
				Type.Literal("high"),
				Type.Literal("medium"),
				Type.Literal("low"),
				Type.Literal("info"),
			],
			{ description: "Only findings of this severity" },
		),
	),
	target: Type.Optional(Type.String({ description: "Substring match on the affected target" })),
	search: Type.Optional(Type.String({ description: "Substring match on id, title, type, description or source" })),
});

const getSchema = Type.Object({
	id: Type.String({ minLength: 1, description: "Finding id, e.g. 'E2E-PROJECT-0003', or its internal id" }),
});

const updateSchema = Type.Object({
	id: Type.String({ minLength: 1, description: "Finding id or label, e.g. 'E2E-PROJECT-0003'" }),
	status: Type.Optional(
		Type.Union([Type.Literal("confirmed"), Type.Literal("false_positive"), Type.Literal("fixed")], {
			description:
				"New status. confirmed: you reproduced the flaw yourself; false_positive: it does not exist; fixed: the target no longer shows it",
		}),
	),
	severity: Type.Optional(
		Type.Union(
			[
				Type.Literal("critical"),
				Type.Literal("high"),
				Type.Literal("medium"),
				Type.Literal("low"),
				Type.Literal("info"),
			],
			{ description: "New severity bucket; it must agree with the CVSS score" },
		),
	),
	cvss: Type.Optional(Type.Number({ minimum: 0, maximum: 10, description: "New CVSS base score, 0.0-10.0" })),
	note: Type.String({
		minLength: 1,
		maxLength: 2000,
		description: "Why you change it, in a sentence or two. It goes into the record's timeline",
	}),
});

const deleteSchema = Type.Object({
	id: Type.String({ minLength: 1, description: "Finding id or label, e.g. 'E2E-PROJECT-0003'" }),
	reason: Type.String({
		minLength: 1,
		maxLength: 500,
		description:
			"Why the record should not stay: a duplicate, a mistaken submission, a target that turned out to be out of scope",
	}),
});

const retestSchema = Type.Object({
	id: Type.String({ minLength: 1, description: "Finding id or label, e.g. 'E2E-PROJECT-0003'" }),
	result: Type.Union([Type.Literal("still_present"), Type.Literal("fixed"), Type.Literal("inconclusive")], {
		description:
			"still_present: the flaw is still there; fixed: the target no longer shows it; inconclusive: it could not be settled, e.g. the target is unreachable",
	}),
	command: Type.String({
		minLength: 1,
		description: "The exact command or request you ran to retest this finding",
	}),
	output: Type.String({
		minLength: 1,
		description: "Its actual output, verbatim. Never invent output to fill this field",
	}),
	note: Type.Optional(
		Type.String({ description: "One or two sentences: what you observed and why it supports the result" }),
	),
});

export function createVulnerabilityTools(options: VulnerabilityToolOptions): ToolDefinition[] {
	const requireProject = (): { id: string; name: string } => {
		const project = options.getProject();
		if (!project) throw new Error("尚未选择项目，无法使用漏洞中枢。请先在控制台创建或选择一个项目。");
		return project;
	};

	/**
	 * The finding an id names, inside the project and the caller's scope. A
	 * recycled record is not available to the agent: it says so, since "not
	 * found" would read as an id typo.
	 */
	const locate = (
		projectId: string,
		id: string,
	): { found: true; vuln: SentinelVulnerability } | { found: false; text: string } => {
		const scope = options.scopeFilters?.();
		const vuln = options.store.find(projectId, id);
		if (!vuln || (scope?.engineId && vuln.engineId !== scope.engineId)) {
			return {
				found: false,
				text: scope?.engineId ? `本工程没有编号为 ${id} 的漏洞记录。` : `当前项目没有编号为 ${id} 的漏洞记录。`,
			};
		}
		if (vuln.deletedAt) {
			return {
				found: false,
				text: `${vuln.label} 已在回收站里（${vuln.deletedBy ?? "未知来源"}：${vuln.deleteReason ?? "未写原因"}），Agent 不能使用。需要它回到列表，请让操作员在回收站恢复。`,
			};
		}
		return { found: true, vuln };
	};

	const submit = defineTool({
		name: "vuln_submit",
		label: "Submit finding",
		description:
			"Submit one confirmed finding to the project's vulnerability hub. Call it once per finding, as soon as the finding is validated, instead of waiting for the final summary. A complete POC script, its exact invocation, success criteria, and actual execution output are required whenever the target can run in this environment; run it before submitting. For a static code-audit finding that cannot be run here, submit a minimal reproduction script/request plus the verified code locations and call chain, and state plainly in the POC output that it was not dynamically executed. Never invent execution output. The record starts confirmed and the dedicated reviewer sets its final rating.",
		promptSnippet:
			"Submit a validated finding (severity, CVSS, target, raw packet) to the project's vulnerability hub",
		promptGuidelines: [
			"Before submitting, write and execute the complete POC whenever the target can run in this environment. Submit its filename, script, command, successCriteria and actual output in poc; document dependencies and necessary manual interaction. For a static code-audit finding that cannot be executed here, submit a minimal reproducible script/request with verified code locations and call chain, and say clearly in output that it was not dynamically executed. Never invent execution output",
			"Submit every validated finding with vuln_submit as soon as it is confirmed, not only in the final report",
			"Static code-audit findings with a complete source-to-sink call chain and concrete trigger conditions are validated findings and belong in the hub; do not downgrade them to unsubmitted 'to verify' notes merely because the target environment is unavailable",
			"A normal feature or an administrator-only endpoint can still be a finding: when controllable input reaches an execution or loading boundary (for example a backend template import that accepts PHP files), submit it with the required privilege stated in the precondition instead of dismissing it as intended functionality",
			"Give vuln_submit the raw request or packet that proves the finding, plus a CVSS score that matches the severity bucket",
			"Your severity and CVSS are a first estimate: the hub recalibrates a fresh finding from CVSS v3.1 metrics, so rate the flaw honestly for the evidence you have instead of reaching for the highest bucket",
			"Check vuln_list before submitting so an already-recorded finding is updated in your notes instead of submitted twice",
			"Keep the vuln_submit title to one line of at most 40 characters: the flaw plus what it affects. Plan numbers, rounds, corrected verdicts and fix advice go into description, never into the title",
			"Cite evidence files as /work/... container paths. The file tools' host project directory is accepted and normalized, but any other host path is rejected",
			"When the finding belongs to an asset you reported, pass that asset's label as asset so the inventory and the hub link both ways",
		],
		parameters: submitSchema,
		async execute(_toolCallId, params): Promise<AgentToolResult<SubmitDetails>> {
			const project = requireProject();
			if (!Number.isFinite(params.cvss) || params.cvss < 0 || params.cvss > 10) {
				return {
					content: [{ type: "text", text: `CVSS 分数必须在 0.0-10.0 之间，收到 ${params.cvss}。` }],
					details: { ok: false, error: "invalid-cvss" },
					isError: true,
				};
			}
			const submittedTitle = params.title.trim();
			const title = normalizeVulnTitle(submittedTitle);
			if (!title) {
				return {
					content: [{ type: "text", text: "标题不能为空。" }],
					details: { ok: false, error: "empty-title" },
					isError: true,
				};
			}
			if (title.length > MAX_VULN_TITLE_CHARS) {
				return {
					content: [
						{
							type: "text",
							text: `标题太长（${title.length} 字，上限 ${MAX_VULN_TITLE_CHARS} 字），没有入库。请改成一句话漏洞标题：「漏洞类型 + 受影响对象」，例如「后台登录处 SQL 注入」「/api/report/export 未授权导出」。计划编号、轮次、结论更正、建议撤销、括号里的判定说明都属于流程信息，写进 description；改好后重新调用 vuln_submit。`,
						},
					],
					details: { ok: false, error: "title-too-long" },
					isError: true,
				};
			}
			const normalizedEvidence = normalizeEvidencePaths(params.evidence, options.getWorkDir());
			if (normalizedEvidence.error) {
				return {
					content: [{ type: "text", text: normalizedEvidence.error }],
					details: { ok: false, error: "invalid-evidence-path" },
					isError: true,
				};
			}
			let poc: SentinelVulnPoc;
			try {
				poc = normalizeVulnPoc(params.poc);
			} catch (error) {
				return {
					content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
					details: { ok: false, error: "invalid-poc" },
					isError: true,
				};
			}
			const assetRef = params.asset?.trim();
			let linkedAsset: { id: string; label: string } | undefined;
			if (assetRef) {
				if (!options.resolveAsset) {
					return {
						content: [
							{
								type: "text",
								text: "资产库上报未开启（asset_library_write），不能把漏洞关联到资产；去掉 asset 参数后重试，或让操作员开启该权限。",
							},
						],
						details: { ok: false, error: "asset-write-disabled" },
						isError: true,
					};
				}
				linkedAsset = options.resolveAsset(assetRef);
				if (!linkedAsset) {
					return {
						content: [
							{
								type: "text",
								text: `当前项目没有编号为 ${assetRef} 的资产。先用 asset_report 上报，或 asset_list 查编号。`,
							},
						],
						details: { ok: false, error: "asset-not-found" },
						isError: true,
					};
				}
			}
			// Provenance is captured at submission time: filtering the hub by
			// 工程/任务/会话 must keep working after the session file is gone.
			const engineRef = options.getEngineRef?.();
			const sessionName = options.getSessionName?.()?.trim();
			const vuln = options.store.create({
				projectId: project.id,
				projectName: project.name,
				...(options.getSessionId() ? { sessionId: options.getSessionId() as string } : {}),
				...(engineRef ? { engineId: engineRef.engineId, taskId: engineRef.taskId } : {}),
				...(sessionName ? { sessionName } : {}),
				source: options.getSource(),
				title,
				severity: params.severity,
				cvss: params.cvss,
				...(params.cvssVector?.trim() ? { cvssVector: params.cvssVector.trim() } : {}),
				target: params.target.trim(),
				...(params.category?.trim() ? { category: params.category.trim() } : {}),
				description: params.description,
				packet: params.packet,
				poc,
				...(params.repro?.trim() ? { repro: params.repro } : {}),
				...(params.remediation?.trim() ? { remediation: params.remediation } : {}),
				...(params.references?.length ? { references: params.references } : {}),
				...(normalizedEvidence.evidence?.length ? { evidence: normalizedEvidence.evidence } : {}),
				...(params.platform ? { platform: params.platform } : {}),
				...(params.appPackage?.trim() ? { appPackage: params.appPackage.trim() } : {}),
				...(params.appVersion?.trim() ? { appVersion: params.appVersion.trim() } : {}),
				...(linkedAsset ? { assetId: linkedAsset.id, assetLabel: linkedAsset.label } : {}),
			});
			if (linkedAsset) {
				try {
					options.linkAsset?.(linkedAsset.id, vuln);
				} catch {
					// The finding is already stored; a failed timeline append must not
					// turn a successful submission into an error.
				}
			}
			options.onSubmit?.(vuln);
			options.onChange?.();
			const warning = vuln.severityMismatch
				? `\n注意：等级与 CVSS 分数不一致（${vuln.cvss.toFixed(1)} 对应 ${severityForCvss(vuln.cvss)}），已照你给的等级记录，以评审模型最终结果为准。`
				: "";
			const titleNote = title === submittedTitle ? "" : `（标题已规范化为「${title}」：去掉了前缀与末尾标点）`;
			return {
				content: [
					{
						type: "text",
						text: `已提交到漏洞中枢：${vuln.label} ${vuln.title}（${severityTag(vuln.severity, vuln.cvss)}），状态：已确认，等级待评审模型校准。${linkedAsset ? `已关联资产 ${linkedAsset.label}。` : ""}${titleNote}${warning}`,
					},
				],
				details: { ok: true, id: vuln.id, label: vuln.label, severity: vuln.severity, status: vuln.status },
			};
		},
	});

	const list = defineTool({
		name: "vuln_list",
		label: "List findings",
		description:
			"List the findings already recorded for this project, newest first. Use it before reporting to avoid submitting a duplicate, and to reference existing ids in your summary.",
		promptSnippet: "List the findings already recorded in this project's vulnerability hub",
		parameters: listSchema,
		async execute(_toolCallId, params): Promise<AgentToolResult<ListDetails>> {
			const project = requireProject();
			const filters: SentinelVulnFilters = {
				...options.scopeFilters?.(),
				...(params.status ? { status: params.status as SentinelVulnStatus } : {}),
				...(params.severity ? { severity: [params.severity as SentinelVulnSeverity] } : {}),
				...(params.target?.trim() ? { target: params.target.trim() } : {}),
				...(params.search?.trim() ? { search: params.search.trim() } : {}),
			};
			const items = options.store.list(project.id, filters);
			if (items.length === 0) {
				return {
					content: [{ type: "text", text: "当前项目没有符合条件的漏洞记录。" }],
					details: { ok: true, count: 0 },
				};
			}
			const lines = items.map(
				(item) =>
					`${item.label} | ${item.severity} | CVSS ${item.cvss.toFixed(1)} | ${SENTINEL_VULN_STATUS_LABELS[item.status]} | ${item.target} | ${item.title}${item.assetLabel ? ` | 资产 ${item.assetLabel}` : ""}`,
			);
			return {
				content: [
					{
						type: "text",
						text: clip(
							`当前项目 ${items.length} 条漏洞记录（编号 | 等级 | CVSS | 状态 | 目标 | 标题）：\n${lines.join("\n")}`,
						),
					},
				],
				details: { ok: true, count: items.length },
			};
		},
	});

	const get = defineTool({
		name: "vuln_get",
		label: "Get finding",
		description:
			"Read one finding of this project in full, including its raw packet, evidence and the operator's timeline.",
		promptSnippet: "Read one finding from this project's vulnerability hub in full",
		parameters: getSchema,
		async execute(_toolCallId, params): Promise<AgentToolResult<GetDetails>> {
			const project = requireProject();
			const located = locate(project.id, params.id);
			if (!located.found) {
				return {
					content: [{ type: "text", text: located.text }],
					details: { ok: false, error: "not-found" },
					isError: true,
				};
			}
			const vuln = located.vuln;
			return {
				content: [{ type: "text", text: renderFull(evidencePathsToContainer(vuln, options.getWorkDir())) }],
				details: { ok: true, id: vuln.id, label: vuln.label, status: vuln.status },
			};
		},
	});

	const update = defineTool({
		name: "vuln_update",
		label: "Update finding",
		description:
			"Correct a finding this project's vulnerability hub holds: its status, severity, CVSS score, or a note — with the reason. Refused once the operator has acted on the record: from there only the operator changes it. Every change lands on the record's timeline under your name.",
		promptSnippet: "Correct a finding in the vulnerability hub (status, severity, CVSS, note) and say why",
		promptGuidelines: [
			"Use vuln_update to correct a record you already submitted, and say why in note: the reason goes into its timeline",
			"Never change a record the operator has reviewed. A refusal naming the operator's status is final: explain the correction to the operator instead",
			"Set confirmed only for a flaw you reproduced yourself, and false_positive only for one you showed does not exist",
		],
		parameters: updateSchema,
		async execute(_toolCallId, params): Promise<AgentToolResult<SubmitDetails>> {
			const project = requireProject();
			const located = locate(project.id, params.id);
			if (!located.found) {
				return {
					content: [{ type: "text", text: located.text }],
					details: { ok: false, error: "not-found" },
					isError: true,
				};
			}
			const vuln = located.vuln;
			// The operator's decision outranks the agent's, here as in the reviewer.
			if (operatorReviewed(vuln)) {
				return {
					content: [
						{
							type: "text",
							text: `操作员已经复核过 ${vuln.label}，Agent 不能再修改。需要更正时在回复里向操作员说明，不要重新提交一条。`,
						},
					],
					details: { ok: false, id: vuln.id, label: vuln.label, error: "operator-reviewed" },
					isError: true,
				};
			}
			if (params.cvss !== undefined && (!Number.isFinite(params.cvss) || params.cvss < 0 || params.cvss > 10)) {
				return {
					content: [{ type: "text", text: `CVSS 分数必须在 0.0-10.0 之间，收到 ${params.cvss}。` }],
					details: { ok: false, error: "invalid-cvss" },
					isError: true,
				};
			}
			if (vuln.review.verdict && (params.severity !== undefined || params.cvss !== undefined))
				return {
					content: [
						{ type: "text", text: "漏洞等级和 CVSS 以评审模型为准，Agent 不能覆盖；请向操作员说明更正依据。" },
					],
					details: { ok: false, error: "reviewer-rating" },
					isError: true,
				};
			const patch: SentinelVulnUpdate = {
				...(params.status ? { status: params.status } : {}),
				...(params.severity ? { severity: params.severity } : {}),
				...(params.cvss !== undefined ? { cvss: params.cvss } : {}),
				note: params.note.trim(),
			};
			const updated = options.store.update(vuln.id, patch, "agent");
			if (!updated) {
				return {
					content: [{ type: "text", text: `${vuln.label} 刚刚被移入回收站，没有修改。` }],
					details: { ok: false, id: vuln.id, label: vuln.label, error: "not-found" },
					isError: true,
				};
			}
			options.onChange?.();
			return {
				content: [
					{
						type: "text",
						text: `已修改 ${updated.label}：${describeChanges(vuln, updated)}。原因已记入时间线（${severityTag(updated.severity, updated.cvss)}，状态：${SENTINEL_VULN_STATUS_LABELS[updated.status]}）。`,
					},
				],
				details: {
					ok: true,
					id: updated.id,
					label: updated.label,
					severity: updated.severity,
					status: updated.status,
				},
			};
		},
	});

	const remove = defineTool({
		name: "vuln_delete",
		label: "Delete finding",
		description:
			"Move a finding of this project's vulnerability hub to the recycle bin, with the reason: a duplicate, a mistaken submission, a target that turned out to be out of scope. Refused once the operator has acted on the record. Nothing is erased: the operator restores the record or deletes it for good.",
		promptSnippet: "Move a mistaken finding to the vulnerability hub's recycle bin, with the reason",
		promptGuidelines: [
			"Use vuln_delete for a record that should not have been submitted, and say why: a duplicate, a mistake, a target out of scope",
			"It only moves the record to the recycle bin. Never delete a record to hide a finding the operator should see",
		],
		parameters: deleteSchema,
		async execute(_toolCallId, params): Promise<AgentToolResult<GetDetails>> {
			const project = requireProject();
			const located = locate(project.id, params.id);
			if (!located.found) {
				return {
					content: [{ type: "text", text: located.text }],
					details: { ok: false, error: "not-found" },
					isError: true,
				};
			}
			const vuln = located.vuln;
			if (operatorReviewed(vuln)) {
				return {
					content: [
						{
							type: "text",
							text: `操作员已经复核过 ${vuln.label}，Agent 不能删除。需要处理时在回复里向操作员说明。`,
						},
					],
					details: { ok: false, id: vuln.id, label: vuln.label, error: "operator-reviewed" },
					isError: true,
				};
			}
			const reason = params.reason.trim();
			const moved = options.store.recycle(project.id, [vuln.id], {
				by: options.getSource(),
				author: "agent",
				reason,
			});
			if (moved === 0) {
				return {
					content: [{ type: "text", text: `${vuln.label} 刚刚被移入回收站，没有重复操作。` }],
					details: { ok: false, id: vuln.id, label: vuln.label, error: "not-found" },
					isError: true,
				};
			}
			options.onChange?.();
			return {
				content: [
					{
						type: "text",
						text: `${vuln.label} 已移入回收站（原因：${reason}）。它不再出现在列表、统计和报告里；操作员可以在回收站恢复或彻底删除。`,
					},
				],
				details: { ok: true, id: vuln.id, label: vuln.label },
			};
		},
	});

	const retest = defineTool({
		name: "vuln_retest_report",
		label: "Report retest result",
		description:
			"Record what retesting one finding showed: whether the flaw is still present, fixed, or could not be settled, with the command you ran and its real output. It only appends to the finding's timeline. Status, severity and CVSS are left for the operator to change.",
		promptSnippet:
			"Record the result of retesting one finding (still present, fixed, inconclusive) with its command and output",
		promptGuidelines: [
			"Call vuln_retest_report once per retested finding, right after you ran its POC or reproduction steps",
			"Pass the command you actually ran and the output it really produced; never invent output to fill the fields",
			"Use inconclusive when the target is unreachable or the evidence does not settle it, and say why in note",
		],
		parameters: retestSchema,
		async execute(_toolCallId, params): Promise<AgentToolResult<RetestDetails>> {
			const project = requireProject();
			const located = locate(project.id, params.id);
			if (!located.found) {
				return {
					content: [{ type: "text", text: located.text }],
					details: { ok: false, error: "not-found" },
					isError: true,
				};
			}
			const vuln = located.vuln;
			const scope = options.retestIds ?? [];
			if (!scope.includes(vuln.id)) {
				return {
					content: [
						{
							type: "text",
							text: `本次复测不包含 ${vuln.label}，不能为它记录结论。只能报告这次复测选中的漏洞。`,
						},
					],
					details: { ok: false, id: vuln.id, label: vuln.label, error: "out-of-scope" },
					isError: true,
				};
			}
			const result = params.result as RetestResult;
			const updated = options.store.update(
				vuln.id,
				{ note: retestConclusionText(result, params.command, params.output, params.note) },
				"agent",
			);
			if (!updated) {
				return {
					content: [{ type: "text", text: `${vuln.label} 刚刚被移入回收站，没有记录结论。` }],
					details: { ok: false, id: vuln.id, label: vuln.label, error: "not-found" },
					isError: true,
				};
			}
			options.onChange?.();
			return {
				content: [
					{
						type: "text",
						text: `已把复测结论记入 ${updated.label} 的时间线：${RETEST_RESULT_LABELS[result]}。漏洞状态没有改动，由操作员决定是否更改。`,
					},
				],
				details: { ok: true, id: updated.id, label: updated.label, result },
			};
		},
	});

	// A retest conversation reports on the findings it was opened for and reads
	// the hub, and gets nothing that writes a record.
	if (options.retestIds) return [list, get, retest];
	return [submit, list, get, update, remove];
}
