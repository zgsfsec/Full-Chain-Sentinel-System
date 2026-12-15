import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSessionEvent, ToolDefinition } from "@earendil-works/pi-coding-agent";
import * as sdk from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, expect, test, vi } from "vitest";
import type { ModelingReadPort } from "../src/apimodel-tool.ts";
import { ApiModelStore } from "../src/apimodels.ts";
import { CredentialStore } from "../src/credential-store.ts";
import { parseCredential } from "../src/credential-types.ts";
import { deleteDoctrine, saveDoctrine } from "../src/doctrines.ts";
import { type EngineHooks, EngineManager, type RuntimeAcquireMemberSession } from "../src/engine.ts";
import { applyScheduleAction, normalizeSchedule } from "../src/engine-schedule.ts";
import { EngineStore } from "../src/engine-store.ts";
import { submissionInputPath } from "../src/engine-submission.ts";
import { intelligenceEngineSubmission } from "../src/intelligence.ts";
import { DEFAULT_INTELLIGENCE_TEMPLATE } from "../src/intelligence-types.ts";
import type { SentinelEngine, SentinelProjectInfo } from "../src/protocol.ts";
import { ReportTemplateStore } from "../src/report-templates.ts";
import type { SwarmMemberSession } from "../src/swarm-member-runner.ts";
import type { SwarmCoordinatorPort } from "../src/swarm-tools.ts";
import { HeldSession } from "./held-session.ts";
import { writeTestModel } from "./model-fixtures.ts";

interface LiveEntry {
	engine: SentinelEngine;
	coordinator?: HeldSession;
}
interface Internals {
	store: EngineStore;
	live: Map<string, LiveEntry>;
	coordinatorPort(entry: LiveEntry): SwarmCoordinatorPort;
}
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	vi.restoreAllMocks();
});

function toolNamed(tools: ToolDefinition[], name: string): ToolDefinition {
	const tool = tools.find((item) => item.name === name);
	if (!tool) throw new Error(`tool ${name} is not defined`);
	return tool;
}

/** Run a tool the way a model does; `isError` is how the session reports a refused call. */
async function call(
	tool: ToolDefinition,
	params: Record<string, unknown>,
): Promise<{ text: string; isError: boolean }> {
	const result = await tool.execute("call", params, undefined, undefined, {} as never);
	return {
		text: result.content.map((item) => (item.type === "text" ? item.text : "")).join(""),
		isError: result.isError === true,
	};
}

/**
 * A project with a model configured and one stored member conversation. The
 * manager is real; the coordinator sessions it opens and the member session the
 * host hands out are fakes, so no provider is called.
 */
function setup(overrides: Partial<EngineHooks> = {}) {
	const dir = mkdtempSync(join(tmpdir(), "intel-engine-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const project: SentinelProjectInfo = { id: "p", name: "P", cwd: dir, container: "test-container" };
	writeFileSync(
		join(dir, "projects.json"),
		JSON.stringify({ projects: [{ ...project, workDir: dir, createdAt: "" }] }),
	);
	writeTestModel(dir, { baseUrl: "http://127.0.0.1:9/v1", apiKey: "fake", modelId: "fake" });
	const sessionManager = sdk.SessionManager.create(dir, sdk.getDefaultSessionDir(dir, dir));
	sessionManager.appendMessage({ role: "user", content: "Analyze the batch", timestamp: Date.now() });
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	const memberPrompt = vi.fn(async () => {});
	const member: SwarmMemberSession = {
		isStreaming: false,
		isIdle: true,
		messages: [],
		prompt: memberPrompt,
		abort: vi.fn(async () => {}),
		subscribe: (listener) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		getSessionStats: () => ({ tokens: { input: 0, output: 0, total: 0 } }),
	};
	const acquire = vi
		.fn<RuntimeAcquireMemberSession>()
		.mockResolvedValue({ session: member, manager: sessionManager, release: vi.fn() });
	const archive = vi.fn(async () => {});
	const manager = new EngineManager(
		dir,
		{
			onChange: vi.fn(),
			onCoordinatorEvent: vi.fn(),
			onMemberEvent: vi.fn(),
			onPost: vi.fn(),
			archiveReport: archive,
			...overrides,
		},
		acquire,
	);
	cleanups.push(() => manager.dispose());
	const internals = manager as unknown as Internals;
	// Every coordinator session the manager opens, oldest first. A turn stays open
	// until the test ends it, so the opening turn is still open when work is assigned.
	const sessions: HeldSession[] = [];
	const create = vi.spyOn(sdk, "createAgentSession").mockImplementation(async () => {
		const session = new HeldSession();
		sessions.push(session);
		return { session } as unknown as Awaited<ReturnType<typeof sdk.createAgentSession>>;
	});
	const request = intelligenceEngineSubmission({
		attemptId: "attempt",
		batchId: "batch",
		template: structuredClone(DEFAULT_INTELLIGENCE_TEMPLATE),
		items: [
			{
				ip: "1.1.1.1",
				throughSeq: 1,
				alertCount: 1,
				alerts: [
					{
						seq: 1,
						sourceId: "waf",
						sourceName: "DEVICE_ONLY https://192.0.2.90/",
						receivedAt: 1,
						event_id: "event",
						indicator: { type: "ip", value: "1.1.1.1" },
						occurred_at: "2026-11-11T10:00:00Z",
						category: "waf",
						severity: "high",
					},
				],
			},
		],
	});
	const brief = (): string => {
		const prompt = create.mock.calls.at(-1)?.[0]?.resourceLoader?.getAppendSystemPrompt();
		return Array.isArray(prompt) ? prompt.join("\n") : (prompt ?? "");
	};
	const begin = async () => {
		const pending = manager.createEngine(project, request.input, request.submission);
		await vi.waitFor(() => expect(sessions[0]?.prompts).toHaveLength(1));
		const engine = manager.findSubmittedEngine(request.submission.source, request.submission.key);
		if (!engine) throw new Error("Missing submitted engine");
		const entry = internals.live.get(engine.id);
		if (!entry) throw new Error("Missing live entry");
		return { pending, engine, entry, port: internals.coordinatorPort(entry) };
	};
	/** The coordinator the manager last opened, with `count` prompts so far. */
	const coordinatorAt = async (index: number, count: number): Promise<HeldSession> => {
		await vi.waitFor(() => expect(sessions[index]?.prompts).toHaveLength(count));
		return sessions[index];
	};
	return {
		dir,
		project,
		request,
		manager,
		internals,
		acquire,
		archive,
		create,
		sessions,
		memberPrompt,
		brief,
		begin,
		coordinatorAt,
		/** End the oldest open turn of the coordinator the manager last opened. */
		endTurn: (): void => sessions.at(-1)?.end(),
		/** Report the end of the member's turn. */
		complete: (): void => {
			for (const listener of listeners) listener({ type: "agent_settled", aborted: false } as AgentSessionEvent);
		},
		/** Run one of the tools the member was woken with, as its model would. */
		use: (wake: number, name: string, params: Record<string, unknown>) =>
			call(toolNamed(acquire.mock.calls[wake]?.[0].memberTools, name), params),
	};
}

test("a batch starts the coordinator and the member runtime, then completes through swarm_finish", async () => {
	const env = setup();
	const { pending, engine, port } = await env.begin();
	expect([engine.assignments, engine.members.map((member) => member.role)]).toEqual([[], ["coordinator"]]);
	const created = env.create.mock.calls[0]![0]!;
	const tools = created.customTools!.map((tool) => tool.name);
	expect(tools).toContain("swarm_assign");
	expect(tools).toContain("swarm_finish");
	// No technical tool reaches the coordinator, not even through the built-in set.
	expect(created.baseToolsOverride).toEqual({});
	for (const name of ["bash", "read", "edit", "write", "spawn_agent"]) expect(created.excludeTools).toContain(name);
	expect(JSON.parse(readFileSync(submissionInputPath(env.project, engine.id), "utf8"))).toEqual({ ips: ["1.1.1.1"] });
	// What the batch knows about the reporting device stays out of what the model is told.
	const coordinatorInput = JSON.stringify({
		prompts: env.sessions[0].prompts,
		system: created.resourceLoader?.getAppendSystemPrompt(),
	});
	expect(coordinatorInput).not.toContain("DEVICE_ONLY");
	expect(coordinatorInput).not.toContain("192.0.2.90");

	const added = await port.addMember({ name: "analyst", role: "executor", brief: "只读溯源 1.1.1.1" });
	if (!added.member) throw new Error(added.error);
	// Joining the team wakes the member for its brief; that turn ends, and the
	// assignment is what wakes it to work.
	await vi.waitFor(() => expect(env.memberPrompt).toHaveBeenCalledOnce());
	env.complete();
	await vi.waitFor(() => expect(env.manager.getEngine(engine.id)?.members[1]?.status).toBe("waiting"));
	const assigned = await port.assign({
		title: "IP analysis",
		objective: "Analyze 1.1.1.1",
		target: "1.1.1.1",
		owner: "analyst",
		scopeRules: "",
		criteria: [],
		requiresReview: false,
	});
	if (!assigned.assignment) throw new Error(assigned.error);
	await vi.waitFor(() => expect(env.memberPrompt).toHaveBeenCalledTimes(2));
	const options = env.acquire.mock.calls[1]![0];
	expect(options).toMatchObject({
		engineId: engine.id,
		memberId: added.member.id,
		project: { container: "test-container" },
	});
	expect(options.appendPrompt).toContain(`/work/.sentinel/engine-inputs/${engine.id}/input.json`);
	expect(options.appendPrompt).not.toContain("DEVICE_ONLY");
	expect(options.appendPrompt).not.toContain("192.0.2.90");
	// The run cannot be finished over a member that is still working.
	expect(await port.finish("premature")).toMatchObject({ ok: false });

	// The member reports from inside its own turn, then the turn ends.
	const submitted = await env.use(1, "swarm_submit_artifact", {
		assignment_id: assigned.assignment.id,
		summary: "IP report",
		conclusion: "Analysis",
	});
	expect(submitted.isError).toBe(false);
	env.complete();
	await vi.waitFor(() => expect(env.manager.getEngine(engine.id)?.members[1]?.status).toBe("waiting"));

	// The candidate wakes the coordinator, which reads it and files the report.
	env.endTurn();
	const coordinator = await env.coordinatorAt(0, 2);
	expect(coordinator.prompts[1]).toContain("【候选成果 v1】");
	env.endTurn();
	await pending;
	expect(env.manager.getEngine(engine.id)?.status).toBe("running");
	expect(env.manager.memberSessionPath(added.member.id)).toContain(".jsonl");
	expect(await port.finish("# Full report")).toEqual({ ok: true });
	expect(env.archive).toHaveBeenCalledOnce();
	expect(env.manager.getEngine(engine.id)).toMatchObject({ status: "completed", report: "# Full report" });
	await env.manager.abortEngine(engine.id);
	expect(env.manager.getEngine(engine.id)?.status).toBe("completed");
});

test("duplicate submission is idempotent while the opening coordinator turn is pending", async () => {
	const env = setup();
	const { pending, engine } = await env.begin();
	expect((await env.manager.createEngine(env.project, env.request.input, env.request.submission)).id).toBe(engine.id);
	expect(env.create).toHaveBeenCalledOnce();
	await env.manager.abortEngine(engine.id);
	env.endTurn();
	await pending;
	expect(env.manager.listEngines()).toHaveLength(1);
	expect(env.manager.getEngine(engine.id)?.status).toBe("stopped");
});

test("doctrine snapshots survive deletion and coordinator resume", async () => {
	const env = setup();
	const custom = saveDoctrine(env.dir, { name: "Snapshot", text: "Snapshot version" }).doctrine;
	if (!custom) throw new Error("Missing custom doctrine");
	env.request.input.doctrines = [custom.id];
	env.request.submission.doctrines = [custom];
	deleteDoctrine(env.dir, custom.id);
	const { pending, engine } = await env.begin();
	expect(env.brief()).toContain("Snapshot version");
	await env.manager.pauseEngine(engine.id);
	env.endTurn();
	await pending;
	const resuming = env.manager.resumeEngine(engine.id);
	await env.coordinatorAt(1, 1);
	expect(env.brief()).toContain("Snapshot version");
	env.endTurn();
	await resuming;
	const reopened = new EngineStore(join(env.dir, "engines.db"));
	try {
		expect(reopened.submission(engine.id)?.doctrines).toEqual([custom]);
	} finally {
		reopened.close();
	}
	await env.manager.abortEngine(engine.id);
});

test("environment rejection pauses the run and prevents coordinator startup", async () => {
	const env = setup({ beforeStart: async () => ({ ok: false, error: "Container unavailable" }) });
	await expect(env.manager.createEngine(env.project, env.request.input, env.request.submission)).rejects.toThrow(
		"Container unavailable",
	);
	expect(env.create).not.toHaveBeenCalled();
	expect(env.manager.findSubmittedEngine("intelligence", "attempt")).toMatchObject({
		status: "paused",
		pauseNote: expect.stringContaining("Container unavailable"),
	});
});

test("aborting during an asynchronous environment check prevents late startup", async () => {
	let finish: (result: { ok: boolean }) => void = () => {};
	const env = setup({
		beforeStart: () =>
			new Promise((resolve) => {
				finish = resolve;
			}),
	});
	const pending = env.manager.createEngine(env.project, env.request.input, env.request.submission);
	const engine = env.manager.findSubmittedEngine("intelligence", "attempt");
	if (!engine) throw new Error("Missing engine");
	await env.manager.abortEngine(engine.id);
	finish({ ok: true });
	await pending;
	expect(env.create).not.toHaveBeenCalled();
	expect(env.manager.getEngine(engine.id)?.status).toBe("stopped");
});

test("the coordinator reads the project's business models, and is told what they hold and how to assign the rest", async () => {
	// A host that hands over the records of whichever project a run runs in.
	let store: ApiModelStore;
	const modelingReadPort = vi.fn(
		(_projectId: string): ModelingReadPort => ({
			list: () => store.list({ projectId: "p" }),
			read: (id) => store.get(id),
			guide: () => "【业务建模】操作指引",
		}),
	);
	const env = setup({ modelingReadPort });
	store = new ApiModelStore(join(env.dir, "apimodels.db"));
	cleanups.push(() => store.close());
	store.start(
		{ projectId: "p", sessionId: "seed", sessionPath: null, title: "商城" },
		{ paths: { "/api/users": { get: {} } } },
	);
	const { engine, pending } = await env.begin();

	// Asked for the run's own project, and nothing else.
	expect(modelingReadPort).toHaveBeenCalledWith("p");
	const created = env.create.mock.calls[0]![0]!;
	const tools = created.customTools!;
	// It reads, and has no way to write: modeling is work, and work is assigned.
	expect(tools.map((tool) => tool.name)).toContain("api_model_read");
	for (const writer of ["api_model_submit", "source_model_submit", "api_model_done"])
		expect(tools.map((tool) => tool.name)).not.toContain(writer);
	const read = tools.find((tool) => tool.name === "api_model_read")!;
	const listed = await read.execute("call", {}, undefined, undefined, {} as never);
	expect(JSON.stringify(listed)).toContain(`- 商城 [id: ${store.list({ projectId: "p" })[0]?.id}`);
	// The brief names what exists and how to get the rest.
	const system = env.brief();
	for (const expected of [
		"业务建模（本项目的接口与业务逻辑模型）",
		"在 objective 里写明「做业务建模」",
		"本工程启动时项目已有的业务建模记录",
	])
		expect(system).toContain(expected);
	expect(system).toContain(`- 商城 [id: ${store.list({ projectId: "p" })[0]?.id}`);
	await env.manager.abortEngine(engine.id);
	env.endTurn();
	await pending;
});

test("a host without business models still gives the coordinator the read tool, and the brief says there are none", async () => {
	const env = setup();
	const { engine, pending } = await env.begin();
	const created = env.create.mock.calls[0]![0]!;
	expect(created.customTools!.map((tool) => tool.name)).toContain("api_model_read");
	expect(env.brief()).toContain("本工程启动时项目已有的业务建模记录（之后的变化用 api_model_read 查看）：\n- 暂无。");
	const read = created.customTools!.find((tool) => tool.name === "api_model_read")!;
	const listed = await read.execute("call", {}, undefined, undefined, {} as never);
	expect(JSON.stringify(listed)).toContain("本项目还没有业务建模记录");
	await env.manager.abortEngine(engine.id);
	env.endTurn();
	await pending;
});

test("security-check runs give members the persisted credentials, keep them across a pause, and complete like any other", async () => {
	let vault: CredentialStore;
	const env = setup({ credentialStore: () => vault });
	vault = new CredentialStore(env.dir);
	cleanups.push(() => vault.close());
	vault.save(env.project.id, [parseCredential({ type: "Linux", host: "192.0.2.10", password: "PRIVATE_PASSWORD" })]);
	env.request.submission.source = "security-check";
	env.request.submission.credentials = { scope: "project" };
	env.request.submission.inputInstructions = "rules 是操作员选定的检查指令";
	const { engine, pending, port } = await env.begin();
	const tools = env.create.mock.calls[0]![0]!.customTools!;
	expect(tools.map((tool) => tool.name)).toContain("credential_list");
	expect(tools.map((tool) => tool.name)).not.toContain("credential_read");
	const list = tools.find((tool) => tool.name === "credential_list")!;
	const output = await list.execute("list", {}, undefined, undefined, {} as never);
	expect(JSON.stringify(output)).toContain("192.0.2.10");
	expect(JSON.stringify(output)).not.toContain("PRIVATE_PASSWORD");
	const added = await port.addMember({ name: "checker", role: "executor", brief: "检查选定目标" });
	if (!added.member) throw new Error(added.error);
	const assigned = await port.assign({
		title: "Account check",
		objective: "Check selected target",
		target: "192.0.2.10",
		owner: "checker",
		scopeRules: "",
		criteria: [],
		requiresReview: false,
	});
	if (!assigned.assignment) throw new Error(assigned.error);
	await vi.waitFor(() => expect(env.memberPrompt).toHaveBeenCalledOnce());
	// The member may use the project's credentials, and is told the rules are the operator's.
	expect(env.acquire.mock.calls[0]![0]).toMatchObject({
		credentials: { scope: "project" },
		project: { id: env.project.id },
	});
	expect(env.acquire.mock.calls[0]![0].appendPrompt).toContain("rules 是操作员选定");
	env.endTurn();
	await pending;
	await env.manager.pauseEngine(engine.id);

	// The interrupted member continues in the same conversation, credentials included.
	const resuming = env.manager.resumeEngine(engine.id);
	await env.coordinatorAt(1, 1);
	env.endTurn();
	await resuming;
	await vi.waitFor(() => expect(env.acquire).toHaveBeenCalledTimes(2));
	expect(env.acquire.mock.calls[1]![0]).toMatchObject({
		credentials: { scope: "project" },
		memberSessionId: env.manager.getEngine(engine.id)?.members[1]?.sessionId,
		reopen: true,
	});
	expect(env.create.mock.calls.at(-1)![0]!.customTools!.map((tool) => tool.name)).toContain("credential_list");
	expect(
		(
			await env.use(1, "swarm_submit_artifact", {
				assignment_id: assigned.assignment.id,
				summary: "Account check report",
				conclusion: "No weak password in use",
			})
		).isError,
	).toBe(false);
	env.complete();
	await vi.waitFor(() => expect(env.manager.getEngine(engine.id)?.members[1]?.status).toBe("waiting"));
	await env.coordinatorAt(1, 2);
	env.endTurn();

	// A daily plan queues its next occurrence when this run finishes.
	const schedule = applyScheduleAction(
		normalizeSchedule({ timezone: "UTC", startAt: Date.now() - 1000, repeatDaily: true }, Date.now() - 2000),
		"start",
		Date.now() - 1000,
	);
	env.internals.store.setEngineSchedule(engine.id, schedule);
	const entry = env.internals.live.get(engine.id)!;
	entry.engine = env.internals.store.getEngine(engine.id)!;
	expect(await env.internals.coordinatorPort(entry).finish("# Security check report")).toEqual({ ok: true });
	// An automatic run takes the built-in template written for its kind of work.
	expect(env.archive).toHaveBeenCalledWith(
		expect.objectContaining({ id: engine.id }),
		"# Security check report",
		expect.objectContaining({ id: "builtin-threat-ip" }),
		undefined,
		1,
	);
	expect(env.manager.getEngine(engine.id)).toMatchObject({ submissionSource: "security-check", status: "completed" });
	const next = env.manager.listEngines().find((item) => item.id !== engine.id)!;
	expect(next).toMatchObject({ status: "scheduled", submissionSource: "security-check" });
	expect(env.manager.getSubmission(next.id)).toMatchObject({
		data: env.request.submission.data,
		credentials: { scope: "project" },
		doctrines: env.request.submission.doctrines,
	});
	expect(env.manager.getSubmission(next.id)?.key).not.toBe(env.request.submission.key);
});

test("a paused run's new report template is the one its resumed coordinator is briefed with", async () => {
	const env = setup();
	const templates = new ReportTemplateStore(env.dir);
	cleanups.push(() => templates.close());
	const template = templates.create("新模板", "## 换过的章节");
	const { pending, engine } = await env.begin();
	// A running coordinator already holds the template it started with.
	expect(env.brief()).toContain("工程总报告按以下模板撰写");
	expect(() => env.manager.setReportTemplate(engine.id, template.id)).toThrow("不能更换");
	await env.manager.pauseEngine(engine.id);
	env.endTurn();
	await pending;
	env.manager.setReportTemplate(engine.id, template.id);
	expect(env.manager.getEngine(engine.id)?.reportTemplate?.id).toBe(template.id);
	const resuming = env.manager.resumeEngine(engine.id);
	await env.coordinatorAt(1, 1);
	expect(env.brief()).toContain("## 换过的章节");
	env.endTurn();
	await resuming;
	await env.manager.abortEngine(engine.id);
});

test("the coordinator is given the run's read-only hub tools and writes the report from them", async () => {
	const probe = sdk.defineTool({
		name: "vuln_list",
		label: "List findings",
		description: "probe",
		parameters: Type.Object({}),
		async execute() {
			return { content: [{ type: "text", text: "" }], details: undefined };
		},
	});
	const env = setup({ coordinatorVulnTools: () => [probe] });
	const { engine, pending } = await env.begin();
	const created = env.create.mock.calls[0]![0]!;
	expect(created.customTools!.map((tool) => tool.name)).toContain("vuln_list");
	const system = env.brief();
	expect(system).toContain("先用 vuln_list 列出本工程成员提交的漏洞");
	expect(system).toContain("这两个工具只能读，不能改漏洞中枢");
	await env.manager.abortEngine(engine.id);
	env.endTurn();
	await pending;
});
