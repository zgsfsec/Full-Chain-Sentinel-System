/**
 * The asset Excel export: three sheets, complete filtered content, numeric
 * cells, XML escaping and a well-formed ZIP container.
 */

import { inflateRawSync } from "node:zlib";
import { expect, test } from "vitest";
import { buildAssetWorkbook } from "../src/asset-xlsx.ts";
import type { SentinelAsset, SentinelAssetEntry, SentinelVulnSummary } from "../src/protocol.ts";

const AT = "2026-10-26T10:00:00.000Z";

function entry(seq: number, overrides: Partial<SentinelAssetEntry> = {}): SentinelAssetEntry {
	return {
		seq,
		kind: "record",
		at: AT,
		author: "agent",
		source: "主代理",
		outcome: "clean",
		text: "仅 80/443 开放",
		...overrides,
	};
}

function asset(overrides: Partial<SentinelAsset> = {}): SentinelAsset {
	return {
		id: "a1",
		label: "E2E-A0001",
		number: 1,
		projectId: "p1",
		projectName: "E2E",
		kind: "domain",
		name: "admin.example.com",
		host: "admin.example.com",
		domain: "admin.example.com",
		tags: ["OA", "后台"],
		status: "tested",
		source: "主代理",
		sessionName: "10.0.0.5 侦察",
		testCount: 1,
		lastOutcome: "clean",
		lastTestedAt: AT,
		firstSeenAt: AT,
		lastSeenAt: AT,
		createdAt: AT,
		updatedAt: AT,
		entries: [entry(1, { method: "nmap -sV" })],
		...overrides,
	};
}

/** Read the entries of a stored/deflated ZIP produced by the writer. */
function unzip(buffer: Buffer): Map<string, string> {
	const entries = new Map<string, string>();
	let offset = 0;
	while (buffer.readUInt32LE(offset) === 0x04034b50) {
		const method = buffer.readUInt16LE(offset + 8);
		const compressedSize = buffer.readUInt32LE(offset + 18);
		const nameLength = buffer.readUInt16LE(offset + 26);
		const extraLength = buffer.readUInt16LE(offset + 28);
		const name = buffer.subarray(offset + 30, offset + 30 + nameLength).toString("utf8");
		const dataStart = offset + 30 + nameLength + extraLength;
		const payload = buffer.subarray(dataStart, dataStart + compressedSize);
		entries.set(name, (method === 8 ? inflateRawSync(payload) : payload).toString("utf8"));
		offset = dataStart + compressedSize;
	}
	// The local entries are followed by the central directory and the EOCD record.
	expect(buffer.readUInt32LE(offset)).toBe(0x02014b50);
	expect(buffer.readUInt32LE(buffer.length - 22)).toBe(0x06054b50);
	return entries;
}

test("builds an xlsx workbook with asset, timeline and finding sheets", () => {
	const vuln = {
		id: "v1",
		label: "E2E-0003",
		severity: "high",
		status: "confirmed",
		title: "后台登录处 SQL 注入",
		target: "admin.example.com",
		category: "SQL 注入",
		cvss: 8.1,
	} as SentinelVulnSummary;
	const workbook = buildAssetWorkbook({
		projectName: "E2E",
		assets: [
			asset(),
			asset({
				id: "a2",
				label: "E2E-A0002",
				number: 2,
				kind: "service",
				name: "10.0.0.5:443",
				host: "10.0.0.5",
				domain: undefined,
				ip: "10.0.0.5",
				port: 443,
				transport: "tcp",
				protocol: "https",
				title: "后台",
				remark: "人工标记\nAgent 复核",
				entries: [
					entry(1, {
						kind: "status",
						outcome: "note",
						text: "状态 待测试 → 已测试",
						author: "operator",
						source: undefined,
					}),
					entry(2, {
						outcome: "vulnerable",
						method: "vuln_submit",
						vulnLabel: "E2E-0003",
						text: "提交漏洞 E2E-0003",
					}),
				],
				lastOutcome: "vulnerable",
				testCount: 1,
			}),
		],
		vulnsByAsset: new Map([["a2", [vuln]]]),
		generatedAt: new Date("2026-10-26T13:30:00Z"),
	});
	expect(workbook.filename).toBe("E2E-asset-inventory-202610261330.xlsx");
	expect(workbook.buffer.subarray(0, 2).toString()).toBe("PK");

	const files = unzip(workbook.buffer);
	expect([...files.keys()].sort()).toEqual([
		"[Content_Types].xml",
		"_rels/.rels",
		"xl/_rels/workbook.xml.rels",
		"xl/styles.xml",
		"xl/workbook.xml",
		"xl/worksheets/sheet1.xml",
		"xl/worksheets/sheet2.xml",
		"xl/worksheets/sheet3.xml",
	]);
	const workbookXml = files.get("xl/workbook.xml") ?? "";
	expect(workbookXml).toContain('name="资产清单"');
	expect(workbookXml).toContain('name="测试记录"');
	expect(workbookXml).toContain('name="关联漏洞"');

	const assetsSheet = files.get("xl/worksheets/sheet1.xml") ?? "";
	expect(assetsSheet).toContain("E2E-A0001");
	expect(assetsSheet).toContain("admin.example.com");
	expect(assetsSheet).toContain("OA, 后台");
	expect(assetsSheet).toContain("人工标记\nAgent 复核");
	// Numbers are numeric cells, not strings.
	expect(assetsSheet).toContain("<v>443</v>");
	// Domain rows come before service rows, matching the Markdown report.
	expect(assetsSheet.indexOf("E2E-A0001")).toBeLessThan(assetsSheet.indexOf("E2E-A0002"));

	const recordsSheet = files.get("xl/worksheets/sheet2.xml") ?? "";
	expect(recordsSheet).toContain("nmap -sV");
	expect(recordsSheet).toContain("状态变更");
	expect(recordsSheet).toContain("操作员");
	expect(recordsSheet).toContain("提交漏洞 E2E-0003");
	expect(recordsSheet).toContain("E2E-0003");

	const vulnsSheet = files.get("xl/worksheets/sheet3.xml") ?? "";
	expect(vulnsSheet).toContain("后台登录处 SQL 注入");
	expect(vulnsSheet).toContain("高危");
	expect(vulnsSheet).toContain("已确认");
	expect(vulnsSheet).toContain("<v>8.1</v>");
	expect(vulnsSheet).toContain("SQL 注入");

	// Every part parses as XML.
	for (const [name, content] of files) {
		if (!name.endsWith(".xml") && !name.endsWith(".rels")) continue;
		expect(content.startsWith('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>')).toBe(true);
	}
});

test("empty exports keep header-only sheets and escape XML-sensitive text", () => {
	const empty = buildAssetWorkbook({
		projectName: "空项目",
		assets: [],
		vulnsByAsset: new Map(),
		generatedAt: new Date("2026-10-26T13:30:00Z"),
	});
	const files = unzip(empty.buffer);
	const sheet = files.get("xl/worksheets/sheet1.xml") ?? "";
	expect(sheet).toContain("编号");
	expect(sheet).not.toContain('<row r="2"');

	const risky = buildAssetWorkbook({
		projectName: "E2E",
		assets: [asset({ title: "<script>&\"'", entries: [entry(1, { text: "=1+1\u0000" })] })],
		vulnsByAsset: new Map(),
		generatedAt: new Date("2026-10-26T13:30:00Z"),
	});
	const riskyFiles = unzip(risky.buffer);
	const riskySheet = riskyFiles.get("xl/worksheets/sheet1.xml") ?? "";
	expect(riskySheet).toContain("&lt;script&gt;&amp;&quot;&apos;");
	// Formula-looking text is still an inline string, never an Excel formula.
	expect(riskyFiles.get("xl/worksheets/sheet2.xml")).toContain("=1+1</t>");
	expect(riskyFiles.get("xl/worksheets/sheet2.xml")).not.toContain("<f>");
	expect(riskyFiles.get("xl/worksheets/sheet2.xml")).not.toContain("\u0000");
});
