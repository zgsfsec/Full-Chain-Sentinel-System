/**
 * Static-render tests for the landing page.
 *
 * The page is a fixed shape: the page head (whose title is the project
 * switcher), the environment row, the metric strip, three overview blocks and
 * two ten-row streams. What these assertions pin down is that the streams
 * carry the project's own records — both approval buckets together, blocked
 * commands with their reason — and that neither stream grows past ten rows,
 * since the pages behind them hold the rest.
 */

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { DashboardPage } from "./DashboardPage.tsx";
import {
	EMPTY_PROXY_CONFIG,
	type SentinelEngine,
	type SentinelGateDecision,
	type SentinelProjectInfo,
	type SentinelVulnStats,
	type SentinelVulnSummary,
	type SessionInfoView,
} from "../types.ts";

const STATS: SentinelVulnStats = {
	total: 37,
	bySeverity: { critical: 3, high: 9, medium: 14, low: 8, info: 3 },
	byStatus: { confirmed: 12, false_positive: 2, fixed: 23 },
	recycled: 0,
};

const PROJECT: SentinelProjectInfo = { id: "p1", name: "支付网关渗透测试", cwd: "/work/pay-gateway", state: "running" };

const SESSIONS: SessionInfoView[] = [
	{
		id: "s1",
		name: "支付回调签名排查",
		path: "/tmp/s1.jsonl",
		cwd: "/work/pay-gateway",
		created: "2026-10-19T00:00:00.000Z",
		modified: "2026-10-19T01:00:00.000Z",
		messageCount: 46,
		firstMessage: "排查回调签名",
	},
];

const ENGINES: SentinelEngine[] = [];

function vuln(overrides: Partial<SentinelVulnSummary> = {}): SentinelVulnSummary {
	return {
		id: "v1",
		label: "PAY-0037",
		number: 37,
		projectId: "p1",
		projectName: "支付网关渗透测试",
		source: "主代理",
		title: "支付回调签名可绕过",
		severity: "critical",
		cvss: 9.1,
		status: "confirmed",
		target: "pay-gateway.internal/api/v2/callback",
		category: "业务逻辑",
		description: "签名可重放",
		createdAt: "2026-10-19T00:00:00.000Z",
		updatedAt: "2026-10-19T01:00:00.000Z",
		severityMismatch: false,
		review: { state: "done", verdict: "solid", severity: "critical", cvss: 9.1, at: 1_700_000_000_000 },
		...overrides,
	};
}

function decision(overrides: Partial<SentinelGateDecision> = {}): SentinelGateDecision {
	return {
		id: "gate-1",
		at: 1_700_000_000_000,
		projectId: "p1",
		projectName: "支付网关渗透测试",
		sessionId: "s1",
		source: "主代理",
		tool: "bash",
		command: "curl -s -X POST https://pay-gateway.internal/api/v2/refund",
		cwd: "/work/pay-gateway",
		approval: "ai",
		decision: "allow",
		latencyMs: 412,
		...overrides,
	};
}

function render(overrides: Partial<Parameters<typeof DashboardPage>[0]> = {}): string {
	return renderToStaticMarkup(
		<DashboardPage
			project={PROJECT}
			projects={[PROJECT]}
			proxyConfig={EMPTY_PROXY_CONFIG}
			busy={false}
			mode="auto"
			connected
			sessions={SESSIONS}
			runningSessions={[]}
			engines={ENGINES}
			pendingApprovals={2}
			vulnStats={STATS}
			vulns={[vuln()]}
			gateDecisions={[decision()]}
			loading={false}
			onNavigate={() => {}}
			onOpenSession={() => {}}
			onSwitchProject={() => {}}
			onCreateProject={async () => null}
			onManageProjects={() => {}}
			{...overrides}
		/>,
	);
}

describe("DashboardPage", () => {
	test("the three overview blocks sit above both streams", () => {
		const html = render();
		expect(html).toContain("Agent 提交的漏洞");
		expect(html).toContain("审批命令");
		expect(html).toContain("运行状态");
		expect(html).toContain("最近会话");
		expect(html).toContain("漏洞分布");
		expect(html).toContain("PAY-0037");
		expect(html).toContain("支付回调签名排查");
		// 运行状态 / 最近会话 / 漏洞分布 come first; the two streams follow them.
		expect(html.indexOf("dashboard__cols--3")).toBeLessThan(html.indexOf("dashboard__cols--2"));
	});

	test("the title is the project switcher and the environment row carries mode, container and exit IP", () => {
		const html = render();
		expect(html).toContain("project-switcher");
		expect(html).toContain("切换项目：支付网关渗透测试");
		expect(html).toContain("自动执行");
		expect(html).toContain("容器运行中");
		// Nothing is fetched in a static render, so the exit IP shows its placeholder.
		expect(html).toContain("出口 IP");
		// The mode tag is the console's own, so it only shows while the socket is connected.
		expect(render({ connected: false })).not.toContain("自动执行");
	});

	test("AI and automatic approvals share one stream, and a block keeps its reason", () => {
		const html = render({
			gateDecisions: [
				decision({ id: "gate-1", approval: "ai", decision: "block", reason: "批量注入会写入生产库" }),
				decision({ id: "gate-2", approval: "auto", command: "cat /work/pay-gateway/logs/app.log" }),
				decision({ id: "gate-3", approval: "human", command: "rm -rf /work/pay-gateway/tmp/*" }),
			],
		});
		expect(html).toContain("AI 判定");
		expect(html).toContain("自动放行");
		expect(html).toContain("人工放行");
		expect(html).toContain("拦截");
		expect(html).toContain("批量注入会写入生产库");
	});

	test("a rule's block in rule mode is not badged 自动放行", () => {
		const html = render({
			gateDecisions: [decision({ approval: "auto", decision: "block", reason: "规则「破坏文件系统」" })],
		});
		expect(html).toContain("规则拦截");
		expect(html).not.toContain("自动放行");
	});

	test("neither stream shows more than ten rows", () => {
		const vulns = Array.from({ length: 12 }, (_, index) =>
			vuln({ id: `v${index}`, label: `PAY-${String(index).padStart(4, "0")}`, number: index }),
		);
		const decisions = Array.from({ length: 12 }, (_, index) =>
			decision({ id: `gate-${index}`, command: `command-number-${index}` }),
		);
		const html = render({ vulns, gateDecisions: decisions });
		expect(html).toContain("PAY-0009");
		expect(html).not.toContain("PAY-0010");
		expect(html).toContain("command-number-9");
		expect(html).not.toContain("command-number-10");
	});

	test("the metric strip counts the project's own numbers", () => {
		const html = render();
		expect(html).toContain("运行中任务");
		expect(html).toContain("待审批");
		expect(html).toContain("37");
		expect(html).toContain("共 37 个");
		expect(html).toContain("已确认 12");
		expect(html).toContain("共 1 个会话");
	});

	test("an empty project says so instead of drawing empty tables", () => {
		const html = render({ vulns: [], gateDecisions: [], sessions: [], vulnStats: { ...STATS, total: 0 } });
		expect(html).toContain("暂无漏洞记录");
		expect(html).toContain("暂无审批命令");
		expect(html).toContain("在对话中输入目标和测试范围");
	});

	test("while loading, the page shows the reading line and skeletons", () => {
		const html = render({ loading: true });
		expect(html).toContain("正在读取项目状态…");
		expect(html).toContain("ant-skeleton");
	});
});
