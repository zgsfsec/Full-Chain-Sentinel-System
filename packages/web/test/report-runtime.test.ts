import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import * as sdk from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { REPLAY_TOOL_NAMES } from "../src/replay-tool.ts";
import { BUILTIN_PENTEST_TEMPLATE_ID } from "../src/report-template-builtins.ts";
import { ReportTemplateStore } from "../src/report-templates.ts";
import { SentinelRuntime } from "../src/sentinel-session.ts";
import {
	readSessionReports,
	readSessionReportTemplate,
	SESSION_REPORT_TEMPLATE_CUSTOM_TYPE,
	SESSION_REPORTS_CUSTOM_TYPE,
} from "../src/session-reports.ts";
import { writeTestModel } from "./model-fixtures.ts";

const reportNames = ["report_submit", ...REPLAY_TOOL_NAMES];
const noop = () => {};
const pentest = {
	id: BUILTIN_PENTEST_TEMPLATE_ID,
	name: "渗透测试报告",
	revision: expect.any(String),
	kind: "markdown",
};
/** What an HTML template asks of each side: the agent reports the client, the operator files the number. */
const coverFields = [
	{ name: "reportNo", label: "报告编号", description: "编号", source: "operator", required: false, format: "text" },
	{ name: "client", label: "委托方", description: "委托单位", source: "agent", required: true, format: "text" },
] as const;
let root: string;
let runtime: SentinelRuntime;
let projectA: { id: string; name: string; container: string; cwd: string };
let projectB: typeof projectA;

function createRuntime() {
	return new SentinelRuntime({
		cwd: projectA.cwd,
		agentDir: root,
		activeProject: projectA,
		hooks: {
			onSessionEvent: noop,
			onStateChange: noop,
			onSubagentEvent: noop,
			onNotifyStatus: noop,
			onVulnChange: noop,
			onAssetChange: noop,
			onSessionRenamed: noop,
			onVulnSubmitted: noop,
			onGateDecision: noop,
			onPocChange: noop,
			onPocSourceChange: noop,
			onApiModelChange: noop,
			onDroidChange: noop,
			onIosChange: noop,
			onSupervisorState: noop,
			onSupervisorEpisode: noop,
			onSupervisorLog: noop,
			onSupervisorAdvice: noop,
		},
	});
}

/** The conversation the runtime opened first, with the model's prompt captured and never answered. */
async function openedRuntime() {
	const created = vi.spyOn(sdk, "createAgentSession");
	await runtime.init();
	const { session } = await created.mock.results[0].value;
	const send = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
	// Inspect the prepared messages at the model boundary; the stub never appends a provider reply.
	const preparedPrompt = () =>
		getCurrentSystemPrompt(send.mock.calls.at(-1)![0] as unknown as sdk.AgentSession["messages"]);
	const submit = () => created.mock.calls[0][0]!.customTools!.find((tool) => tool.name === "report_submit")!;
	return { session, preparedPrompt, submit };
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sentinel-report-runtime-"));
	projectA = { id: "a", name: "A", container: "fixture-report-a", cwd: join(root, "a") };
	projectB = { id: "b", name: "B", container: "fixture-report-b", cwd: join(root, "b") };
	for (const project of [projectA, projectB]) mkdirSync(project.cwd);
	writeFileSync(
		join(root, "projects.json"),
		JSON.stringify({
			projects: [projectA, projectB].map((project) => ({ ...project, workDir: project.cwd, createdAt: "" })),
		}),
	);
	writeTestModel(root, { baseUrl: "http://127.0.0.1:9/v1", apiKey: "fixture", modelId: "fixture" });
	runtime = createRuntime();
});

afterEach(() => {
	runtime.dispose();
	vi.restoreAllMocks();
	rmSync(root, { recursive: true, force: true });
});

test("report entries default off, use the last valid value and ignore unrelated or malformed entries", () => {
	const on = { type: "custom", customType: SESSION_REPORTS_CUSTOM_TYPE, data: { enabled: true } };
	expect(readSessionReports([])).toBe(false);
	expect(readSessionReports([null, { ...on, customType: "zg-credentials" }])).toBe(false);
	expect(readSessionReports([on, { ...on, data: { enabled: "false" } }])).toBe(true);
	expect(readSessionReports([on, { ...on, data: null }])).toBe(false);
	expect(readSessionReports([on, { ...on, data: { enabled: false } }])).toBe(false);
});

test("a branch names the template its reports are written against, of either kind, or none at all", () => {
	const entry = (data: unknown) => ({ type: "custom", customType: SESSION_REPORT_TEMPLATE_CUSTOM_TYPE, data });
	// undefined: nothing chosen. null: what a conversation from before templates were required carries.
	expect(readSessionReportTemplate([])).toBeUndefined();
	expect(readSessionReportTemplate([null, { ...entry({ id: "x" }), customType: "zg-credentials" }])).toBeUndefined();
	expect(readSessionReportTemplate([entry(null)])).toBeNull();
	const markdown = { id: "m", name: "工程报告", revision: "r", markdown: "## 结论" };
	expect(readSessionReportTemplate([entry(markdown)])).toEqual(markdown);
	const html = {
		id: "h",
		name: "交付版",
		revision: "r",
		html: "<main>{{body}}</main>",
		sections: [{ name: "概述", description: "" }],
		fields: [...coverFields],
	};
	expect(readSessionReportTemplate([entry(markdown), entry(html)])).toEqual(html);
	// An HTML entry from before templates had chapters is read with none.
	expect(readSessionReportTemplate([entry({ ...html, sections: undefined })])).toEqual({ ...html, sections: [] });
	// The last valid entry wins; one whose tables no longer parse is skipped, not trusted.
	expect(readSessionReportTemplate([entry(html), entry(null)])).toBeNull();
	expect(readSessionReportTemplate([entry(html), entry({ ...html, fields: "stale" }), entry(null)])).toBeNull();
	expect(readSessionReportTemplate([entry(html), entry({ ...html, fields: "stale" }), entry(markdown)])).toEqual(
		markdown,
	);
	expect(
		readSessionReportTemplate([entry({ id: "h", name: "坏", revision: "r", html: "<main>{{body}}</main>" })]),
	).toBeUndefined();
});

test("report tools and their workflow need a chosen template, and toggling does not prompt or rebuild a session", async () => {
	const { session, preparedPrompt, submit } = await openedRuntime();
	expect(createdOnce()).toBe(1);
	expect(runtime.snapshot().reportsEnabled).toBe(false);
	expect(runtime.snapshot().reportTemplate).toBeNull();
	for (const name of reportNames) expect(session.getActiveToolNames()).not.toContain(name);
	await session.prompt("评估当前目标");
	expect(preparedPrompt()).not.toContain("report_submit");
	expect(preparedPrompt()).not.toContain("replay_capture");
	// Nothing is taken by default: turning reports on without naming a template changes nothing.
	expect(() => runtime.setReportsEnabled(true)).toThrow("请先选择报告类型和模板");
	expect(runtime.snapshot().reportsEnabled).toBe(false);
	expect(() => runtime.setReportsEnabled(true, "missing")).toThrow("不存在");
	expect(() => runtime.setReportsEnabled(true, null as unknown as string)).toThrow("报告模板选择格式错误");
	expect(runtime.snapshot().reportTemplate).toBeNull();
	for (const name of reportNames) expect(session.getActiveToolNames()).not.toContain(name);
	runtime.setReportsEnabled(true, BUILTIN_PENTEST_TEMPLATE_ID);
	expect(createdOnce()).toBe(1);
	expect(runtime.snapshot().reportsEnabled).toBe(true);
	expect(runtime.snapshot().reportTemplate).toEqual(pentest);
	expect(runtime.snapshot()).not.toHaveProperty("reportHtmlTemplate");
	expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(reportNames));
	expect(readSessionReports(session.sessionManager.getBranch())).toBe(true);
	await session.prompt("完成后归档报告");
	const enabledPrompt = preparedPrompt();
	expect(enabledPrompt).toContain("report_submit");
	// Every report follows the template that was chosen, and only that one.
	expect(enabledPrompt).toContain("<report-template>");
	expect(enabledPrompt).toContain("渗透测试报告（Markdown 报告）");
	expect(enabledPrompt).not.toContain("HTML 报告");
	expect(enabledPrompt).toContain("成功后再 goal_complete 或最终回复");
	expect(enabledPrompt).toContain("replay_capture");
	runtime.setReportsEnabled(false);
	await session.prompt("继续讨论结论");
	const disabledPrompt = preparedPrompt();
	expect(disabledPrompt).not.toContain("report_submit");
	expect(disabledPrompt).not.toContain("<report-template>");
	expect(disabledPrompt).not.toContain("replay_capture");
	expect(disabledPrompt).not.toContain("成功后再 goal_complete 或最终回复");
	expect(runtime.snapshot().reportsEnabled).toBe(false);
	// Turning reports back on resumes the template this conversation froze.
	runtime.setReportsEnabled(true);
	expect(runtime.snapshot().reportTemplate).toEqual(pentest);
	expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(reportNames));
	expect(submit().name).toBe("report_submit");
	expect(createdOnce()).toBe(1);
});

function createdOnce(): number {
	return vi.mocked(sdk.createAgentSession).mock.calls.length;
}

test("a disabled submission cannot archive, and a background session keeps its own project and switch", async () => {
	const { submit } = await openedRuntime();
	const sourcePath = runtime.currentSessionPath!;
	const tool = submit();
	const denied = await tool.execute(
		"off",
		{ title: "测试报告", markdown: "# 结果" },
		undefined,
		undefined,
		{} as never,
	);
	expect(denied.isError).toBe(true);
	expect(denied.content).toEqual([{ type: "text", text: expect.stringContaining("启用报告中心") }]);
	expect(runtime.reports.list("a").total).toBe(0);
	runtime.setReportsEnabled(true, BUILTIN_PENTEST_TEMPLATE_ID);
	await runtime.switchProject(projectB);
	expect(runtime.snapshot().reportsEnabled).toBe(false);
	expect(runtime.snapshot().reportTemplate).toBeNull();
	const saved = await tool.execute(
		"background",
		{ title: "A 的报告", markdown: "# 结果" },
		undefined,
		undefined,
		{} as never,
	);
	expect(saved.isError).not.toBe(true);
	expect(runtime.reports.list("a").total).toBe(1);
	expect(runtime.reports.list("b").total).toBe(0);
	await runtime.switchProject(projectA);
	await runtime.switchSession(sourcePath);
	expect(runtime.snapshot().reportsEnabled).toBe(true);
	expect(runtime.snapshot().reportTemplate).toEqual(pentest);
	runtime.setReportsEnabled(false);
	expect(
		(await tool.execute("off-again", { title: "禁止归档", markdown: "body" }, undefined, undefined, {} as never))
			.isError,
	).toBe(true);
	expect(runtime.reports.list("a").total).toBe(1);
});

test("new conversations start off and reopening a persisted conversation restores its own choice", async () => {
	const { session } = await openedRuntime();
	session.sessionManager.appendMessage({ role: "user", content: "测试对话", timestamp: Date.now() });
	const path = session.sessionManager.getSessionFile()!;
	runtime.setReportsEnabled(true, BUILTIN_PENTEST_TEMPLATE_ID);
	await runtime.newSession();
	expect(runtime.snapshot().reportsEnabled).toBe(false);
	expect(runtime.snapshot().reportTemplate).toBeNull();
	// A new conversation chooses for itself: nothing was carried over.
	expect(() => runtime.setReportsEnabled(true)).toThrow("请先选择报告类型和模板");
	await runtime.switchSession(path);
	expect(runtime.snapshot().reportsEnabled).toBe(true);
	runtime.dispose();
	runtime = createRuntime();
	await runtime.init();
	await runtime.switchSession(path);
	expect(runtime.snapshot().reportsEnabled).toBe(true);
	expect(runtime.snapshot().reportTemplate).toEqual(pentest);
	const created = vi.mocked(sdk.createAgentSession);
	const reopened = await created.mock.results.at(-1)!.value;
	expect(reopened.session.getActiveToolNames()).toEqual(expect.arrayContaining(reportNames));
	runtime.setReportsEnabled(false);
	const manager = sdk.SessionManager.open(path);
	expect(readSessionReports(manager.getBranch())).toBe(false);
	expect(readSessionReportTemplate(manager.getBranch())).toMatchObject({
		id: BUILTIN_PENTEST_TEMPLATE_ID,
		markdown: expect.any(String),
	});
});

test("branch navigation restores the branch's report switch, its template and its loadout", async () => {
	const { session } = await openedRuntime();
	const userId = session.sessionManager.appendMessage({ role: "user", content: "分支起点", timestamp: Date.now() });
	runtime.setReportsEnabled(true, BUILTIN_PENTEST_TEMPLATE_ID);
	const enabledId = session.sessionManager.getLeafId()!;
	await runtime.navigate(userId);
	expect(runtime.snapshot().reportsEnabled).toBe(false);
	expect(runtime.snapshot().reportTemplate).toBeNull();
	for (const name of reportNames) expect(session.getActiveToolNames()).not.toContain(name);
	await runtime.navigate(enabledId);
	expect(runtime.snapshot().reportsEnabled).toBe(true);
	expect(runtime.snapshot().reportTemplate).toEqual(pentest);
	expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(reportNames));
});

test("engineering workers mount no report tools: the commander's final report is the run's only one", async () => {
	await runtime.init();
	// The console conversation opting in changes nothing for a task session.
	runtime.setReportsEnabled(true, BUILTIN_PENTEST_TEMPLATE_ID);
	const worker = await runtime.acquireTaskSession({
		project: projectA,
		appendPrompt: "worker",
		presetId: null,
		taskTitle: "测试任务",
		engineId: "engine-fixture",
		taskId: "task-fixture",
		gateMode: "auto",
		taskSessionId: null,
		reopen: false,
		onFinding: noop,
		goalPort: {
			current: () => undefined,
			submitted: () => 0,
			progress: noop,
			complete: noop,
			blocked: () => ({ streak: 0, accepted: false }),
		},
	});
	// Not even declared, so no restored transcript or tool search can bring one back.
	const declared = worker.session.getAllTools().map((tool) => tool.name);
	for (const name of reportNames) expect(declared).not.toContain(name);
	// A task conversation cannot opt in on its own either.
	await runtime.switchSession(worker.manager.getSessionFile()!);
	expect(() => runtime.setReportsEnabled(true, BUILTIN_PENTEST_TEMPLATE_ID)).toThrow("普通对话");
	worker.release();
});

test("a conversation keeps its frozen template through edits, deletion, toggling, switching projects and reopening", async () => {
	const templates = new ReportTemplateStore(root);
	try {
		const template = templates.create("会话模板", "## 固定章节\n\n<!-- 按实际证据填写 -->");
		const { session, preparedPrompt, submit } = await openedRuntime();
		runtime.setReportsEnabled(true, template.id);
		expect(runtime.snapshot().reportTemplate).toEqual({ ...pentest, id: template.id, name: "会话模板" });
		const path = runtime.currentSessionPath!;
		session.sessionManager.appendMessage({ role: "user", content: "保存会话", timestamp: Date.now() });
		templates.update(template.id, template.revision, "新版", "## 新版章节");
		templates.delete(template.id);
		await session.prompt("生成报告");
		expect(preparedPrompt()).toContain(template.markdown);
		expect(preparedPrompt()).toContain("保留章节标题及顺序");
		expect(preparedPrompt()).not.toContain("## 新版章节");
		runtime.setReportsEnabled(false);
		await session.prompt("讨论结论");
		expect(preparedPrompt()).not.toContain("<report-template>");
		runtime.setReportsEnabled(true);
		expect(runtime.snapshot().reportTemplate?.name).toBe(template.name);
		const archived = await submit().execute(
			"template-report",
			{ title: "结果", markdown: "## 固定章节\n无确认漏洞" },
			undefined,
			undefined,
			{} as never,
		);
		expect(archived.isError).not.toBe(true);
		const report = runtime.reports.list(projectA.id).items[0];
		// A Markdown report carries its template, and is no web page.
		expect(report).toMatchObject({ kind: "markdown", reportTemplate: { markdown: template.markdown } });
		expect(runtime.reports.get(projectA.id, report.id)).toMatchObject({ htmlTemplate: null, fields: {} });
		// An unknown template leaves the frozen one in place; naming another replaces it.
		expect(() => runtime.setReportsEnabled(true, "deleted")).toThrow("不存在");
		expect(runtime.snapshot().reportTemplate?.id).toBe(template.id);
		runtime.setReportsEnabled(true, BUILTIN_PENTEST_TEMPLATE_ID);
		expect(runtime.snapshot().reportTemplate).toEqual(pentest);
		expect(
			session.sessionManager
				.getBranch()
				.filter((entry: { customType?: string }) => entry.customType === SESSION_REPORT_TEMPLATE_CUSTOM_TYPE),
		).toHaveLength(2);
		await runtime.switchProject(projectB);
		expect(runtime.snapshot().reportTemplate).toBeNull();
		await runtime.switchProject(projectA);
		await runtime.switchSession(path);
		expect(runtime.snapshot().reportTemplate).toEqual(pentest);
		runtime.dispose();
		runtime = createRuntime();
		await runtime.init();
		await runtime.switchSession(path);
		expect(runtime.snapshot().reportTemplate).toEqual(pentest);
	} finally {
		templates.close();
	}
});

test("a conversation that enabled reports before templates were required submits nothing until a template is chosen", async () => {
	const { session } = await openedRuntime();
	// What such a conversation carries: reports on, and that time's explicit "no template".
	session.sessionManager.appendMessage({ role: "user", content: "旧会话", timestamp: Date.now() });
	session.sessionManager.appendCustomEntry(SESSION_REPORT_TEMPLATE_CUSTOM_TYPE, null);
	session.sessionManager.appendCustomEntry(SESSION_REPORTS_CUSTOM_TYPE, { enabled: true, at: Date.now() });
	const path = session.sessionManager.getSessionFile()!;
	runtime.dispose();
	runtime = createRuntime();
	const created = vi.spyOn(sdk, "createAgentSession");
	await runtime.init();
	await runtime.switchSession(path);
	// Reports stay on, as the conversation left them, but no template is taken for it.
	expect(runtime.snapshot().reportsEnabled).toBe(true);
	expect(runtime.snapshot().reportTemplate).toBeNull();
	const reopened = await created.mock.results.at(-1)!.value;
	expect(reopened.session.getActiveToolNames()).toEqual(expect.arrayContaining(reportNames));
	expect(readSessionReportTemplate(reopened.session.sessionManager.getBranch())).toBeNull();
	// So a report is refused, with where to choose, rather than written against a template nobody chose.
	const tool = created.mock.calls.at(-1)![0]!.customTools!.find((item) => item.name === "report_submit")!;
	const refused = await tool.execute(
		"legacy",
		{ title: "旧报告", markdown: "# 结果" },
		undefined,
		undefined,
		{} as never,
	);
	expect(refused.isError).toBe(true);
	expect(refused.content).toEqual([
		{
			type: "text",
			text: expect.stringContaining("当前对话还没有选择报告类型和模板，请在输入框上方的「报告中心」里选择"),
		},
	]);
	expect(runtime.reports.list(projectA.id).total).toBe(0);
	// The operator picks one there, and the conversation goes on.
	expect(() => runtime.setReportsEnabled(true)).toThrow("请先选择报告类型和模板");
	runtime.setReportsEnabled(true, BUILTIN_PENTEST_TEMPLATE_ID);
	expect(runtime.snapshot().reportTemplate).toEqual(pentest);
	const saved = await tool.execute(
		"chosen",
		{ title: "新报告", markdown: "# 结果" },
		undefined,
		undefined,
		{} as never,
	);
	expect(saved.isError).not.toBe(true);
	expect(runtime.reports.list(projectA.id).items[0]).toMatchObject({
		kind: "markdown",
		reportTemplate: { id: BUILTIN_PENTEST_TEMPLATE_ID },
	});
});

test("navigating onto a branch from before required templates finds no template there, until one is chosen", async () => {
	const { session } = await openedRuntime();
	const manager = session.sessionManager;
	const userId = manager.appendMessage({ role: "user", content: "分支起点", timestamp: Date.now() });
	await runtime.navigate(userId);
	const plainLeaf = manager.getLeafId()!;
	manager.appendCustomEntry(SESSION_REPORT_TEMPLATE_CUSTOM_TYPE, null);
	manager.appendCustomEntry(SESSION_REPORTS_CUSTOM_TYPE, { enabled: true, at: Date.now() });
	const legacyLeaf = manager.getLeafId()!;
	await runtime.navigate(plainLeaf);
	expect(runtime.snapshot().reportsEnabled).toBe(false);
	await runtime.navigate(legacyLeaf);
	expect(runtime.snapshot().reportsEnabled).toBe(true);
	expect(runtime.snapshot().reportTemplate).toBeNull();
	expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(reportNames));
	// The choice lands on the branch that is being viewed, and nowhere else.
	runtime.setReportsEnabled(true, BUILTIN_PENTEST_TEMPLATE_ID);
	expect(runtime.snapshot().reportTemplate).toEqual(pentest);
	expect(readSessionReportTemplate(manager.getBranch())).toMatchObject({ id: BUILTIN_PENTEST_TEMPLATE_ID });
	await runtime.navigate(plainLeaf);
	expect(runtime.snapshot().reportTemplate).toBeNull();
});

test("an HTML template makes the conversation's reports web pages: the agent is told its chapters and fields", async () => {
	const templates = new ReportTemplateStore(root);
	try {
		const html = templates.createHtml(
			"分章交付",
			"<main>{{section:概述}}<hr>{{section:结论}}</main>",
			[
				{ name: "概述", description: "目标与范围" },
				{ name: "结论", description: "结论与建议" },
			],
			[...coverFields],
		);
		const { session, preparedPrompt, submit } = await openedRuntime();
		runtime.setReportsEnabled(true, html.id);
		expect(runtime.snapshot().reportTemplate).toEqual({
			id: html.id,
			name: "分章交付",
			revision: html.revision,
			kind: "html",
		});
		expect(readSessionReportTemplate(session.sessionManager.getBranch())).toEqual({
			id: html.id,
			name: "分章交付",
			revision: html.revision,
			html: html.html,
			sections: html.sections,
			fields: html.fields,
		});
		await session.prompt("写报告");
		// The agent writes chapters and reports the client. The page itself, and the operator's own field, are not its business.
		const prompt = preparedPrompt();
		expect(prompt).toContain("分章交付（HTML 报告）");
		expect(prompt).toContain("正文必须包含这些二级标题");
		expect(prompt).toContain("- 概述：目标与范围");
		expect(prompt).toContain("- 结论：结论与建议");
		expect(prompt).toContain("client（委托方，必填）：委托单位");
		expect(prompt).not.toContain("<main>");
		expect(prompt).not.toContain("reportNo");
		const tool = submit();
		// A report without the chapters the template places is refused, and says which ones.
		const missingChapter = await tool.execute(
			"no-chapter",
			{ title: "缺章节", markdown: "# 结果\n\n## 1. 概述\n正文", fields: { client: "甲公司" } },
			undefined,
			undefined,
			{} as never,
		);
		expect(missingChapter.isError).toBe(true);
		expect(missingChapter.content).toEqual([
			{ type: "text", text: expect.stringContaining("报告缺少模板要求的章节：结论") },
		]);
		// A report without a field the template requires is refused too.
		const missingField = await tool.execute(
			"no-fields",
			{ title: "缺字段", markdown: "# 结果\n\n## 概述\n正文\n\n## 结论\n正文" },
			undefined,
			undefined,
			{} as never,
		);
		expect(missingField.isError).toBe(true);
		expect(missingField.content).toEqual([{ type: "text", text: expect.stringContaining("委托方（client）") }]);
		expect(runtime.reports.list(projectA.id).total).toBe(0);
		const saved = await tool.execute(
			"with-chapters",
			{ title: "结果", markdown: "# 结果\n\n## 1. 概述\n正文\n\n## 结论\n正文", fields: { client: "甲公司" } },
			undefined,
			undefined,
			{} as never,
		);
		expect(saved.isError).not.toBe(true);
		const report = runtime.reports.list(projectA.id).items[0];
		expect(report).toMatchObject({ kind: "html", source: "session" });
		// An HTML report is laid out from the frozen page, and carries no Markdown template.
		expect(report).not.toHaveProperty("reportTemplate");
		expect(runtime.reports.get(projectA.id, report.id)).toMatchObject({
			kind: "html",
			htmlTemplate: { id: html.id, html: html.html, sections: html.sections },
			fields: { client: "甲公司" },
		});
		// Naming a Markdown template afterwards makes the conversation's next report a Markdown one.
		runtime.setReportsEnabled(true, BUILTIN_PENTEST_TEMPLATE_ID);
		expect(runtime.snapshot().reportTemplate).toEqual(pentest);
		const markdownReport = await tool.execute(
			"markdown-again",
			{ title: "Markdown 结果", markdown: "# 结果" },
			undefined,
			undefined,
			{} as never,
		);
		expect(markdownReport.isError).not.toBe(true);
		expect(runtime.reports.list(projectA.id).items[0]).toMatchObject({
			kind: "markdown",
			reportTemplate: { id: BUILTIN_PENTEST_TEMPLATE_ID },
		});
	} finally {
		templates.close();
	}
});

test("an HTML template without chapters takes the whole report, and a template of either kind is frozen as chosen", async () => {
	const templates = new ReportTemplateStore(root);
	try {
		const html = templates.createHtml("会话 HTML", "<article>{{body}}</article>", [], []);
		const { session, preparedPrompt, submit } = await openedRuntime();
		runtime.setReportsEnabled(true, html.id);
		expect(runtime.snapshot().reportTemplate).toEqual({
			id: html.id,
			name: "会话 HTML",
			revision: html.revision,
			kind: "html",
		});
		await session.prompt("写报告");
		expect(preparedPrompt()).toContain("模板没有固定章节");
		// A later edit to or deletion of the template never reaches the frozen copy.
		templates.updateHtml(html.id, html.revision, "新版", "<main>{{body}}</main>", [], []);
		templates.delete(html.id);
		const path = session.sessionManager.getSessionFile()!;
		await runtime.switchProject(projectB);
		expect(runtime.snapshot().reportTemplate).toBeNull();
		await runtime.switchProject(projectA);
		await runtime.switchSession(path);
		expect(runtime.snapshot().reportTemplate).toMatchObject({ id: html.id, name: "会话 HTML", kind: "html" });
		expect(readSessionReportTemplate(session.sessionManager.getBranch())).toMatchObject({
			html: html.html,
			sections: [],
			fields: [],
		});
		const saved = await submit().execute(
			"free",
			{ title: "结果", markdown: "# 结果" },
			undefined,
			undefined,
			{} as never,
		);
		expect(saved.isError).not.toBe(true);
		expect(runtime.reports.get(projectA.id, runtime.reports.list(projectA.id).items[0].id)).toMatchObject({
			kind: "html",
			htmlTemplate: { html: html.html },
			fields: {},
		});
	} finally {
		templates.close();
	}
});
