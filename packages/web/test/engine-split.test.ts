import { expect, test } from "vitest";
import { buildSplitCreateInputs, splitTaskLines, splitTaskName } from "../webui/src/engine-targets.ts";
import type { SentinelEngineCreateInput } from "../webui/src/types.ts";

const limits = { concurrency: 10, roundLimit: 5, maxRetries: 1, tokenLimit: null, timeLimitMin: null };

test("splitTaskLines keeps one trimmed task per non-empty line", () => {
	expect(splitTaskLines("10.0.0.1 这台是 Web 服务器\n\n  https://example.com  \r\n10.0.0.2  ")).toEqual([
		"10.0.0.1 这台是 Web 服务器",
		"https://example.com",
		"10.0.0.2",
	]);
	expect(splitTaskLines("   \n\t\n")).toEqual([]);
});

test("splitTaskName numbers each copy after the original name", () => {
	expect(splitTaskName("内网渗透", 0)).toBe("内网渗透 1");
	expect(splitTaskName(" 内网渗透 ", 9)).toBe("内网渗透 10");
});

test("engagement splits carry over the shared configuration with one target per line", () => {
	const base: SentinelEngineCreateInput = {
		name: "内网渗透",
		targets: "10.0.0.1\n10.0.0.2",
		reportTemplateId: "builtin-pentest",
		doctrines: ["attack-defense-web"],
		presetIds: ["p1"],
		presetOptional: false,
		verifiersEnabled: false,
		limits,
		gateMode: "rule-block",
		capabilities: { droid: true, ios: false, credentials: true, hives: true },
		schedule: { timezone: "Asia/Shanghai", startAt: 1_800_000_000_000 },
		manualStart: false,
	};
	const inputs = buildSplitCreateInputs(base, splitTaskLines(base.targets ?? ""), {
		acceptanceGoal: "不应出现在工程目标里",
		attachments: [],
		projectId: "project-1",
	});
	expect(inputs).toEqual([
		{ ...base, name: "内网渗透 1", targets: "10.0.0.1" },
		{ ...base, name: "内网渗透 2", targets: "10.0.0.2" },
	]);
});

test("engagement splits keep the manual-start choice", () => {
	const base: SentinelEngineCreateInput = {
		name: "内网渗透",
		targets: "10.0.0.1\n10.0.0.2",
		reportTemplateId: "builtin-pentest",
		doctrines: ["attack-defense-web"],
		limits,
		gateMode: "auto",
		manualStart: true,
	};
	const inputs = buildSplitCreateInputs(base, splitTaskLines(base.targets ?? ""));
	expect(inputs.map((input) => [input.name, input.manualStart])).toEqual([
		["内网渗透 1", true],
		["内网渗透 2", true],
	]);
});

test("engagement splits attach uploaded files to each copy", () => {
	const base: SentinelEngineCreateInput = {
		name: "内网渗透",
		targets: "10.0.0.1\n10.0.0.2",
		reportTemplateId: "builtin-pentest",
		doctrines: ["attack-defense-web"],
		limits,
	};
	const attachments = [{ name: "清单.txt", path: "/work/项目 A/uploads/清单.txt", size: 128, projectId: "project-1" }];
	const inputs = buildSplitCreateInputs(base, splitTaskLines(base.targets ?? ""), {
		attachments,
		projectId: "project-1",
	});
	expect(inputs).toHaveLength(2);
	for (const input of inputs) {
		expect(input.targets).toContain("附件分析");
		expect(input.targets).toContain("/work/项目 A/uploads/清单.txt");
	}
	expect(inputs[0]?.targets?.startsWith("10.0.0.1\n")).toBe(true);
	expect(inputs[1]?.targets?.startsWith("10.0.0.2\n")).toBe(true);
});

test("team splits use each line as the brief and append the acceptance goal", () => {
	const base: SentinelEngineCreateInput = {
		kind: "team",
		name: "资料整理小组",
		brief: "整理 A\n整理 B",
		reportTemplateId: "builtin-pentest",
		presetIds: [],
		presetOptional: true,
		verifiersEnabled: true,
		limits,
		gateMode: "auto",
		capabilities: { droid: false, ios: false, credentials: false, localBoard: true, hives: false },
	};
	const inputs = buildSplitCreateInputs(base, splitTaskLines(base.brief ?? ""), {
		acceptanceGoal: "给出修改清单",
	});
	expect(inputs.map((input) => ({ name: input.name, brief: input.brief }))).toEqual([
		{ name: "资料整理小组 1", brief: "整理 A\n\n验收目标：\n给出修改清单" },
		{ name: "资料整理小组 2", brief: "整理 B\n\n验收目标：\n给出修改清单" },
	]);
	expect(inputs[0]?.verifiersEnabled).toBe(true);
	expect(inputs[0]?.kind).toBe("team");
});
