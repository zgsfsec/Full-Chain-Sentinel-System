/**
 * Excel rendering of the asset inventory, for the console's export button.
 *
 * Same input contract as the Markdown report: every asset matching the filter,
 * every timeline entry and every linked finding. Three sheets keep the data
 * sortable: one row per asset, one row per timeline record, one row per linked
 * finding. Sheets and headers follow the console's server language.
 */

import {
	ASSET_KIND_LABELS,
	ASSET_KINDS,
	ASSET_OUTCOME_LABELS,
	ASSET_STATE_LABELS,
	assetPrefix,
} from "./asset-library.ts";
import type { SentinelAssetReportInput } from "./asset-markdown.ts";
import { getServerLanguage, t } from "./i18n.ts";
import type { SentinelAsset, SentinelAssetEntry, SentinelVulnSummary } from "./protocol.ts";
import { SENTINEL_VULN_SEVERITY_LABELS, SENTINEL_VULN_STATUS_LABELS } from "./vulnerabilities.ts";
import { buildXlsx, type XlsxCellValue, type XlsxSheet } from "./xlsx.ts";

export interface SentinelAssetWorkbook {
	filename: string;
	buffer: Buffer;
}

function formatTime(value: string): string {
	const parsed = Date.parse(value);
	return Number.isNaN(parsed)
		? value
		: new Date(parsed).toLocaleString(getServerLanguage() === "zh" ? "zh-CN" : "en-US", { hour12: false });
}

function outcomeLabel(outcome: SentinelAsset["lastOutcome"]): string {
	return outcome ? t(ASSET_OUTCOME_LABELS[outcome]) : "";
}

function authorLabel(entry: SentinelAssetEntry): string {
	return entry.author === "operator" ? t("操作员") : (entry.source ?? t("代理"));
}

/** The assets plus their findings, in the same order the Markdown report uses. */
export function buildAssetWorkbook(input: SentinelAssetReportInput): SentinelAssetWorkbook {
	const generatedAt = input.generatedAt ?? new Date();
	const ordered = [...input.assets].sort((left, right) => {
		const group = ASSET_KINDS.indexOf(left.kind) - ASSET_KINDS.indexOf(right.kind);
		if (group !== 0) return group;
		return right.lastSeenAt.localeCompare(left.lastSeenAt) || right.number - left.number;
	});

	const assetHeaders = [
		t("编号"),
		t("类型"),
		t("资产"),
		t("主机"),
		t("域名"),
		t("IP"),
		t("端口"),
		t("传输协议"),
		t("协议"),
		t("URL"),
		t("标题"),
		t("服务"),
		t("技术栈"),
		t("标签"),
		t("状态"),
		t("备注"),
		t("来源"),
		t("会话"),
		t("测试次数"),
		t("最近结论"),
		t("最近测试时间"),
		t("首次发现"),
		t("最近发现"),
		t("关联漏洞"),
	];
	const assetRows: XlsxCellValue[][] = ordered.map((asset) => {
		const vulns = input.vulnsByAsset.get(asset.id) ?? [];
		return [
			asset.label,
			t(ASSET_KIND_LABELS[asset.kind]),
			asset.name,
			asset.host,
			asset.domain ?? "",
			asset.ip ?? "",
			asset.port ?? "",
			asset.transport ?? "",
			asset.protocol ?? "",
			asset.url ?? "",
			asset.title ?? "",
			asset.server ?? "",
			asset.tech ?? "",
			asset.tags.join(", "),
			t(ASSET_STATE_LABELS[asset.status]),
			asset.remark ?? "",
			asset.source,
			asset.sessionName ?? "",
			asset.testCount,
			outcomeLabel(asset.lastOutcome),
			asset.lastTestedAt ? formatTime(asset.lastTestedAt) : "",
			formatTime(asset.firstSeenAt),
			formatTime(asset.lastSeenAt),
			vulns.map((vuln) => vuln.label).join(", "),
		];
	});

	const recordHeaders = [
		t("资产编号"),
		t("资产"),
		t("序号"),
		t("时间"),
		t("记录类型"),
		t("记录人"),
		t("结论"),
		t("方法"),
		t("关联漏洞"),
		t("内容"),
	];
	const recordRows: XlsxCellValue[][] = [];
	for (const asset of ordered) {
		for (const entry of asset.entries) {
			recordRows.push([
				asset.label,
				asset.name,
				entry.seq,
				formatTime(entry.at),
				entry.kind === "status" ? t("状态变更") : t("测试记录"),
				authorLabel(entry),
				entry.kind === "status" ? "" : t(ASSET_OUTCOME_LABELS[entry.outcome]),
				entry.method ?? "",
				entry.vulnLabel ?? "",
				entry.text,
			]);
		}
	}

	const vulnHeaders = [
		t("资产编号"),
		t("资产"),
		t("漏洞编号"),
		t("标题"),
		t("严重程度"),
		"CVSS",
		t("状态"),
		t("目标"),
		t("分类"),
	];
	const vulnRows: XlsxCellValue[][] = [];
	for (const asset of ordered) {
		for (const vuln of input.vulnsByAsset.get(asset.id) ?? []) {
			vulnRows.push(vulnRow(asset, vuln));
		}
	}

	const sheets: XlsxSheet[] = [
		{
			name: t("资产清单"),
			headers: assetHeaders,
			rows: assetRows,
			widths: [14, 10, 32, 24, 24, 18, 8, 10, 10, 40, 26, 22, 22, 20, 10, 30, 18, 18, 10, 12, 20, 20, 20, 24],
		},
		{
			name: t("测试记录"),
			headers: recordHeaders,
			rows: recordRows,
			widths: [14, 32, 8, 20, 12, 16, 12, 18, 14, 60],
		},
		{
			name: t("关联漏洞"),
			headers: vulnHeaders,
			rows: vulnRows,
			widths: [14, 32, 16, 36, 12, 8, 10, 28, 16],
		},
	];

	const stamp = generatedAt.toISOString().slice(0, 16).replace(/[-:T]/g, "");
	return {
		filename: `${assetPrefix(input.projectName)}-asset-inventory-${stamp}.xlsx`,
		buffer: buildXlsx(sheets),
	};
}

function vulnRow(asset: SentinelAsset, vuln: SentinelVulnSummary): XlsxCellValue[] {
	return [
		asset.label,
		asset.name,
		vuln.label,
		vuln.title,
		t(SENTINEL_VULN_SEVERITY_LABELS[vuln.severity]),
		vuln.cvss,
		t(SENTINEL_VULN_STATUS_LABELS[vuln.status]),
		vuln.target,
		vuln.category ?? "",
	];
}
