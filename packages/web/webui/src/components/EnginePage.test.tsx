/**
 * The task board of one engineering run.
 *
 * The board is where the operator sees what a pause left behind, and 中止 is
 * the one thing they can do to a task from there. What is pinned: it is offered
 * for a running, a queued, and a paused task, and for no other. A paused task is
 * one a pause interrupted, and a run cannot be closed while one is left, so
 * without the button the operator would have no way to drop it.
 */

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { SentinelEngine, SentinelEngineTask, SentinelEngineTaskStatus } from "../types.ts";
import { EngineReportTemplate, EngineReportTemplateBody, TaskBoard } from "./EnginePage.tsx";

const TEMPLATE = { id: "builtin-pentest", name: "渗透测试报告", revision: "r1", markdown: "# 渗透测试报告" };

function task(id: string, status: SentinelEngineTaskStatus): SentinelEngineTask {
	return {
		id,
		engineId: "e1",
		title: `任务 ${id}`,
		objective: "找入口",
		target: "10.0.0.5",
		workspace: `/work/tasks/${id}`,
		status,
		attempt: 1,
		criteria: [],
		roundLimit: 10,
		presetId: null,
		presetName: null,
		pendingContinue: null,
		sessionId: null,
		startedAt: null,
		endedAt: null,
		summary: null,
		error: null,
		usage: null,
		vulns: 0,
		autoResume: false,
	};
}

function fixtureEngine(statuses: SentinelEngineTaskStatus[], status: SentinelEngine["status"] = "running"): SentinelEngine {
	return {
		id: "e1",
		projectId: "p1",
		projectName: "靶场",
		name: "内网打点",
		status,
		pauseNote: null,
		targets: [],
		doctrines: [],
		presetIds: [],
		presetOptional: true,
		limits: { concurrency: 2, roundLimit: 10, tokenLimit: null, timeLimitMin: null, maxRetries: 1 },
		gateMode: "auto",
		capabilities: { droid: false, ios: false, credentials: false },
		supervision: null, syncWorkLinks: false,
		createdAt: 0,
		startedAt: 0,
		endedAt: null,
		schedule: null,
		report: null,
		reportVersions: [],
		reportTemplate: TEMPLATE,
		tasks: statuses.map((taskStatus, index) => task(`${index + 1}`, taskStatus)),
	};
}

function board(statuses: SentinelEngineTaskStatus[]): string {
	return renderToStaticMarkup(
		createElement(TaskBoard, { engine: fixtureEngine(statuses), onOpenTask: () => {}, onAbortTask: () => {} }),
	);
}

test("中止 is offered for a running, a queued, and a paused task, and for no ended one", () => {
	const html = board(["running", "queued", "paused", "done", "failed", "blocked", "aborted"]);
	// One line per row: the status it shows, and whether it carries the button.
	const rows = html.split('<div class="engine-workspace-task">').slice(1);
	expect(
		rows.map((row) => [row.match(/ant-badge-status-text">([^<]+)</)?.[1], row.includes("engine-workspace-task__abort")]),
	).toEqual([
		["运行中", true],
		["排队中", true],
		["已暂停", true],
		["已完成", false],
		["失败", false],
		["已阻塞", false],
		["已中止", false],
	]);
});

test("a board without tasks says where the tasks will come from", () => {
	const html = board([]);
	expect(html).toContain("还没有任务。指挥官启动后会在这里派发。");
	expect(html).not.toContain("engine-workspace-task__abort");
});

test("the board names the template the final report follows, and the kind of report it makes", () => {
	const html = renderToStaticMarkup(
		createElement(EngineReportTemplate, { engine: fixtureEngine([], "running"), onSend: () => {} }),
	);
	expect(html).toContain("报告模板");
	expect(html).toContain("Markdown 报告 · 渗透测试报告");
	// The kind is the template's: an HTML one makes the run's report a web page.
	const htmlTemplate = {
		id: "builtin-html-doc", name: "简洁文档", revision: "r1", html: "<main>{{body}}</main>", sections: [], fields: [],
	};
	const page = renderToStaticMarkup(
		createElement(EngineReportTemplate, { engine: { ...fixtureEngine([], "running"), reportTemplate: htmlTemplate }, onSend: () => {} }),
	);
	expect(page).toContain("HTML 报告 · 简洁文档");
	// A run from before templates were required has none, and says so rather than naming a default.
	const legacy = renderToStaticMarkup(
		createElement(EngineReportTemplate, { engine: { ...fixtureEngine([], "paused"), reportTemplate: null }, onSend: () => {} }),
	);
	expect(legacy).toContain("未选择模板");
	expect(legacy).not.toContain("默认");
});

test("only a scheduled or a paused engine offers another template", () => {
	const body = (status: SentinelEngine["status"], template: SentinelEngine["reportTemplate"] = TEMPLATE) =>
		renderToStaticMarkup(createElement(EngineReportTemplateBody, { engine: { ...fixtureEngine([], status), reportTemplate: template }, onPick: () => {} }));
	// The select is what offers another template, under the type it is chosen by.
	expect(body("scheduled")).toContain("combobox");
	expect(body("scheduled")).toContain("尚未启动");
	expect(body("scheduled")).toContain("Markdown 报告");
	expect(body("scheduled")).toContain("HTML 报告");
	expect(body("paused")).toContain("combobox");
	expect(body("paused")).toContain("继续工程时");
	for (const status of ["running", "completed", "stopped"] as const) expect(body(status)).not.toContain("combobox");
	expect(body("running")).toContain("暂停后可更换");
	expect(body("completed")).toContain("已结束");
	// One that can still start is told to choose before it does; a finished one records that it had none.
	expect(body("scheduled", null)).toContain("还没有选择报告类型和模板");
	expect(body("scheduled", null)).toContain("ant-segmented");
	expect(body("completed", null)).toContain("没有使用模板");
});
