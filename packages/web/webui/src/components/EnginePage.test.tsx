/**
 * The task board of one legacy run.
 *
 * Legacy runs are read-only history: the board renders what a past run left
 * behind, with nothing to operate. What is pinned: an empty board says the
 * history left no task record, whatever the run's status was.
 */

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { SentinelEngine, SentinelEngineTask, SentinelEngineTaskStatus } from "../types.ts";
import {
	capabilitiesForCreate,
	composeTeamBrief,
	CreateEngineForm,
	defaultVerifiersEnabled,
	DoctrineManager,
	EnginePage,
	EngineReportTemplate,
	EngineReportTemplateBody,
	engineElapsedMs,
	enginePendingStart,
	engineStatusLabel,
	TaskBoard,
} from "./EnginePage.tsx";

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

function fixtureEngine(
	statuses: SentinelEngineTaskStatus[],
	status: SentinelEngine["status"] = "running",
): SentinelEngine {
	return {
		id: "e1",
		architecture: "legacy",
		kind: "engagement",
		brief: null,
		goal: null,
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
		capabilities: { droid: false, ios: false, credentials: false, localBoard: true, hives: false },
		createdAt: 0,
		startedAt: 0,
		endedAt: null,
		schedule: null,
		report: null,
		reportVersions: [],
		reportTemplate: TEMPLATE,
		objects: [],
		members: [],
		assignments: [],
		artifacts: [],
		reviews: [],
		postCount: 0,
		tasks: statuses.map((taskStatus, index) => task(`${index + 1}`, taskStatus)),
	};
}

function board(statuses: SentinelEngineTaskStatus[], status: SentinelEngine["status"] = "running"): string {
	return renderToStaticMarkup(
		createElement(TaskBoard, { engine: fixtureEngine(statuses, status), onOpenTask: () => {} }),
	);
}

test("an empty board says the history left no task record, whatever the run's status", () => {
	for (const status of ["scheduled", "running", "completed", "stopped"] as const) {
		const html = board([], status);
		expect(html).toContain("这份历史没有留下任务记录。");
		expect(html).not.toContain("engine-workspace-task__abort");
	}
});

test("engine_create payload omits localBoard so the server env default applies", () => {
	const payload = capabilitiesForCreate({
		droid: true,
		ios: false,
		credentials: true,
		localBoard: true,
		hives: true,
	});
	expect(payload).toEqual({ droid: true, ios: false, credentials: true, hives: true });
	expect("localBoard" in payload).toBe(false);
});

test("the new engagement wizard offers the multi-hive partition switch", () => {
	const html = renderToStaticMarkup(
		createElement(CreateEngineForm, {
			securityCheck: false,
			doctrines: [],
			presets: [],
			hasProject: true,
			project: null,
			judgeAvailable: false,
			onCancel: () => {},
			onSubmit: () => {},
			onSecurityCreated: () => {},
		}),
	);
	expect(html).toContain("工具能力");
	expect(html).toContain("多蜂巢分区");
});

test("the board names the template the final report follows, and the kind of report it makes", () => {
	const html = renderToStaticMarkup(
		createElement(EngineReportTemplate, { engine: fixtureEngine([], "running"), onSend: () => {} }),
	);
	expect(html).toContain("报告模板");
	expect(html).toContain("Markdown 报告 · 渗透测试报告");
	// The kind is the template's: an HTML one makes the run's report a web page.
	const htmlTemplate = {
		id: "builtin-html-doc",
		name: "简洁文档",
		revision: "r1",
		html: "<main>{{body}}</main>",
		sections: [],
		fields: [],
	};
	const page = renderToStaticMarkup(
		createElement(EngineReportTemplate, {
			engine: { ...fixtureEngine([], "running"), reportTemplate: htmlTemplate },
			onSend: () => {},
		}),
	);
	expect(page).toContain("HTML 报告 · 简洁文档");
	// A run from before templates were required has none, and says so rather than naming a default.
	const legacy = renderToStaticMarkup(
		createElement(EngineReportTemplate, {
			engine: { ...fixtureEngine([], "paused"), reportTemplate: null },
			onSend: () => {},
		}),
	);
	expect(legacy).toContain("未选择模板");
	expect(legacy).not.toContain("默认");
});

test("only a scheduled or a paused engine offers another template", () => {
	const body = (status: SentinelEngine["status"], template: SentinelEngine["reportTemplate"] = TEMPLATE) =>
		renderToStaticMarkup(
			createElement(EngineReportTemplateBody, {
				engine: { ...fixtureEngine([], status), reportTemplate: template },
				onPick: () => {},
			}),
		);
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

test("a team without a template is told its final conclusion is kept, not a template report", () => {
	const teamBody = (status: SentinelEngine["status"]) =>
		renderToStaticMarkup(
			createElement(EngineReportTemplateBody, {
				engine: {
					...fixtureEngine([], status),
					architecture: "swarm",
					kind: "team",
					brief: "整理接口文档",
					reportTemplate: null,
				},
				onPick: () => {},
			}),
		);
	expect(teamBody("paused")).toContain("未选择报告模板：蜂群结束时只保存最终结论");
	expect(teamBody("paused")).toContain("ant-segmented");
	expect(teamBody("completed")).toContain("这个蜂群没有选报告模板，结束时只保存了最终结论。");
	expect(teamBody("completed")).not.toContain("没有使用模板");
});

test("the list has a kind column and offers new swarm beside new engagement", () => {
	const base = { ...fixtureEngine([], "running"), architecture: "swarm" as const };
	const html = renderToStaticMarkup(
		createElement(EnginePage, {
			engines: [
				{ ...base, id: "e1", name: "渗透工程", kind: "engagement" },
				{ ...base, id: "e2", name: "资料蜂群", kind: "team", brief: "整理接口文档" },
			],
			doctrines: [],
			presets: [],
			onSend: () => {},
			onError: () => {},
			boards: {},
			localBoards: {},
			commanderEvents: {},
			memberEvents: {},
			taskEvents: {},
			onOpenBoard: () => {},
			onOpenLocalBoard: () => {},
			onOpenMemberEvents: () => {},
			onOpenMemberSession: () => {},
			onOpenTaskEvents: () => {},
			onOpenTaskSession: () => {},
			onOpenCommanderEvents: () => {},
			hasProject: true,
			project: null,
			onSaveDoctrine: async () => null,
			judgeAvailable: false,
		}),
	);
	expect(html).toContain("新建蜂群");
	expect(html).toContain("类型");
	expect(html).toContain("资料蜂群");
	expect(html).toContain("蜂群");
	expect(html).toContain("工程");
});

test("the team wizard puts one-click brief optimization beside the task brief", () => {
	const html = renderToStaticMarkup(
		createElement(CreateEngineForm, {
			securityCheck: false,
			team: true,
			doctrines: [],
			presets: [],
			hasProject: true,
			project: null,
			judgeAvailable: false,
			onCancel: () => {},
			onSubmit: () => {},
			onSecurityCreated: () => {},
		}),
	);
	expect(html).toContain("任务说明");
	expect(html).toContain("验收目标");
	expect(html).toContain("一键优化");
	expect(html).toContain("enginewiz-brief-actions");
});

test("the team wizard puts split tasks beside the task brief, disabled until two lines exist", () => {
	const html = renderToStaticMarkup(
		createElement(CreateEngineForm, {
			securityCheck: false,
			team: true,
			doctrines: [],
			presets: [],
			hasProject: true,
			project: null,
			judgeAvailable: false,
			onCancel: () => {},
			onSubmit: () => {},
			onSecurityCreated: () => {},
		}),
	);
	expect(html).toContain("拆分任务");
	expect(html).toContain('aria-pressed="false"');
	const trigger = html.match(/<span class="enginewiz-split-trigger">[\s\S]*?<\/button>/)?.[0] ?? "";
	expect(trigger).toContain("拆分任务");
	expect(trigger).toContain("disabled");
});

test("a new team wizard starts with independent verifiers disabled", () => {
	const html = renderToStaticMarkup(
		createElement(CreateEngineForm, {
			securityCheck: false,
			team: true,
			doctrines: [],
			presets: [],
			hasProject: true,
			project: null,
			judgeAvailable: false,
			onCancel: () => {},
			onSubmit: () => {},
			onSecurityCreated: () => {},
		}),
	);
	expect(html).toContain("已关闭独立验证者");
	expect(html).not.toContain("组建具名团队，通过共享黑板协作与独立验证完成任务");
});

test("a new task defaults to independent verifiers disabled", () => {
	expect(defaultVerifiersEnabled()).toBe(false);
});

test("the doctrine manager offers edit on custom doctrines and copy on built-ins", () => {
	const html = renderToStaticMarkup(
		createElement(DoctrineManager, {
			doctrines: [
				{ id: "attack-defense-web", name: "攻防Web渗透打点", text: "第一行", builtin: true },
				{
					id: "custom-1",
					name: "内网打点",
					text: "先打点，再横向。",
					builtin: false,
					nameHint: "如：内网一批 Web 目标",
					targetsHint: "10.0.0.1",
					defaultCapabilities: { droid: true },
				},
			],
			onClose: () => {},
			onSave: async () => null,
			onDelete: () => {},
		}),
	);
	expect(html).toContain("编辑");
	expect(html).toContain("删除");
	expect(html).toContain("复制为自定义思路");
});

test("the acceptance goal is appended to the task brief on submission", () => {
	expect(composeTeamBrief("整理仓库的接口文档", "")).toBe("整理仓库的接口文档");
	expect(composeTeamBrief("  整理仓库的接口文档  ", "  ")).toBe("整理仓库的接口文档");
	expect(composeTeamBrief(" 整理仓库的接口文档 ", " 每项发现都给出文件位置 ")).toBe(
		"整理仓库的接口文档\n\n验收目标：\n每项发现都给出文件位置",
	);
});

test("a manual-start engine reads as pending instead of paused", () => {
	const manual = {
		...fixtureEngine([], "paused"),
		architecture: "swarm" as const,
		startedAt: null,
		schedule: null,
	};
	expect(enginePendingStart(manual)).toBe(true);
	expect(engineStatusLabel(manual)).toBe("待启动");
	expect(enginePendingStart({ ...manual, startedAt: 1_700_000_000_000 })).toBe(false);
	expect(enginePendingStart({ ...manual, schedule: { phase: "finished" } as never })).toBe(false);
	expect(engineStatusLabel({ ...manual, status: "running" })).toBe("运行中");
	const pendingBody = renderToStaticMarkup(
		createElement(EngineReportTemplateBody, { engine: manual, onPick: () => {} }),
	);
	expect(pendingBody).toContain("尚未启动");
	expect(pendingBody).toContain("combobox");
});

test("elapsed time is shown only where it is known", () => {
	const now = 1_700_100_000_000;
	const at = (over: Partial<SentinelEngine>): number | null => engineElapsedMs({ ...fixtureEngine([]), ...over }, now);
	// A finished run: from its start to its end.
	expect(at({ startedAt: 1_700_000_000_000, endedAt: 1_700_010_000_000 })).toBe(10_000_000);
	// A running one: up to now.
	expect(at({ status: "running", startedAt: 1_700_000_000_000, endedAt: null })).toBe(now - 1_700_000_000_000);
	// One the operator stopped: to its end.
	expect(at({ architecture: "swarm", status: "stopped", startedAt: 1_700_000_000_000, endedAt: 1_700_005_000_000 })).toBe(5_000_000);
	// Unknown: never started (a start of 0 is a record from before starts were kept), not running and
	// not ended, or a legacy run the migration stopped from wherever it stood.
	expect(at({ startedAt: 0, endedAt: now })).toBeNull();
	expect(at({ startedAt: null, endedAt: null })).toBeNull();
	expect(at({ status: "paused", endedAt: null })).toBeNull();
	expect(at({ status: "scheduled", startedAt: null, endedAt: null })).toBeNull();
	expect(at({ status: "stopped", startedAt: 1_700_000_000_000, endedAt: now })).toBeNull();
});
