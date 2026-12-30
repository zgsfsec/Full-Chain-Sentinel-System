/**
 * The task board of one legacy run.
 *
 * Legacy runs are read-only history: the board renders what a past run left
 * behind, with nothing to operate. What is pinned: an empty board says the
 * history left no task record, whatever the run's status was.
 */

import { Segmented } from "antd";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type {
	SentinelEngine,
	SentinelEngineGroup,
	SentinelEngineTask,
	SentinelEngineTaskStatus,
} from "../types.ts";
import {
	EngineGroupBatchBar,
	EngineGroupDetail,
	engineGroupBatchSelection,
	engineGroupCounts,
	engineGroupMembers,
	engineGroupPendingStart,
	engineGroupStatusColor,
	engineGroupStatusLabel,
} from "./EngineGroupView.tsx";
import {
	type EnginePageProps,
	capabilitiesForCreate,
	composeTeamBrief,
	CreateEngineForm,
	defaultVerifiersEnabled,
	DoctrineManager,
	engineCreateStartOptions,
	EngineGroupModalBody,
	EnginePage,
	EngineReportTemplate,
	EngineReportTemplateBody,
	engineElapsedMs,
	enginePendingStart,
	engineStatusLabel,
	splitGroupStart,
	splitSubmitLabel,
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

function fixtureGroup(overrides: Partial<SentinelEngineGroup> = {}): SentinelEngineGroup {
	return {
		id: "g1",
		projectId: "p1",
		projectName: "测试项目",
		name: "批量任务",
		kind: "team",
		concurrency: 2,
		status: "active",
		pauseNote: null,
		createdAt: 1_763_973_000_000,
		startedAt: 1_763_973_000_000,
		endedAt: null,
		...overrides,
	};
}

function groupMember(
	id: string,
	name: string,
	status: SentinelEngine["status"],
	groupId: string,
	groupSeq: number,
	overrides: Partial<SentinelEngine> = {},
): SentinelEngine {
	return {
		...fixtureEngine([], status),
		architecture: "swarm",
		kind: "team",
		brief: "任务说明",
		reportTemplate: null,
		id,
		name,
		groupId,
		groupSeq,
		status,
		startedAt: status === "queued" ? null : 1_763_973_000_000,
		...overrides,
	};
}

function pageProps(overrides: Partial<EnginePageProps> = {}): EnginePageProps {
	return {
		engines: [],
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
		...overrides,
	};
}

test("task group helpers count occupied slots and label scheduling states", () => {
	const group = fixtureGroup();
	const engines = [
		groupMember("e2", "任务 2", "paused", group.id, 2),
		groupMember("e5", "任务 5", "stopped", group.id, 5),
		groupMember("e1", "任务 1", "running", group.id, 1),
		groupMember("e4", "任务 4", "completed", group.id, 4),
		groupMember("e3", "任务 3", "queued", group.id, 3),
		groupMember("e9", "别组任务", "running", "g2", 1),
	];
	expect(engineGroupMembers(group.id, engines).map((engine) => engine.name)).toEqual([
		"任务 1",
		"任务 2",
		"任务 3",
		"任务 4",
		"任务 5",
	]);
	expect(engineGroupCounts(group, engines)).toMatchObject({
		total: 5,
		running: 1,
		paused: 1,
		occupied: 2,
		queued: 1,
		completed: 1,
		stopped: 1,
		ended: 2,
		percent: 40,
	});
	expect(engineGroupStatusLabel(group, engines)).toBe("调度中");
	expect(engineGroupStatusColor(group, engines)).toBe("processing");
	const pending = fixtureGroup({ status: "paused", startedAt: null });
	expect(engineGroupPendingStart(pending)).toBe(true);
	expect(engineGroupStatusLabel(pending, engines)).toBe("待启动");
	expect(engineGroupStatusColor(pending, engines)).toBe("blue");
	expect(engineGroupStatusLabel(fixtureGroup({ status: "paused", pauseNote: "操作员暂停调度" }), engines)).toBe(
		"已暂停调度",
	);
	expect(engineGroupStatusColor(fixtureGroup({ status: "paused" }), engines)).toBe("orange");
	expect(engineGroupStatusLabel(fixtureGroup({ status: "stopped", endedAt: 1 }), engines)).toBe("已终止");
	expect(engineGroupStatusColor(fixtureGroup({ status: "stopped", endedAt: 1 }), engines)).toBe("default");
	const completedMembers = engines
		.filter((engine) => engine.groupId === group.id)
		.map((engine) => ({ ...engine, status: "completed" as const }));
	expect(engineGroupStatusLabel(fixtureGroup({ status: "completed", endedAt: 1 }), completedMembers)).toBe("已完成");
	expect(engineGroupStatusColor(fixtureGroup({ status: "completed", endedAt: 1 }), completedMembers)).toBe("green");
	expect(engineGroupStatusLabel(fixtureGroup({ status: "completed", endedAt: 1 }), engines)).toBe("已结束");
	expect(engineGroupStatusColor(fixtureGroup({ status: "completed", endedAt: 1 }), engines)).toBe("default");
});

test("a manual-start member inside a group is not a pending standalone task", () => {
	const queued = groupMember("e1", "任务 1", "paused", "g1", 1, { startedAt: null });
	expect(enginePendingStart(queued)).toBe(false);
	expect(engineStatusLabel(queued)).toBe("已暂停");
});

test("task group batch selection limits actions by state, selection and free slots", () => {
	const group = fixtureGroup({ concurrency: 2 });
	const engines = [
		groupMember("e1", "任务 1", "running", group.id, 1),
		groupMember("e2", "任务 2", "paused", group.id, 2),
		groupMember("e3", "任务 3", "queued", group.id, 3),
		groupMember("e4", "任务 4", "completed", group.id, 4),
		groupMember("e5", "任务 5", "stopped", group.id, 5),
	];
	const all = ["e1", "e2", "e3", "e4", "e5", "missing"];
	const full = engineGroupBatchSelection(group, engines, all);
	expect(full.selected.map((member) => member.id)).toEqual(["e1", "e2", "e3"]);
	expect(full.start).toEqual([]);
	expect(full.resume).toEqual(["e2"]);
	expect(full.pause).toEqual(["e1"]);
	expect(full.abort).toEqual(["e1", "e2", "e3"]);

	const withSlot = engineGroupBatchSelection(fixtureGroup({ concurrency: 3 }), engines, ["e1", "e2", "e3"]);
	expect(withSlot.start).toEqual(["e3"]);
	expect(withSlot.resume).toEqual(["e2"]);
	expect(withSlot.pause).toEqual(["e1"]);
	expect(withSlot.abort).toEqual(["e1", "e2", "e3"]);

	const pausedScheduling = engineGroupBatchSelection(
		fixtureGroup({ concurrency: 3, status: "paused", pauseNote: "操作员暂停调度" }),
		engines,
		["e1", "e2", "e3"],
	);
	expect(pausedScheduling.start).toEqual(["e3"]);
	expect(pausedScheduling.resume).toEqual(["e2"]);
	expect(pausedScheduling.pause).toEqual(["e1"]);
	expect(pausedScheduling.abort).toEqual(["e1", "e2", "e3"]);

	const pending = engineGroupBatchSelection(
		fixtureGroup({ concurrency: 3, status: "paused", startedAt: null }),
		[groupMember("e3", "任务 3", "queued", group.id, 3)],
		["e3"],
	);
	expect(pending.start).toEqual([]);
	expect(pending.resume).toEqual([]);
	expect(pending.pause).toEqual([]);
	expect(pending.abort).toEqual(["e3"]);

	const terminal = engineGroupBatchSelection(
		fixtureGroup({ concurrency: 3, status: "stopped", endedAt: 1 }),
		engines,
		["e1", "e2", "e3"],
	);
	expect(terminal.start).toEqual([]);
	expect(terminal.resume).toEqual([]);
	expect(terminal.pause).toEqual([]);
	expect(terminal.abort).toEqual([]);
});

test("task group dialog and detail offer member checkboxes and batch buttons", () => {
	const group = fixtureGroup({ concurrency: 2 });
	const engines = [
		groupMember("e1", "任务一", "running", group.id, 1),
		groupMember("e2", "任务二", "paused", group.id, 2),
		groupMember("e3", "任务三", "queued", group.id, 3),
		groupMember("e4", "任务四", "completed", group.id, 4),
	];
	const detail = renderToStaticMarkup(
		createElement(EngineGroupDetail, {
			group,
			engines,
			onBack: () => {},
			onOpenBoard: () => {},
			onSend: () => {},
		}),
	);
	expect(detail).toContain("已选 0 个任务");
	expect(detail).toContain("选择任务 任务一");
	expect(detail).toContain("选择任务 任务二");
	expect(detail).toContain("选择任务 任务三");
	expect(detail).not.toContain("选择任务 任务四");
	expect(detail).toMatch(/开\s*始/);
	expect(detail).toMatch(/继\s*续/);
	expect(detail).toMatch(/暂\s*停/);

	const modal = renderToStaticMarkup(
		createElement(EngineGroupModalBody, {
			group,
			engines,
			onClose: () => {},
			onOpenBoard: () => {},
			onOpenGroupPage: () => {},
			onSend: () => {},
		}),
	);
	expect(modal).toContain("已选 0 个任务");
	expect(modal).toContain("选择任务 任务一");
	expect(modal).toContain("选择任务 任务四");

	const bar = renderToStaticMarkup(
		createElement(EngineGroupBatchBar, {
			group,
			engines,
			selectedIds: ["e1"],
			onSend: () => {},
		}),
	);
	expect(bar).toContain("已选 1 个任务");
	expect(bar).toMatch(/终\s*止/);
});

test("the split wizard offers manual start and disables scheduled start", () => {
	const options = engineCreateStartOptions(true);
	expect(options.map((option) => [option.value, option.label, option.disabled === true])).toEqual([
		["now", "立即启动", false],
		["manual", "手动开启", false],
		["scheduled", "定时启动", true],
	]);
	const html = renderToStaticMarkup(createElement(Segmented, { block: true, value: "manual", options }));
	expect(html).toContain("立即启动");
	expect(html).toContain("手动开启");
	expect(html).toContain("定时启动");
	expect(engineCreateStartOptions(false).map((option) => option.value)).toEqual(["now", "scheduled", "manual"]);
	expect(splitGroupStart("manual")).toBe("manual");
	expect(splitGroupStart("now")).toBe("now");
	expect(splitGroupStart("scheduled")).toBe("now");
	expect(splitSubmitLabel("manual", 3, 2)).toBe("拆分并保存任务组（3 个任务 · 并发 2）→");
	expect(splitSubmitLabel("now", 3, 2)).toBe("拆分并启动任务组（3 个任务 · 并发 2）→");
});

test("task group dialog shows live counts and offers actions that fit the state", () => {
	const group = fixtureGroup();
	const engines = [
		groupMember("e1", "任务 1", "running", group.id, 1),
		groupMember("e2", "任务 2", "paused", group.id, 2),
		groupMember("e3", "任务 3", "queued", group.id, 3),
		groupMember("e4", "任务 4", "completed", group.id, 4),
		groupMember("e5", "任务 5", "stopped", group.id, 5),
	];
	const body = (groupOverride: SentinelEngineGroup, members: SentinelEngine[]) =>
		renderToStaticMarkup(
			createElement(EngineGroupModalBody, {
				group: groupOverride,
				engines: members,
				onClose: () => {},
				onOpenBoard: () => {},
				onOpenGroupPage: () => {},
				onSend: () => {},
			}),
		);

	const active = body(group, engines);
	expect(active).toContain("共 5 个任务");
	expect(active).toContain("并发上限 2");
	expect(active).toContain("占用名额");
	expect(active).toContain("2 / 2");
	expect(active).toContain("排队 1");
	expect(active).toContain("已结束");
	expect(active).toContain("2 / 5");
	expect(active).toContain("40%");
	expect(active).toContain("中枢提交");
	expect(active).toContain("任务并发上限");
	expect(active).toContain("应用并发");
	expect(active).toContain("完整详情");
	expect(active).toMatch(/关\s*闭/);
	expect(active).toContain("暂停调度");
	expect(active).not.toContain("继续调度");
	expect(active).not.toContain("启动任务组");
	expect(active).not.toContain("当前占用的名额（运行中 + 已暂停）为");

	const overCapacity = body(fixtureGroup({ concurrency: 1 }), engines);
	expect(overCapacity).toContain("2 / 1");
	expect(overCapacity).toContain("当前占用的名额（运行中 + 已暂停）为 2 个，超过并发上限 1 个");

	const pending = body(
		fixtureGroup({ status: "paused", startedAt: null, pauseNote: "已保存，等待手动启动" }),
		[groupMember("e1", "任务 1", "queued", group.id, 1)],
	);
	expect(pending).toContain("启动任务组");
	expect(pending).toContain("已保存，等待手动启动");
	expect(pending).toContain("完整详情");
	expect(pending).not.toContain("暂停调度");
	expect(pending).not.toContain("继续调度");

	const stopped = body(fixtureGroup({ status: "stopped", endedAt: 1 }), [
		groupMember("e1", "任务 1", "stopped", group.id, 1),
	]);
	expect(stopped).toContain("并发上限 2");
	expect(stopped).toContain("完整详情");
	expect(stopped).toMatch(/关\s*闭/);
	expect(stopped).not.toContain("应用并发");
	expect(stopped).not.toContain("暂停调度");
	expect(stopped).not.toContain("继续调度");
	expect(stopped).not.toContain("启动任务组");
});

test("task group dialog member table shows its own columns and operational notes", () => {
	const group = fixtureGroup({ concurrency: 2 });
	const engines = [
		groupMember("e1", "任务一", "running", group.id, 1, { postCount: 2 }),
		groupMember("e2", "任务二", "paused", group.id, 2, { pauseNote: "操作员暂停" }),
		groupMember("e3", "任务三", "queued", group.id, 3),
		groupMember("e4", "任务四", "completed", group.id, 4, { endedAt: 1_763_974_000_000 }),
		groupMember("e5", "任务五", "queued", group.id, 5),
	];
	const html = renderToStaticMarkup(
		createElement(EngineGroupModalBody, {
			group,
			engines,
			onClose: () => {},
			onOpenBoard: () => {},
			onOpenGroupPage: () => {},
			onSend: () => {},
		}),
	);
	for (const heading of ["序号", "任务", "状态", "进度", "中枢提交", "耗时", "创建时间"]) {
		expect(html).toContain(heading);
	}
	expect(html).toContain("任务一");
	expect(html).toContain("2 黑板");
	expect(html).toContain("任务二");
	expect(html).toContain("已暂停");
	expect(html).toContain("操作员暂停");
	expect(html).toContain("任务三");
	expect(html).toContain("前面还有 0 个排队任务，达到空位后自动启动");
	expect(html).toContain("任务五");
	expect(html).toContain("前面还有 1 个排队任务，达到空位后自动启动");
	expect(html).toContain("任务四");
	expect(html).toContain("已完成");
	expect(html).toContain("#5");
	expect(html).not.toContain("ant-pagination");
});

test("task group dialog member table pages groups with more than 20 members", () => {
	const group = fixtureGroup({ concurrency: 2 });
	const engines = Array.from({ length: 25 }, (_, index) =>
		groupMember(`e${index + 1}`, `任务 ${index + 1}`, "queued", group.id, index + 1),
	);
	const html = renderToStaticMarkup(
		createElement(EngineGroupModalBody, {
			group,
			engines,
			onClose: () => {},
			onOpenBoard: () => {},
			onOpenGroupPage: () => {},
			onSend: () => {},
		}),
	);
	expect(html).toContain("ant-pagination");
	expect(html).toContain("任务 20");
	expect(html).not.toContain("任务 21");
});

test("task group detail splits occupying, queued and ended members", () => {
	const group = fixtureGroup({ concurrency: 1 });
	const engines = [
		groupMember("e1", "任务一", "running", group.id, 1),
		groupMember("e2", "任务二", "paused", group.id, 2, { pauseNote: "操作员暂停" }),
		groupMember("e3", "任务三", "queued", group.id, 3),
		groupMember("e4", "任务四", "queued", group.id, 4),
		groupMember("e5", "任务五", "completed", group.id, 5, { endedAt: 1_763_974_000_000 }),
		groupMember("e6", "任务六", "stopped", group.id, 6, {
			pauseNote: "操作员终止",
			endedAt: 1_763_974_000_000,
		}),
	];
	const html = renderToStaticMarkup(
		createElement(EngineGroupDetail, {
			group,
			engines,
			onBack: () => {},
			onOpenBoard: () => {},
			onSend: () => {},
		}),
	);
	expect(html).toContain("批量任务");
	expect(html).toContain("正在运行（占名额）· 2");
	expect(html).toContain("排队中 · 2");
	expect(html).toContain("已结束 · 2");
	expect(html).toContain("任务一");
	expect(html).toContain("任务二");
	expect(html).toContain("操作员暂停");
	expect(html).toContain("任务三");
	expect(html).toContain("任务五");
	expect(html).toContain("任务六");
	expect(html).toContain("前面还有 0 个排队任务，达到空位后自动启动");
	expect(html).toContain("前面还有 1 个排队任务，达到空位后自动启动");
	expect(html).toContain("当前占用的名额（运行中 + 已暂停）为 2 个，超过并发上限 1 个");
	expect(html).toContain("终止任务组");
	expect(html).toContain("应用并发");
	expect(html).not.toContain("删除任务组");

	const stopped = renderToStaticMarkup(
		createElement(EngineGroupDetail, {
			group: fixtureGroup({
				status: "stopped",
				pauseNote: "操作员终止",
				endedAt: 1_763_974_000_000,
			}),
			engines: [groupMember("e1", "任务一", "stopped", group.id, 1, { endedAt: 1_763_974_000_000 })],
			onBack: () => {},
			onOpenBoard: () => {},
			onSend: () => {},
		}),
	);
	expect(stopped).toContain("任务组已终止，不能再启动");
	expect(stopped).toContain("删除任务组");
	expect(stopped).not.toContain("终止任务组");

	const completed = renderToStaticMarkup(
		createElement(EngineGroupDetail, {
			group: fixtureGroup({ status: "completed", endedAt: 1_763_974_000_000 }),
			engines: [groupMember("e1", "任务一", "completed", group.id, 1, { endedAt: 1_763_974_000_000 })],
			onBack: () => {},
			onOpenBoard: () => {},
			onSend: () => {},
		}),
	);
	expect(completed).toContain("任务组已结束，全部任务均已结束。");
	expect(completed).toContain("已完成");
	expect(completed).toContain("删除任务组");
});

test("the engine list shows a task group row and keeps its members in the dialog", () => {
	const group = fixtureGroup();
	const html = renderToStaticMarkup(
		createElement(
			EnginePage,
			pageProps({
				engines: [
					groupMember("e1", "组内任务", "running", group.id, 1),
					groupMember("e2", "组内排队", "queued", group.id, 2),
					{ ...fixtureEngine([], "running"), id: "e9", name: "独立工程" },
				],
				groups: [group],
				project: { id: "p1", name: "测试项目", cwd: "/tmp" },
			}),
		),
	);
	expect(html).toContain("engine-list__group-row");
	expect(html).toContain("任务组");
	expect(html).toContain("批量任务");
	expect(html).toContain("调度中");
	expect(html).toContain("已结束 0/2 · 占用 1/2 · 排队 1");
	expect(html).toContain("测试项目 · 1 个工程 · 1 个任务组");
	expect(html).toContain("独立工程");
	expect(html).not.toContain("组内任务");
	expect(html).not.toContain("组内排队");
	expect(html).not.toContain("engine-group-zone");
	expect(html).not.toContain("engine-group-summary");
	expect(html).not.toContain("engine-group-members");
	expect(html).not.toContain("暂停调度");
	expect(html).not.toContain("应用并发");
	expect(html).not.toContain("完整详情");
});

test("a queued group member's board explains its place in the queue and offers cancel", () => {
	const group = fixtureGroup({ concurrency: 2 });
	const engines = [
		groupMember("e1", "排在前面的任务", "queued", group.id, 1),
		groupMember("e2", "排队任务", "queued", group.id, 2),
		groupMember("e3", "正在运行的任务", "running", group.id, 3),
	];
	const html = renderToStaticMarkup(
		createElement(
			EnginePage,
			pageProps({
				initialBoardId: "e2",
				engines,
				groups: [group],
				project: { id: "p1", name: "测试项目", cwd: "/tmp" },
			}),
		),
	);
	expect(html).toContain("排队中：前面还有 1 个任务，任务组并发上限 2，达到空位后自动启动。");
	expect(html).toContain("任务组：批量任务 · 第 2 / 3 个");
	expect(html).toContain("取消排队");
	expect(html).not.toContain("删除工程");
	expect(html).not.toContain("终止工程");
});
