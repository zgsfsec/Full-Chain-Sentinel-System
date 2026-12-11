/**
 * Render smoke test for a finding's POC in the terminal overlay, and for the
 * confirmation before it runs.
 *
 * The xterm instance is created in an effect (a real DOM is required), so what is
 * pinned here is everything around it: that the confirmation shows the command
 * that will really run and where, that the overlay says which record it is about
 * and what its run came to, that it offers a stop only while the script runs and
 * a copy and a re-run only once it ended, and that a failure with a known fix
 * says what the fix is.
 */

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { fixturePoc } from "../../../test/vuln-poc-fixture.ts";
import type { SentinelVulnerability } from "../types.ts";
import { VulnPocRuns } from "../vuln-poc-runs.ts";
import { VulnPocRunConfirm, VulnPocRunConfirmBody, VulnPocRunPanel } from "./VulnPocRunPanel.tsx";

const noop = (): void => {};

const record: SentinelVulnerability = {
	id: "v1",
	label: "E2E-0001",
	number: 1,
	projectId: "p1",
	projectName: "靶场",
	source: "主代理",
	title: "未授权访问",
	severity: "high",
	cvss: 7.5,
	status: "confirmed",
	target: "10.0.0.5",
	description: "描述",
	packet: "GET /",
	poc: fixturePoc,
	evidence: [],
	notes: [],
	review: { state: "done", at: 0, verdict: "solid" },
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
	severityMismatch: false,
};

test("the confirmation shows the command that will run, where, and what it will hit", () => {
	// The dialog itself is a portal of motion, like the hub's other dialogs; what it says is a body of its own.
	const html = renderToStaticMarkup(
		createElement(VulnPocRunConfirmBody, { record, projectName: "靶场", container: "sentinel-3f2b8c14-9d5e" }),
	);
	// The record, so that the wrong one is noticed before anything starts.
	expect(html).toContain("E2E-0001");
	expect(html).toContain("未授权访问");
	expect(html).toContain("高危");
	// Not the stored command: the one that runs, pointing at the record's own copy of the script.
	expect(html).toContain("sh /work/.sentinel/poc/E2E-0001/poc.sh");
	expect(html).not.toContain(">sh poc.sh<");
	expect(html).toContain("实际执行的命令");
	expect(html).toContain("运行位置");
	expect(html).toContain("靶场 · sentinel-3f2b8c14-9d5e · /work");
	expect(html).toContain("脚本来源");
	expect(html).toContain("/work/.sentinel/poc/E2E-0001");
	// A POC attacks a real target: the target is on the page, and so is the warning.
	expect(html).toContain("10.0.0.5");
	expect(html).toContain("请确认目标在授权范围内");
	// It says where the detail goes.
	expect(html).toContain("详情会先收起");
});

test("with no record there is no dialog", () => {
	const html = renderToStaticMarkup(
		createElement(VulnPocRunConfirm, { vuln: null, projectName: "靶场", container: "c1", onRun: noop, onCancel: noop }),
	);
	expect(html).not.toContain("运行复现 POC");
});

function render(
	options: { starts?: number; failure?: string | null; feed?: (runs: VulnPocRuns) => void; target?: string; traffic?: boolean } = {},
): string {
	const runs = new VulnPocRuns();
	options.feed?.(runs);
	return renderToStaticMarkup(
		createElement(VulnPocRunPanel, {
			vuln: options.target ? { ...record, target: options.target } : record,
			projectName: "靶场",
			container: "sentinel-3f2b8c14-9d5e",
			runs,
			startToken: options.starts ?? 0,
			failure: options.failure ?? null,
			onStart: noop,
			onInput: noop,
			onStop: noop,
			onRequestRun: noop,
			onClose: noop,
			...(options.traffic ? { onShowTraffic: noop } : {}),
		}),
	);
}

const started = {
	type: "vuln_poc_started" as const,
	runId: "r1",
	vulnId: "v1",
	command: "sh /work/.sentinel/poc/E2E-0001/poc.sh",
	cwd: "/work",
	startedAt: 0,
};

test("the overlay names the record, its project and its command, and the way back to the detail", () => {
	const html = render({ feed: (runs) => runs.started(started) });
	expect(html).toContain("终端");
	expect(html).toContain("靶场 · sentinel-3f2b8c14-9d5e");
	expect(html).toContain("E2E-0001");
	expect(html).toContain("未授权访问");
	expect(html).toContain("高危");
	expect(html).toContain("sh /work/.sentinel/poc/E2E-0001/poc.sh");
	expect(html).toContain("回到漏洞详情");
	// The output is read against the record's criteria, which stay next to it.
	expect(html).toContain("成功判定");
	expect(html).toContain("prints fixture proof");
	// The agent's output is one click away, not on the page by default.
	expect(html).toContain("提交时输出");
	expect(html).not.toContain("poc-run-criteria__recorded");
});

/** The stop button, and only it: the note under the terminal also says that closing the overlay stops nothing. */
const STOP = /停 ?止<\/span>/;

test("while the script runs there is a stop; copy and re-run come once it is over", () => {
	const running = render({ feed: (runs) => runs.started(started) });
	expect(running).toMatch(/运行中 · \d+:\d\d/);
	expect(running).toMatch(STOP);
	expect(running).not.toContain("重新运行");
	expect(running).not.toContain("复制输出");

	const over = (exit: { code: number | null; durationMs: number; stopped: boolean }) =>
		render({
			feed: (runs) => {
				runs.started(started);
				runs.exited("r1", exit);
			},
		});
	const done = over({ code: 0, durationMs: 3200, stopped: false });
	expect(done).toContain("已结束 · 退出码 0 · 3.2 s");
	expect(done).not.toMatch(STOP);
	expect(done).toContain("重新运行");
	// The output is copied without the terminal's colour codes, and the button says what it does.
	expect(done).toContain("复制输出");
	expect(over({ code: 1, durationMs: 400, stopped: false })).toContain("已结束 · 退出码 1 · 0.4 s");
	const stopped = over({ code: null, durationMs: 1500, stopped: true });
	expect(stopped).toContain("已停止 · 运行了 1.5 s");
	// A run the operator stopped is not a failure to explain.
	expect(stopped).not.toContain("脚本依赖");
});

test("a start that was asked for and not answered says so", () => {
	const html = render({ starts: 1 });
	expect(html).toContain("正在启动");
	expect(html).not.toMatch(STOP);
	expect(html).not.toContain("重新运行");
	// The command it is starting is already on the page.
	expect(html).toContain("sh /work/.sentinel/poc/E2E-0001/poc.sh");
});

test("a start that failed says why, where to fix it, and offers a retry", () => {
	const html = render({ starts: 1, failure: "项目容器未运行：sentinel-3f2b8c14-9d5e" });
	expect(html).toContain("没有启动");
	expect(html).toContain("项目容器未运行：sentinel-3f2b8c14-9d5e");
	expect(html).toContain("启动或重建工作容器");
	expect(html).toContain("重试");
	expect(html).not.toContain("正在启动");
	// A failure with a fix to offer is the other kind of hint.
	expect(html).not.toContain("装好依赖后重新运行");
});

test("a re-run that began nothing says so over the last result, which stays to be copied or run again", () => {
	const html = render({
		starts: 2,
		failure: "项目容器未运行：sentinel-3f2b8c14-9d5e",
		feed: (runs) => {
			runs.started(started);
			runs.exited("r1", { code: 0, durationMs: 3200, stopped: false });
		},
	});
	expect(html).toContain("没有启动");
	// What is on the screen is still the last run's; it is not called the state of things now.
	expect(html).toContain("复制输出");
	expect(html).toContain("重新运行");
	expect(html).not.toContain("已结束 · 退出码 0");
	expect(html).not.toContain("正在启动");
});

test("the way to the traffic audit is there when the console has one, and says what it will search for", () => {
	// Nothing to open it on: no button to press.
	expect(render()).not.toContain("流量审计");
	// The record's target is a URL with a port and a path: the search is for its host.
	const url = render({ traffic: true, target: "https://shop.example.com:8443/api" });
	expect(url).toContain("流量审计");
	expect(url).toContain("按 shop.example.com 筛选请求");
	// A target that is not a host searches for nothing, and says so.
	expect(render({ traffic: true, target: "Apache Log4j 2.14" })).toContain("看这个项目的请求");
});

test("a failed run whose fix is known says what it is, with the command to copy", () => {
	const html = render({
		feed: (runs) => {
			runs.started(started);
			runs.output("r1", "Traceback:\r\n\x1b[31mModuleNotFoundError: No module named 'requests'\x1b[0m\r\n");
			runs.exited("r1", { code: 1, durationMs: 900, stopped: false });
		},
	});
	expect(html).toContain("已结束 · 退出码 1 · 0.9 s");
	expect(html).toContain("脚本依赖 requests，项目容器里没有安装");
	expect(html).toContain("复制 pip install requests");
});
