/**
 * The vulnerability hub's retest: what the agent is told when the operator asks
 * for selected findings to be checked again.
 *
 * A retest is its own conversation. The operator picks records in the hub, the
 * console opens a new session and sends the list as its first prompt, and the
 * agent works through them one by one. What the agent may do with a record is
 * narrower than in an ordinary session: it reads the record and reports what it
 * observed, and nothing else. Status, severity and CVSS stay the operator's to
 * change once the retest is done, which is why a retest conversation mounts no
 * tool that writes them.
 */

import type { SentinelVulnerability } from "./protocol.ts";
import { SENTINEL_VULN_SEVERITY_LABELS, SENTINEL_VULN_STATUS_LABELS } from "./vulnerabilities.ts";

/** What a retest concluded about one finding. */
export const RETEST_RESULTS = ["still_present", "fixed", "inconclusive"] as const;
export type RetestResult = (typeof RETEST_RESULTS)[number];

/** The same three in the words the timeline uses. */
export const RETEST_RESULT_LABELS: Record<RetestResult, string> = {
	still_present: "仍存在",
	fixed: "已修复",
	inconclusive: "无法确认",
};

/** Longest command, output or remark one conclusion keeps on the timeline; the rest is cut with a note. */
const MAX_EVIDENCE_CHARS = 2000;

function clip(text: string): string {
	const trimmed = text.trim();
	return trimmed.length <= MAX_EVIDENCE_CHARS ? trimmed : `${trimmed.slice(0, MAX_EVIDENCE_CHARS)}…（已截断）`;
}

/** The conversation's name, so the operator finds it in the session list at a glance. */
export function retestSessionName(vulns: readonly SentinelVulnerability[]): string {
	return vulns.length === 1 ? `漏洞复测 ${vulns[0].label}` : `漏洞复测 ${vulns.length} 条`;
}

/** The first prompt of a retest conversation: what to check, how, and what must stay untouched. */
export function buildRetestPrompt(vulns: readonly SentinelVulnerability[]): string {
	const lines = vulns.map(
		(vuln, index) =>
			`${index + 1}. ${vuln.label} | ${SENTINEL_VULN_SEVERITY_LABELS[vuln.severity]} | CVSS ${vuln.cvss.toFixed(1)} | ${SENTINEL_VULN_STATUS_LABELS[vuln.status]} | ${vuln.target} | ${vuln.title}`,
	);
	return [
		`漏洞复测任务：操作员选中了 ${vulns.length} 条漏洞记录，请逐条复测它们现在是否仍然存在。`,
		"",
		"待复测的漏洞（编号 | 等级 | CVSS | 当前状态 | 目标 | 标题）：",
		...lines,
		"",
		"每条漏洞按下面的步骤做：",
		"1. 用 vuln_get 读出完整记录：目标、原始数据包、一键复现 POC、复现步骤和证据。",
		"2. 在项目容器里重新执行 POC，对照记录里的「成功判定」判断漏洞是否还在。记录没有 POC 时，按原始数据包和复现步骤手工复现。只做验证，不要修改、破坏或清理目标。",
		"3. 复测完一条，立刻用 vuln_retest_report 记录结论：result 填 still_present（漏洞仍在）、fixed（已修复）或 inconclusive（无法确认，例如目标不可达或证据不足）；command 和 output 填你实际执行的命令和真实输出，不要编造。",
		"",
		"约束：",
		"- 不要修改漏洞的状态、等级或 CVSS，不要提交新的漏洞，也不要删除记录：状态由操作员看过你的结论后手动更改。",
		"- 每条漏洞都要给出结论；确实复测不了的也要报告 inconclusive 并写明原因。",
		"- 全部复测完后，用一段话汇总每条漏洞的结论。",
	].join("\n");
}

/** The timeline entry each finding gets once its retest has started. */
export function retestStartedText(sessionName: string): string {
	return `发起复测（对话：${sessionName}）`;
}

/** The timeline entry one reported conclusion leaves: the verdict, then the evidence it rests on. */
export function retestConclusionText(result: RetestResult, command: string, output: string, note?: string): string {
	const parts = [`复测结论：${RETEST_RESULT_LABELS[result]}`, `命令：${clip(command)}`, `输出：${clip(output)}`];
	if (note?.trim()) parts.push(`说明：${clip(note)}`);
	return parts.join("；");
}
