/**
 * Render smoke test for the vulnerability hub.
 *
 * The hub is read-mostly: the list states what was submitted and how it was
 * reviewed, and the detail pane is where the operator's decision is recorded.
 * What is pinned here: the totals and severity counts, the row content, the
 * review calibration chips, the active filters as removable chips, the delete
 * confirmation's counts, the detail pane's provenance and review opinion, what
 * each of the detail's three tabs holds, and what the recycle bin offers in
 * place of a review.
 *
 * Both the delete dialog and the detail drawer render inline (`getContainer`
 * false), so a static render contains their content and this test can read it.
 */

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { fixturePoc } from "../../../test/vuln-poc-fixture.ts";
import type {
	SentinelEngine,
	SentinelVulnerability,
	SentinelVulnFilters,
	SentinelVulnStats,
	SentinelVulnSummary,
	SessionInfoView,
} from "../types.ts";
import { VulnDeleteBody, VulnDetailBody, VulnPage, VulnRetestBody } from "./VulnPage.tsx";

const stats: SentinelVulnStats = {
	total: 2,
	bySeverity: { critical: 0, high: 2, medium: 0, low: 0, info: 0 },
	byStatus: { confirmed: 2, false_positive: 0, fixed: 0 },
	recycled: 0,
};

function summary(overrides: Partial<SentinelVulnSummary> = {}): SentinelVulnSummary {
	return {
		id: "v1",
		label: "E2E-0001",
		number: 1,
		projectId: "p1",
		projectName: "靶场",
		sessionId: "s1",
		sessionName: "10.0.0.5 侦察",
		engineId: "e1",
		taskId: "t1",
		source: "工程任务「内网打点」",
		title: "未授权访问",
		severity: "high",
		cvss: 7.5,
		status: "confirmed",
		target: "10.0.0.5",
		description: "描述",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		severityMismatch: false,
		review: { state: "queued", at: 0, agentSeverity: "high", agentCvss: 7.5 },
		...overrides,
	};
}

const engines: SentinelEngine[] = [
	{
		id: "e1",
		architecture: "legacy",
		kind: "engagement",
		brief: null,
		goal: null,
		projectId: "p1",
		projectName: "靶场",
		name: "内网打点",
		status: "completed",
		pauseNote: null,
		targets: [],
		doctrines: [],
		presetIds: [],
		presetOptional: true,
		limits: { concurrency: 2, roundLimit: 10, tokenLimit: null, timeLimitMin: null, maxRetries: 1 },
		gateMode: "auto",
		capabilities: { droid: false, ios: false, credentials: false, localBoard: true, hives: false },
		createdAt: 0,
		startedAt: null,
		endedAt: null,
		schedule: null,
		report: null,
		reportVersions: [],
		objects: [],
		members: [],
		assignments: [],
		artifacts: [],
		reviews: [],
		postCount: 0,
		tasks: [
			{
				id: "t1",
				engineId: "e1",
				title: "Web 面侦察",
				objective: "找入口",
				target: "10.0.0.5",
				workspace: "/work/tasks/t1",
				status: "done",
				attempt: 1,
				criteria: [],
				roundLimit: 10,
				presetId: null,
				presetName: null,
				pendingContinue: null,
				sessionId: "s1",
				startedAt: null,
				endedAt: null,
				summary: null,
				error: null,
				usage: null,
				vulns: 1,
				autoResume: false,
			},
		],
	},
	{
		id: "e2",
		architecture: "swarm",
		kind: "engagement",
		brief: null,
		goal: null,
		projectId: "p2",
		projectName: "别的项目",
		name: "别的工程",
		status: "running",
		pauseNote: null,
		targets: [],
		doctrines: [],
		presetIds: [],
		presetOptional: true,
		limits: { concurrency: 2, roundLimit: 10, tokenLimit: null, timeLimitMin: null, maxRetries: 1 },
		gateMode: "auto",
		capabilities: { droid: false, ios: false, credentials: false, localBoard: true, hives: false },
		createdAt: 0,
		startedAt: null,
		endedAt: null,
		schedule: null,
		report: null,
		reportVersions: [],
		objects: [],
		members: [],
		assignments: [],
		artifacts: [],
		reviews: [],
		postCount: 0,
		tasks: [],
	},
];

const sessions: SessionInfoView[] = [
	{
		path: "/sessions/a.jsonl",
		id: "s1",
		cwd: "/work",
		name: "10.0.0.5 侦察",
		created: "2026-01-01T00:00:00.000Z",
		modified: "2026-01-01T00:00:00.000Z",
		messageCount: 3,
		firstMessage: "开始侦察",
	},
];

function renderPage(options: {
	filters?: SentinelVulnFilters;
	deletePending?: string[] | null;
	preview?: { count: number; evidence: number; notes: number } | null;
	deleteMode?: "recycle" | "purge";
	items?: SentinelVulnSummary[];
	stats?: SentinelVulnStats;
	/** How many findings match the filter in all; the two rows on the page by default. */
	total?: number;
	filterIds?: string[] | null;
	/** The retest conversation the console started, when there is one. */
	retest?: { sessionPath: string; count: number } | null;
} = {}): string {
	return renderToStaticMarkup(
		createElement(VulnPage, {
			items: options.items ?? [summary(), summary({ id: "v2", label: "E2E-0002", number: 2 })],
			stats: options.stats ?? stats,
			filters: options.filters ?? {},
			projectName: "靶场",
			projectId: "p1",
			engines,
			sessions,
			hasProject: true,
			deletePending: options.deletePending ?? null,
			deletePreview: options.preview ?? null,
			deleteMode: options.deleteMode ?? "recycle",
			page: 1,
			pageSize: 50,
			total: options.total ?? 2,
			filterIds: options.filterIds ?? null,
			onPageChange: () => {},
			onRequestFilterIds: () => {},
			onFiltersChange: () => {},
			onOpen: () => {},
			onOpenSession: () => {},
			onExport: () => {},
			onRetryReview: () => {},
			onReviewAllConfirmed: () => {},
			onRequestDelete: () => {},
			onConfirmDelete: () => {},
			onCancelDelete: () => {},
			onRestore: () => {},
			onRequestPurge: () => {},
			onRequestRetest: () => {},
			retest: options.retest ?? null,
			onOpenRetestSession: () => {},
			onDismissRetest: () => {},
		}),
	);
}

test("the page states the project, the totals and the severity breakdown", () => {
	const html = renderPage();
	expect(html).toContain("漏洞中枢");
	expect(html).toContain("靶场");
	expect(html).toContain("2 条");
	expect(html).toContain("已确认 2");
	// Severity counts are tags, status counts are one dim line.
	expect(html).toContain("高危 2");
	expect(html).toContain("误报 0");
});

test("the ledger shows the columns and the submitted content", () => {
	const html = renderPage();
	const header = html.match(/<thead\b[^>]*>([\s\S]*?)<\/thead>/)?.[1] ?? "";
	const titles = [...header.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/g)]
		.map((match) => match[1].replace(/<[^>]*>/g, "").trim())
		.filter(Boolean);
	expect(titles).toEqual(["编号", "标题", "目标", "关联资产", "等级", "状态", "来源", "提交时间", "操作"]);
	expect(html).toContain(">0001</span>");
	expect(html).toContain(">0002</span>");
	expect(html).not.toContain("E2E-0001");
	expect(html).not.toContain("E2E-0002");
	expect(html).toContain("未授权访问");
	expect(html).toContain("10.0.0.5");
	expect(html).toContain("工程任务「内网打点」");
	expect(html).toContain("7.5");
});

test("the source names a Swarm member, and still names the task of a record from before Swarm", () => {
	const html = renderPage({ items: [summary(), summary({ id: "v2", label: "E2E-0002", number: 2, source: "工程成员「@recon」" })] });
	expect(html).toContain("工程任务「内网打点」");
	expect(html).toContain("工程成员「@recon」");
});

test("the review chip distinguishes queued, failed, dubious and done", () => {
	const running = renderPage({ items: [summary({ review: { state: "running", at: 0 } })] });
	expect(running).toContain("评审中");
	const queued = renderPage({ items: [summary({ review: { state: "queued", at: 0 } })] });
	expect(queued).toContain("排队中");
	// A queued or failed review leaves the level as the agent's own guess.
	expect(queued).toContain("自评");

	const failed = renderPage({ items: [summary({ review: { state: "failed", at: 0, error: "超时" } })] });
	expect(failed).toContain("评审失败");

	const dubious = renderPage({
		items: [summary({ review: { state: "done", at: 0, verdict: "dubious", reason: "证据不足" } })],
	});
	expect(dubious).toContain("⚠存疑");

	const done = renderPage({
		items: [summary({ review: { state: "done", at: 0, verdict: "solid", reason: "可复现" } })],
	});
	expect(done).toContain("✓评");
	expect(done).not.toContain("自评");
});

test("the active filters are shown as removable chips, without opening the panel", () => {
	const html = renderPage({ filters: { engineId: "e1", severity: ["high", "critical"] } });
	expect(html).toContain("工程：内网打点");
	expect(html).toContain("等级：高危");
	expect(html).toContain("等级：严重");
	// The project-isolated page never offers another project's engines.
	expect(html).not.toContain("别的工程");
});

test("without a project the page says so instead of rendering an empty ledger", () => {
	const html = renderToStaticMarkup(
		createElement(VulnPage, {
			items: [],
			stats,
			filters: {},
			projectName: null,
			projectId: null,
			engines,
			sessions,
			hasProject: false,
			deletePending: null,
			deletePreview: null,
			deleteMode: "recycle",
			page: 1,
			pageSize: 50,
			total: 0,
			filterIds: null,
			onPageChange: () => {},
			onRequestFilterIds: () => {},
			onFiltersChange: () => {},
			onOpen: () => {},
			onOpenSession: () => {},
			onExport: () => {},
			onRetryReview: () => {},
			onReviewAllConfirmed: () => {},
			onRequestDelete: () => {},
			onConfirmDelete: () => {},
			onCancelDelete: () => {},
			onRestore: () => {},
			onRequestPurge: () => {},
			onRequestRetest: () => {},
			retest: null,
			onOpenRetestSession: () => {},
			onDismissRetest: () => {},
		}),
	);
	expect(html).toContain("尚未选择项目");
	expect(html).not.toContain("E2E-0001");
});

test("the ledger is one page of a longer list: it says how many match and which pages there are", () => {
	// The server pages the list: what it sends is the page, and the count of matches is not the page size.
	const html = renderPage({ total: 61 });
	expect(html).toContain("共 61 条");
	const pages = [...html.matchAll(/class="ant-pagination-item ant-pagination-item-(\d+)/g)].map((match) => match[1]);
	expect(pages).toEqual(["1", "2"]);
});

test("the delete confirmation says what goes with the records, and which way they go", () => {
	const counts = { pending: ["v1", "v2"], preview: { count: 2, evidence: 3, notes: 4 } };
	// Deleting moves the records to the recycle bin; nothing is lost.
	const recycle = renderToStaticMarkup(createElement(VulnDeleteBody, counts));
	expect(recycle).toContain("将把 2 条漏洞记录移入回收站。");
	expect(recycle).toContain("可以恢复");
	expect(recycle).toContain("3 条证据");
	expect(recycle).toContain("4 条复核备注");
	// Erasing them from the recycle bin is for good.
	const purge = renderToStaticMarkup(createElement(VulnDeleteBody, { ...counts, mode: "purge" }));
	expect(purge).toContain("将彻底删除 2 条漏洞记录，删除后无法恢复。");
	expect(purge).not.toContain("移入回收站");
});

test("the recycle bin lists deleted records with who deleted them and why, and offers restore in place of review", () => {
	const html = renderPage({
		filters: { deleted: true },
		stats: { ...stats, total: 1, recycled: 1 },
		total: 1,
		items: [
			summary({
				deletedAt: "2026-01-03T00:00:00.000Z",
				deletedBy: "主代理",
				deleteReason: "重复提交",
			}),
		],
	});
	expect(html).toContain("回收站 · 1 条");
	const header = html.match(/<thead\b[^>]*>([\s\S]*?)<\/thead>/)?.[1] ?? "";
	expect(header).toContain("删除信息");
	// Rendered in the browser's time zone, so only the order of the three parts is pinned.
	expect(html).toMatch(/主代理 · [^<]+ · 重复提交/);
	// Restoring is offered on every row; reviewing the live findings is not this page's business.
	expect(html).toContain("还原");
	expect(html).toContain("返回漏洞列表");
	expect(html).not.toContain("重新评审已确认");
	expect(html).not.toContain("高危 2");
	// Without the filter the same counts name the bin on the button that opens it.
	expect(renderPage({ stats: { ...stats, recycled: 3 } })).toContain("回收站 (3)");
});

test("each row offers a jump to its reporting session, disabled when the session is gone", () => {
	const html = renderPage();
	expect(html).toContain('aria-label="打开对应对话"');

	const gone = renderPage({ items: [summary({ sessionId: "deleted", sessionName: "旧会话" })] });
	expect(gone).toContain('aria-label="对应会话已删除"');

	const legacy = renderPage({ items: [summary({ sessionId: undefined, sessionName: undefined })] });
	expect(legacy).toContain("该漏洞没有关联会话");
});

test("the detail pane shows provenance, review opinion and the timeline", () => {
	const vuln: SentinelVulnerability = {
		...summary(),
		packet: "GET / HTTP/1.1",
		poc: fixturePoc,
		evidence: [],
		notes: [{ at: "2026-01-02T00:00:00.000Z", author: "operator", text: "已确认可复现" }],
		review: { state: "done", at: 0, verdict: "dubious", reason: "证据不足以支撑结论" },
	};
	const html = renderToStaticMarkup(
		createElement(VulnDetailBody, {
			vuln,
			preview: null,
			provenance: { engine: "内网打点", task: "Web 面侦察", session: "10.0.0.5 侦察" },
			onClose: () => {},
			onUpdate: () => {},
			onPreview: () => {},
			onRetryReview: () => {},
			onOpenAsset: () => {},
			onRestore: () => {},
			onRequestPurge: () => {},
			onRequestRetest: () => {},
		}),
	);
	expect(html).toContain("内网打点 / Web 面侦察");
	expect(html).toContain("<code>0001</code>");
	expect(html).not.toContain("E2E-0001");
	expect(html).toContain("10.0.0.5 侦察");
	expect(html).toContain("评审意见");
	expect(html).toContain("证据不足以支撑结论");
	expect(html).toContain("已确认可复现");
	expect(html).toContain("漏洞详情");
	expect(html).toContain("原始数据包");
	expect(html).toContain("一键复现 POC");
	expect(html).toContain("下载 POC");
	expect(html).toContain("sh poc.sh");
	expect(html).toContain("fixture proof");
	expect(html).not.toContain("退回待确认");
	// A live record can be retested from its detail as well.
	expect(html).toContain("复测");
});

/** A finding that carries every part a submission can hold. */
function fullVuln(): SentinelVulnerability {
	return {
		...summary(),
		packet: "GET /admin HTTP/1.1",
		poc: fixturePoc,
		repro: "1. 不带 Cookie 请求 /admin",
		remediation: "给 /admin 加上登录校验",
		references: ["https://example.com/CVE-1"],
		evidence: [{ kind: "command", command: "curl -s https://shop.example.com/admin", output: "admin panel" }],
		notes: [{ at: "2026-01-02T00:00:00.000Z", author: "operator", text: "已确认可复现" }],
		review: { state: "done", at: 0, verdict: "solid" },
	};
}

function renderDetail(vuln: SentinelVulnerability, extra: { focusPoc?: boolean } = {}): string {
	const noop = (): void => {};
	return renderToStaticMarkup(
		createElement(VulnDetailBody, {
			vuln,
			preview: null,
			provenance: {},
			onClose: noop,
			onUpdate: noop,
			onPreview: noop,
			onRetryReview: noop,
			onOpenAsset: noop,
			onRestore: noop,
			onRequestPurge: noop,
			onRequestRetest: noop,
			...(extra.focusPoc ? { focusPoc: true } : {}),
		}),
	);
}

/** The detail's tabs, in the order the tab bar lists them; the panes come in the same order. */
const TABS = ["info", "repro", "other"];

/** What one tab's pane holds: its opening tag and everything in it, up to the next pane's. */
function pane(html: string, tab: string): string {
	const starts: number[] = [];
	for (let at = html.indexOf('<div role="tabpanel"'); at >= 0; at = html.indexOf('<div role="tabpanel"', at + 1)) {
		starts.push(at);
	}
	const index = TABS.indexOf(tab);
	const start = index < 0 ? undefined : starts[index];
	if (start === undefined) throw new Error(`no pane for the ${tab} tab`);
	return html.slice(start, starts[index + 1] ?? html.length);
}

/** The pane's opening tag, which says whether its tab is the one on screen. */
function paneTag(html: string, tab: string): string {
	const content = pane(html, tab);
	return content.slice(0, content.indexOf(">") + 1);
}

test("the detail's content sits under three tabs, and the first is on screen when the detail opens", () => {
	const html = renderDetail(fullVuln());
	// The tab bar names the three, in the order they are read, and there is a pane for each.
	const labels = [...html.matchAll(/class="ant-tabs-tab-btn"[^>]*>([^<]*)<\/div>/g)].map((match) => match[1]);
	expect(labels).toEqual(["漏洞信息", "漏洞复现", "其他"]);
	expect(html.match(/<div role="tabpanel"/g)).toHaveLength(3);
	expect(paneTag(html, "info")).toContain('aria-hidden="false"');
	expect(paneTag(html, "repro")).toContain('aria-hidden="true"');
	expect(paneTag(html, "other")).toContain('aria-hidden="true"');
	// A `//` comment between JSX elements is text, not a comment: none of the code may show on screen.
	expect(html).not.toContain("// ");

	// What the finding is.
	const info = pane(html, "info");
	expect(info).toContain("漏洞详情");
	expect(info).toContain("描述");
	expect(info).toContain("复现步骤");
	expect(info).toContain("1. 不带 Cookie 请求 /admin");
	expect(info).toContain("修复建议");
	expect(info).toContain("给 /admin 加上登录校验");
	expect(info).not.toContain("原始数据包");
	expect(info).not.toContain("处理时间线");

	// How it is reproduced.
	const repro = pane(html, "repro");
	expect(repro).toContain("原始数据包");
	expect(repro).toContain("GET /admin HTTP/1.1");
	expect(repro).toContain("一键复现 POC");
	expect(repro).toContain("sh poc.sh");
	expect(repro).not.toContain("复现步骤");

	// What else came with it.
	const other = pane(html, "other");
	expect(other).toContain("证据");
	expect(other).toContain("curl -s https://shop.example.com/admin");
	expect(other).toContain("参考");
	expect(other).toContain("https://example.com/CVE-1");
	expect(other).toContain("处理时间线");
	expect(other).toContain("已确认可复现");
	expect(other).not.toContain("一键复现 POC");
});

test("a part the submission left empty keeps its heading and says so, so each tab lists the same things", () => {
	const html = renderDetail({
		...summary(),
		packet: "",
		evidence: [],
		notes: [],
		review: { state: "queued", at: 0 },
	});
	// No steps and no remediation: both headings are there, each over a line that says so.
	const info = pane(html, "info");
	expect(info).toContain("复现步骤");
	expect(info).toContain("修复建议");
	expect(info.match(/未提供/g)).toHaveLength(2);
	// No packet, and no POC: the packet's card says so, and the POC is announced as missing.
	const repro = pane(html, "repro");
	expect(repro).toContain("原始数据包");
	expect(repro).toContain("历史记录未提供一键复现 POC");
	expect(repro.match(/未提供/g)).toHaveLength(2);
	expect(repro).not.toContain("下载 POC");
	// No evidence and no references; the timeline is still the record's own.
	const other = pane(html, "other");
	expect(other).toContain("证据");
	expect(other).toContain("参考");
	expect(other).toContain("处理时间线");
	expect(other.match(/未提供/g)).toHaveLength(2);
});

test("back from the terminal, where its POC ran, the detail opens on the reproduction tab", () => {
	const html = renderDetail(fullVuln(), { focusPoc: true });
	expect(paneTag(html, "repro")).toContain('aria-hidden="false"');
	expect(paneTag(html, "info")).toContain('aria-hidden="true"');
});

test("a recycled record opens read-only: it says who deleted it, and offers restore or erase instead of a review", () => {
	const render = (vuln: SentinelVulnerability) =>
		renderToStaticMarkup(
			createElement(VulnDetailBody, {
				vuln,
				preview: null,
				provenance: {},
				onClose: () => {},
				onUpdate: () => {},
				onPreview: () => {},
				onRetryReview: () => {},
				onOpenAsset: () => {},
				onRestore: () => {},
				onRequestPurge: () => {},
				onRequestRetest: () => {},
			}),
		);
	const base: SentinelVulnerability = {
		...summary({ status: "confirmed", deletedAt: "2026-01-03T00:00:00.000Z", deletedBy: "操作员", deleteReason: "靶点已下线" }),
		packet: "GET / HTTP/1.1",
		evidence: [],
		notes: [
			{ at: "2026-01-01T00:00:00.000Z", author: "agent", text: "由 主代理 提交" },
			{ at: "2026-01-03T00:00:00.000Z", author: "operator", text: "移入回收站：靶点已下线" },
		],
		review: { state: "failed", at: 0, error: "超时" },
	};
	const html = render(base);
	expect(html).toMatch(/操作员 于 [^<]+ 把这条记录移入回收站。靶点已下线/);
	expect(html).toContain("还原");
	expect(html).toContain("彻底删除");
	// No status transition, no rating, no note, no re-review: the record goes back first.
	expect(html).not.toContain("✓ 确认");
	expect(html).not.toContain("标记误报");
	expect(html).not.toContain("标记已修复");
	expect(html).not.toContain("重试评审");
	expect(html).not.toContain("复核备注（回车提交，追加到时间线）…");
	expect(html).not.toContain("复测");
	// The timeline it carries is still there to read.
	expect(html).toContain("移入回收站：靶点已下线");
	// A live record keeps its review controls.
	const { deletedAt: _at, deletedBy: _by, deleteReason: _reason, ...live } = base;
	expect(render(live)).toContain("标记误报");
	expect(render(live)).toContain("重试评审");
});

test("every live row offers a retest, and the recycle bin offers none", () => {
	expect(renderPage()).toContain("复测");
	const bin = renderPage({
		filters: { deleted: true },
		stats: { ...stats, total: 1, recycled: 1 },
		total: 1,
		items: [summary({ deletedAt: "2026-01-03T00:00:00.000Z", deletedBy: "操作员", deleteReason: "重复提交" })],
	});
	expect(bin).not.toContain("复测");
});

test("the retest confirmation says a new conversation runs it and the status stays the operator's", () => {
	const html = renderToStaticMarkup(createElement(VulnRetestBody, { pending: ["v1", "v2"] }));
	expect(html).toContain("将开启一个新对话，自动复测 2 条漏洞。");
	expect(html).toContain("复测结论会写入每条漏洞的时间线");
	expect(html).toContain("手动更改");
});

test("a started retest stays on the hub and offers the conversation that is running it", () => {
	const html = renderPage({ retest: { sessionPath: "/sessions/retest.jsonl", count: 2 } });
	expect(html).toContain("复测已启动：2 条漏洞正在新对话里自动复测。");
	expect(html).toContain("打开复测对话");
	// Without one there is nothing to open.
	expect(renderPage()).not.toContain("打开复测对话");
});

/** The POC section with and without the console's run controls. */
function renderPocSection(
	options: { pocRun?: Parameters<typeof VulnDetailBody>[0]["pocRun"]; record?: Partial<SentinelVulnerability> } = {},
): string {
	const noop = (): void => {};
	return renderToStaticMarkup(
		createElement(VulnDetailBody, {
			vuln: {
				...summary(),
				packet: "GET / HTTP/1.1",
				poc: { ...fixturePoc, command: "python3 poc.py https://shop.example.com" },
				evidence: [],
				notes: [],
				review: { state: "done", at: 0, verdict: "solid" },
				...options.record,
			},
			preview: null,
			provenance: {},
			onClose: noop,
			onUpdate: noop,
			onPreview: noop,
			onRetryReview: noop,
			onOpenAsset: noop,
			onRestore: noop,
			onRequestPurge: noop,
			onRequestRetest: noop,
			...(options.pocRun ? { pocRun: options.pocRun } : {}),
		}),
	);
}

const runInfo = { runId: "r1", vulnId: "v1", command: "python3 /work/.sentinel/poc/E2E-0001/poc.py", cwd: "/work", startedAt: 0 };
const runControls = { onRun: () => {}, onViewOutput: () => {} };

test("the POC section offers to run it in the terminal, and names the agent's output for when it was taken", () => {
	// Where the console passes no run controls, the section is what it was.
	const plain = renderPocSection();
	expect(plain).toContain("一键复现 POC");
	expect(plain).toContain("下载 POC");
	expect(plain).toContain("复制脚本");
	expect(plain).not.toContain("在终端中运行");
	expect(plain).not.toContain("上次运行");

	const offered = renderPocSection({ pocRun: { last: null, ...runControls } });
	expect(offered).toContain("在终端中运行");
	// Nothing has run yet: no line about a last run.
	expect(offered).not.toContain("上次运行");
	// The stored command is shown as it was stored; the record's script and output stay readable.
	expect(offered).toContain("python3 poc.py https://shop.example.com");
	expect(offered).toContain("fixture proof");
	// It is the agent's output, from when it was submitted — not what a run prints now.
	expect(offered).toContain("提交时输出");
	expect(offered).not.toContain("实际执行输出");
});

test("the last run is one line in the section: its outcome, the way back to its output, and a re-run once it is over", () => {
	const running = renderPocSection({ pocRun: { last: { info: runInfo, exit: null }, ...runControls } });
	expect(running).toContain("上次运行");
	expect(running).toMatch(/运行中 · \d+:\d\d/);
	expect(running).toContain("查看输出");
	// One run of a record at a time: a second start is not offered while this one goes.
	expect(running).not.toContain("重新运行");

	const done = (exit: { code: number | null; durationMs: number; stopped: boolean }) =>
		renderPocSection({ pocRun: { last: { info: runInfo, exit }, ...runControls } });
	// The exit code is stated as it was; whether it means the flaw reproduced is not said.
	expect(done({ code: 0, durationMs: 3200, stopped: false })).toContain("已结束 · 退出码 0 · 3.2 s");
	expect(done({ code: 1, durationMs: 400, stopped: false })).toContain("已结束 · 退出码 1 · 0.4 s");
	expect(done({ code: null, durationMs: 1500, stopped: false })).toContain("已结束 · 没有退出码 · 1.5 s");
	expect(done({ code: null, durationMs: 75_400, stopped: true })).toContain("已停止 · 运行了 1 m 15 s");
	expect(done({ code: 0, durationMs: 3200, stopped: false })).toContain("重新运行");
});

test("a record in the recycle bin, or one without a POC, has nothing to run", () => {
	const recycled = renderPocSection({
		pocRun: { last: { info: runInfo, exit: { code: 0, durationMs: 1, stopped: false } }, ...runControls },
		record: { deletedAt: "2026-01-03T00:00:00.000Z", deletedBy: "操作员", deleteReason: "靶点已下线" },
	});
	// It is read-only until it is put back.
	expect(recycled).not.toContain("在终端中运行");
	expect(recycled).not.toContain("重新运行");
	expect(recycled).not.toContain("查看输出");

	const legacy = renderPocSection({ record: { poc: undefined } });
	expect(legacy).toContain("历史记录未提供一键复现 POC");
	expect(legacy).not.toContain("在终端中运行");
});
