import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { SentinelNotifyGroup } from "../types.ts";
import { NotifyGroupEditor, NotifyPanel } from "./NotifyPanel.tsx";

const group: SentinelNotifyGroup = {
	id: "security",
	name: "安全团队",
	enabled: true,
	kinds: {
		runs: false,
		vulns: true,
		codeIntel: true,
		goals: false,
		engines: false,
		pocs: false,
		containerSecurity: true,
	},
	vulnSeverities: ["critical", "high", "medium", "low", "info"],
	targets: ["钉钉一群", "钉钉二群"].map((name, index) => ({
		id: String(index),
		name,
		enabled: true,
		channel: "dingtalk",
		webhook: "https://example.com/robot",
		secret: "",
		keyword: "",
	})),
};

test("the empty page explains how to create groups and their global scope", () => {
	const html = renderToStaticMarkup(
		<NotifyPanel
			config={{ groups: [], summaryLimit: 2000 }}
			status={{ at: null, ok: true }}
			onSave={() => {}}
			onTest={async () => null}
		/>,
	);
	expect(html).toContain("还没有通知组");
	expect(html).toContain("新增通知组");
	expect(html).toContain("所有通知组全局生效");
});

test("a group editor renders all seven categories and separate same-platform robots", () => {
	const html = renderToStaticMarkup(
		<NotifyGroupEditor group={group} onChange={() => {}} testing={null} results={{}} onTest={() => {}} />,
	);
	for (const label of [
		"运行报告",
		"漏洞评审结果",
		"开源情报",
		"持续目标结束",
		"工程完成",
		"POC 订阅失败",
		"容器安全告警",
		"钉钉一群",
		"钉钉二群",
	])
		expect(html).toContain(label);
	expect(html).toContain("已选 3 / 7");
	expect(html).toContain("手动通知发送到所有已启用组");
});

test("the severity boxes sit under the review-results switch, one per level", () => {
	const html = renderToStaticMarkup(
		<NotifyGroupEditor group={group} onChange={() => {}} testing={null} results={{}} onTest={() => {}} />,
	);
	// Seven categories plus five levels: 漏洞评审结果 is on for this group.
	expect(html.match(/type="checkbox"/g)).toHaveLength(12);
	expect(html).toContain('aria-label="漏洞等级"');
	for (const label of ["严重", "高危", "中危", "低危", "信息"]) expect(html).toContain(label);
	expect(html).not.toContain("没有勾选等级");

	// Off: the category is gone and its levels with it.
	const off = renderToStaticMarkup(
		<NotifyGroupEditor
			group={{ ...group, kinds: { ...group.kinds, vulns: false } }}
			onChange={() => {}}
			testing={null}
			results={{}}
			onTest={() => {}}
		/>,
	);
	expect(off.match(/type="checkbox"/g)).toHaveLength(7);
	expect(off).not.toContain('aria-label="漏洞等级"');

	// Every level unticked is a valid choice, and the editor says what it means.
	const empty = renderToStaticMarkup(
		<NotifyGroupEditor
			group={{ ...group, vulnSeverities: [] }}
			onChange={() => {}}
			testing={null}
			results={{}}
			onTest={() => {}}
		/>,
	);
	expect(empty.match(/type="checkbox"/g)).toHaveLength(12);
	expect(empty.match(/checked=""/g)).toHaveLength(3);
	expect(empty).toContain("没有勾选等级");
});

test("the group list names the levels each group is told about", () => {
	const html = renderToStaticMarkup(
		<NotifyPanel
			config={{
				groups: [
					{ ...group, id: "some", name: "只看高危", vulnSeverities: ["critical", "high"] },
					{ ...group, id: "every", name: "全部等级" },
					{ ...group, id: "none", name: "未选", vulnSeverities: [] },
				],
				summaryLimit: 2000,
			}}
			status={{ at: null, ok: true }}
			onSave={() => {}}
			onTest={async () => null}
		/>,
	);
	expect(html).toContain("漏洞评审结果（严重 / 高危）");
	expect(html).toContain("漏洞评审结果（全部等级）");
	expect(html).toContain("漏洞评审结果（未选等级）");
});

test("delivery results distinguish same-platform robots and show the failing recipient", () => {
	const html = renderToStaticMarkup(
		<NotifyPanel
			config={{ groups: [group], summaryLimit: 2000 }}
			status={{
				at: 1,
				ok: false,
				subject: "测试报告",
				deliveries: [
					{
						groupId: group.id,
						groupName: group.name,
						targetId: "0",
						targetName: "钉钉一群",
						channel: "dingtalk",
						ok: true,
					},
					{
						groupId: group.id,
						groupName: group.name,
						targetId: "1",
						targetName: "钉钉二群",
						channel: "dingtalk",
						ok: false,
						error: "HTTP 503",
					},
				],
			}}
			onSave={() => {}}
			onTest={async () => null}
		/>,
	);
	expect(html).toContain("安全团队 / 钉钉一群");
	expect(html).toContain("安全团队 / 钉钉二群");
	expect(html).toContain("HTTP 503");
});
