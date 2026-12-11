import type { SentinelClientMessage, SentinelServerMessage } from "../../../src/protocol.ts";
import type { ClientExample, ServerExample } from "./types.ts";

/** Every message of one POC run carries the id the server chose for it. */
const POC_RUN_ID = "4c8e2a61-9f7b-4d3a-b5e0-7a1d6c2f9b38";

/** One valid example of each browser-to-server message described in vulns.md. */
export const client = {
	list_vulns: {
		type: "list_vulns",
		filters: {
			ids: ["id-1"],
			status: "fixed",
			severity: ["low"],
			target: "text",
			search: "text",
			dubious: false,
		},
		page: 1,
		pageSize: 50,
		withIds: false,
	},
	get_vuln: {
		type: "get_vuln",
		id: "id-1",
	},
	update_vuln: {
		type: "update_vuln",
		id: "id-1",
		patch: {
			status: "fixed",
			severity: "low",
			cvss: 2,
			note: "示例文本",
		},
	},
	retry_vuln_review: {
		type: "retry_vuln_review",
		id: "id-1",
		force: false,
	},
	review_confirmed_vulns: {
		type: "review_confirmed_vulns",
	},
	retest_vulns: {
		type: "retest_vulns",
		ids: ["id-1"],
	},
	preview_vuln_delete: {
		type: "preview_vuln_delete",
		ids: ["id-1"],
		purge: false,
	},
	delete_vulns: {
		type: "delete_vulns",
		ids: ["id-1"],
	},
	restore_vulns: {
		type: "restore_vulns",
		ids: ["id-1"],
	},
	purge_vulns: {
		type: "purge_vulns",
		ids: ["id-1"],
	},
	export_vulns: {
		type: "export_vulns",
		filters: {
			ids: ["id-1"],
			status: "fixed",
			severity: ["low"],
			target: "text",
			search: "text",
			dubious: false,
		},
	},
	run_vuln_poc: { type: "run_vuln_poc", id: "id-1", cols: 120, rows: 30 },
	vuln_poc_input: { type: "vuln_poc_input", runId: POC_RUN_ID, data: "y\r\n" },
	stop_vuln_poc: { type: "stop_vuln_poc", runId: POC_RUN_ID },
} satisfies Partial<{ [K in SentinelClientMessage["type"]]: ClientExample<K> }>;

/** One valid example of each server-to-browser message described in vulns.md. */
export const server = {
	vulns: {
		type: "vulns",
		items: [
			{
				number: 2,
				description: "nmap -sV -p 443 example.com",
				status: "fixed",
				source: "text",
				id: "id-1",
				projectId: "project-1",
				target: "text",
				title: "示例文本",
				label: "示例文本",
				createdAt: "2026-11-24T08:30:00.000Z",
				updatedAt: "text",
				review: {
					state: "done",
					at: 1763973000000,
				},
				projectName: "示例文本",
				sessionName: "示例文本",
				assetLabel: "示例文本",
				severity: "low",
				cvss: 2,
				cvssVector: "text",
				category: "text",
				platform: "android",
				appPackage: "text",
				appVersion: "text",
				repro: "text",
				remediation: "text",
				references: ["text"],
				severityMismatch: true,
			},
		],
		stats: {
			total: 2,
			bySeverity: {
				low: 2,
				high: 2,
				info: 2,
				medium: 2,
				critical: 2,
			},
			byStatus: {
				fixed: 2,
				confirmed: 2,
				false_positive: 2,
			},
			recycled: 2,
		},
		total: 2,
		page: 1,
		pageSize: 50,
		hasMore: false,
		ids: ["id-1"],
	},
	vulns_changed: {
		type: "vulns_changed",
		stats: {
			total: 2,
			bySeverity: {
				low: 2,
				high: 2,
				info: 2,
				medium: 2,
				critical: 2,
			},
			byStatus: {
				fixed: 2,
				confirmed: 2,
				false_positive: 2,
			},
			recycled: 2,
		},
	},
	vuln: {
		type: "vuln",
		vuln: {
			review: {
				state: "done",
				severity: "low",
				cvss: 2,
				cvssVector: "text",
				verdict: "solid",
				reason: "示例错误信息",
				model: "text",
				error: "示例错误信息",
				agentSeverity: "low",
				agentCvss: 2,
				at: 1763973000000,
			},
			id: "id-1",
			label: "示例文本",
			number: 2,
			projectId: "project-1",
			projectName: "示例文本",
			sessionName: "示例文本",
			assetLabel: "示例文本",
			source: "text",
			title: "示例文本",
			severity: "low",
			cvss: 2,
			cvssVector: "text",
			status: "fixed",
			target: "text",
			category: "text",
			platform: "android",
			appPackage: "text",
			appVersion: "text",
			description: "nmap -sV -p 443 example.com",
			packet: "text",
			poc: {
				filename: "poc.sh",
				script: "#!/bin/sh\necho proof\n",
				command: "sh poc.sh",
				successCriteria: "输出 proof",
				output: "proof",
			},
			repro: "text",
			remediation: "text",
			references: ["text"],
			createdAt: "2026-11-24T08:30:00.000Z",
			updatedAt: "text",
			evidence: [
				{
					kind: "file",
				},
			],
			notes: [
				{
					at: "2026-11-24T08:30:00.000Z",
					author: "system",
					text: "示例文本",
				},
			],
			severityMismatch: true,
			deletedAt: "2026-11-24T08:30:00.000Z",
			deletedBy: "操作员",
			deleteReason: "示例文本",
		},
	},
	vuln_result: {
		type: "vuln_result",
		action: "text",
		ok: true,
		error: "示例错误信息",
	},
	vuln_review_result: {
		type: "vuln_review_result",
		id: "id-1",
		ok: true,
		error: "示例错误信息",
	},
	vuln_retest_started: {
		type: "vuln_retest_started",
		sessionId: "session-1",
		sessionPath: "/sessions/session-1.jsonl",
		ids: ["id-1"],
		count: 2,
	},
	vuln_delete_preview: {
		type: "vuln_delete_preview",
		count: 2,
		evidence: 2,
		notes: 2,
	},
	vulns_deleted: {
		type: "vulns_deleted",
		count: 2,
	},
	vulns_restored: {
		type: "vulns_restored",
		count: 2,
	},
	vulns_purged: {
		type: "vulns_purged",
		count: 2,
	},
	vuln_poc_started: {
		type: "vuln_poc_started",
		runId: POC_RUN_ID,
		vulnId: "id-1",
		// The stored command (`python3 poc.py`), pointing at the copy of the script this run wrote.
		command: "python3 /work/.sentinel/poc/E2E-0001/poc.py",
		cwd: "/work",
		startedAt: 1795488000000,
		replay: "[*] probing https://shop.example.com\r\n",
	},
	vuln_poc_failed: {
		type: "vuln_poc_failed",
		id: "id-1",
		error: "项目容器未运行：sentinel-3f2b8c14-9d5e",
	},
	vuln_poc_output: { type: "vuln_poc_output", runId: POC_RUN_ID, data: "[+] 42 rows leaked\r\n" },
	vuln_poc_exit: { type: "vuln_poc_exit", runId: POC_RUN_ID, code: 0, durationMs: 3200, stopped: false },
	vulns_export: {
		type: "vulns_export",
		filename: "示例文本",
		markdown: "text",
	},
} satisfies Partial<{ [K in SentinelServerMessage["type"]]: ServerExample<K> }>;
