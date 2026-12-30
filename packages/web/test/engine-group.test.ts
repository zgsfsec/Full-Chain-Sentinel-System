/**
 * Task groups in the Swarm engine: atomic creation, a per-group concurrency
 * cap that counts running and paused members, FIFO refill on settlement,
 * pause/resume of scheduling, stop/delete, and restart recovery.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, type Mock, test, vi } from "vitest";
import { EngineManager, type RuntimeAcquireMemberSession } from "../src/engine.ts";
import { EngineStore } from "../src/engine-store.ts";
import type {
	SentinelEngine,
	SentinelEngineCreateInput,
	SentinelEngineEvent,
	SentinelEngineGroup,
	SentinelEngineLimits,
	SentinelProjectInfo,
	SentinelSwarmPost,
} from "../src/protocol.ts";
import { createSwarmCoordinatorTools, type SwarmCoordinatorPort } from "../src/swarm-tools.ts";

const LIMITS: SentinelEngineLimits = {
	concurrency: 2,
	roundLimit: 3,
	tokenLimit: null,
	timeLimitMin: null,
	maxRetries: 0,
};

const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	vi.restoreAllMocks();
});

async function drain(): Promise<void> {
	for (let index = 0; index < 120; index += 1) await Promise.resolve();
}

function input(overrides: Partial<SentinelEngineCreateInput> = {}): SentinelEngineCreateInput {
	return {
		kind: "team",
		brief: "完成分配到的测试任务并给出结论",
		name: "任务",
		limits: LIMITS,
		gateMode: "auto",
		...overrides,
	};
}

function groupInputs(count: number, prefix = "任务"): SentinelEngineCreateInput[] {
	return Array.from({ length: count }, (_, index) =>
		input({ name: `${prefix} ${index + 1}`, brief: `${prefix} ${index + 1} 的任务说明` }),
	);
}

class FakeCoordinator {
	readonly id: string;
	readonly prompts: string[] = [];
	readonly messages: unknown[] = [];
	isIdle = true;
	isStreaming = false;
	usage = { tokens: { input: 1, output: 1, total: 2 }, cost: 0 };
	private finishers: Array<() => void> = [];

	constructor(id: string) {
		this.id = id;
	}

	subscribe(): () => void {
		return () => {};
	}

	getSessionStats() {
		return this.usage;
	}

	async prompt(text: string): Promise<void> {
		this.prompts.push(text);
		await new Promise<void>((resolve) => this.finishers.push(resolve));
	}

	finish(): void {
		this.finishers.shift()?.();
	}

	async abort(): Promise<void> {
		for (const finish of this.finishers.splice(0)) finish();
	}

	dispose(): void {}
}

interface LiveEntry {
	engine: SentinelEngine;
	coordinator?: FakeCoordinator;
	lifecycle: number;
	nudges: number;
	coordinatorPromptInFlight: boolean;
	memberPromises: Map<string, Promise<void>>;
}

interface ManagerInternals {
	store: EngineStore;
	live: Map<string, LiveEntry>;
	coordinatorPort(entry: LiveEntry): SwarmCoordinatorPort;
}

interface GroupHooks {
	onChange: Mock<(engine: SentinelEngine) => void>;
	onGroupChange: Mock<(group: SentinelEngineGroup) => void>;
	onCoordinatorEvent: Mock<(engineId: string, event: SentinelEngineEvent) => void>;
	onMemberEvent: Mock<(memberId: string, event: SentinelEngineEvent) => void>;
	onPost: Mock<(engineId: string, post: SentinelSwarmPost) => void>;
	archiveReport: Mock<
		(engine: SentinelEngine, report: string, template: unknown, fields: unknown, version: number) => Promise<void>
	>;
	beforeStart: Mock<(engine: SentinelEngine) => Promise<{ ok: boolean; error?: string }>>;
}

interface Harness {
	readonly dir: string;
	readonly project: SentinelProjectInfo;
	readonly manager: EngineManager;
	readonly internals: ManagerInternals;
	readonly hooks: GroupHooks;
	attach(engineId: string, session?: FakeCoordinator): FakeCoordinator;
	attachAll(groupId: string): void;
	createGroup(options?: {
		name?: string;
		concurrency?: number;
		inputs?: SentinelEngineCreateInput[];
		start?: "now" | "manual";
	}): SentinelEngineGroup;
	engines(groupId: string): SentinelEngine[];
	names(groupId: string): Array<[string, string]>;
	finish(engineId: string): Promise<{ text: string; isError: boolean }>;
}

function setup(options: { seedBeforeOpen?: (dir: string) => void; beforeStart?: boolean } = {}): Harness {
	const dir = mkdtempSync(join(tmpdir(), "sentinel-engine-group-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const project: SentinelProjectInfo = { id: "p1", name: "测试项目", container: "fake-container", cwd: dir };
	writeFileSync(
		join(dir, "projects.json"),
		JSON.stringify({ projects: [{ ...project, workDir: dir, createdAt: "" }] }),
	);
	options.seedBeforeOpen?.(dir);

	const hooks: GroupHooks = {
		onChange: vi.fn<(engine: SentinelEngine) => void>(),
		onGroupChange: vi.fn<(group: SentinelEngineGroup) => void>(),
		onCoordinatorEvent: vi.fn<(engineId: string, event: SentinelEngineEvent) => void>(),
		onMemberEvent: vi.fn<(memberId: string, event: SentinelEngineEvent) => void>(),
		onPost: vi.fn<(engineId: string, post: SentinelSwarmPost) => void>(),
		archiveReport: vi.fn(async () => {}),
		beforeStart: vi.fn<(engine: SentinelEngine) => Promise<{ ok: boolean; error?: string }>>(),
	};
	hooks.beforeStart.mockResolvedValue({ ok: true });

	const acquire: RuntimeAcquireMemberSession = async () => {
		throw new Error("member sessions are not used in task group tests");
	};
	const manager = new EngineManager(dir, hooks, acquire);
	cleanups.push(() => manager.dispose());
	const internals = manager as unknown as ManagerInternals;

	const attach = (engineId: string, session = new FakeCoordinator(`fake-${engineId}`)): FakeCoordinator => {
		const entry = internals.live.get(engineId);
		if (!entry) throw new Error(`Missing live engine ${engineId}`);
		entry.coordinator = session;
		return session;
	};
	const engines = (groupId: string): SentinelEngine[] => internals.store.listGroupEngines(groupId);
	const harness: Harness = {
		dir,
		project,
		manager,
		internals,
		hooks,
		attach,
		attachAll(groupId) {
			for (const engine of engines(groupId)) {
				const entry = internals.live.get(engine.id);
				if (entry && !entry.coordinator) attach(engine.id);
			}
		},
		createGroup(groupOptions = {}) {
			const group = manager.createEngineGroup(project, {
				name: groupOptions.name ?? "任务组",
				concurrency: groupOptions.concurrency ?? 2,
				inputs: groupOptions.inputs ?? groupInputs(3),
				start: groupOptions.start ?? "now",
			});
			// The dispatch loop yields at beforeStart, so coordinator sessions can be
			// attached for every member before any of them starts.
			harness.attachAll(group.id);
			return group;
		},
		engines,
		names(groupId) {
			return engines(groupId).map((engine) => [engine.name, engine.status]);
		},
		async finish(engineId) {
			const entry = internals.live.get(engineId);
			if (!entry) throw new Error(`Missing live engine ${engineId}`);
			const tools = createSwarmCoordinatorTools(internals.coordinatorPort(entry));
			await call(toolNamed(tools, "swarm_goal_set"), {
				objective: "完成测试任务",
				criteria: ["给出任务结论"],
			});
			const goal = manager.getEngine(engineId)?.goal;
			if (!goal) throw new Error("Missing goal after swarm_goal_set");
			await call(toolNamed(tools, "swarm_goal_complete"), {
				goal_id: goal.id,
				summary: "测试任务已完成",
				evidence: ["/work/evidence.md"],
				criteria: goal.criteria.map((criterion) => ({ criterion, met: true, evidence: "/work/evidence.md" })),
			});
			const result = await call(toolNamed(tools, "swarm_finish"), { report: "# 结论\n\n测试任务已完成。" });
			await drain();
			return result;
		},
	};
	return harness;
}

async function call(
	tool: ToolDefinition,
	params: Record<string, unknown>,
): Promise<{ text: string; isError: boolean }> {
	const result = await tool.execute("tool-1", params, undefined, undefined, {} as never);
	return {
		text: result.content.map((item) => (item.type === "text" ? item.text : "")).join(""),
		isError: result.isError === true,
	};
}

function toolNamed(tools: ToolDefinition[], name: string): ToolDefinition {
	const tool = tools.find((item) => item.name === name);
	if (!tool) throw new Error(`tool ${name} is not defined`);
	return tool;
}

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "sentinel-engine-group-store-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function storedEngine(store: EngineStore, name: string, groupId: string, groupSeq: number): SentinelEngine {
	return store.createEngine({
		projectId: "p1",
		projectName: "测试项目",
		name,
		groupId,
		groupSeq,
		status: "queued",
		targets: [],
		doctrines: [],
		limits: LIMITS,
		gateMode: "auto",
	});
}

describe("task groups in the store", () => {
	test("stores groups and orders member engines by group sequence", () => {
		const path = join(tempDir(), "engines.db");
		const first = new EngineStore(path);
		let firstClosed = false;
		cleanups.push(() => {
			if (!firstClosed) first.close();
		});
		const group = first.createGroup({
			projectId: "p1",
			projectName: "测试项目",
			name: "批量扫描",
			kind: "team",
			concurrency: 2,
			status: "active",
			startedAt: 1000,
		});
		const third = storedEngine(first, "任务 3", group.id, 3);
		const firstMember = storedEngine(first, "任务 1", group.id, 1);
		const second = storedEngine(first, "任务 2", group.id, 2);
		expect([third.status, third.startedAt, third.groupId, third.groupSeq]).toEqual(["queued", null, group.id, 3]);
		expect(firstMember.startedAt).toBeNull();
		expect(second.groupId).toBe(group.id);
		expect(first.listGroupEngines(group.id).map((engine) => engine.name)).toEqual(["任务 1", "任务 2", "任务 3"]);
		expect(first.listGroups("p1")).toEqual([group]);
		expect(first.listGroups("p2")).toEqual([]);

		first.setGroupStatus(group.id, "paused", "操作员暂停调度", null);
		first.setGroupStartedAt(group.id, 2000);
		first.setGroupConcurrency(group.id, 3);
		expect(first.getGroup(group.id)).toMatchObject({
			status: "paused",
			pauseNote: "操作员暂停调度",
			startedAt: 2000,
			concurrency: 3,
		});

		first.close();
		firstClosed = true;
		const reopened = new EngineStore(path);
		cleanups.push(() => reopened.close());
		expect(reopened.getGroup(group.id)).toMatchObject({
			id: group.id,
			name: "批量扫描",
			kind: "team",
			concurrency: 3,
			status: "paused",
			startedAt: 2000,
		});
		expect(reopened.listGroupEngines(group.id).map((engine) => engine.groupSeq)).toEqual([1, 2, 3]);
		reopened.deleteGroup(group.id);
		expect(reopened.getGroup(group.id)).toBeUndefined();
	});
});

describe("task group creation", () => {
	test("rejects a group that is not two or more consistent tasks", async () => {
		const h = setup();
		const valid = groupInputs(2);
		expect(() => h.manager.createEngineGroup(h.project, { name: "  ", concurrency: 1, inputs: valid })).toThrow(
			"任务组名称不能为空",
		);
		expect(() => h.manager.createEngineGroup(h.project, { name: "组", concurrency: 1, inputs: [valid[0]] })).toThrow(
			"任务组至少需要 2 个任务",
		);
		expect(() =>
			h.manager.createEngineGroup(h.project, {
				name: "组",
				concurrency: 1,
				inputs: [valid[0], input({ name: "任务 2", manualStart: false })],
			}),
		).toThrow("任务组内任务不能单独设置启动方式");
		expect(() =>
			h.manager.createEngineGroup(h.project, {
				name: "组",
				concurrency: 1,
				inputs: [valid[0], input({ name: "任务 2", schedule: { timezone: "UTC", startAt: Date.now() + 60000 } })],
			}),
		).toThrow("任务组内任务不能单独设置启动方式");
		const engagement = input({
			kind: "engagement",
			name: "工程任务",
			brief: undefined,
			targets: "10.0.0.5",
			doctrines: ["attack-defense-web"],
			reportTemplateId: "builtin-pentest",
		});
		expect(() =>
			h.manager.createEngineGroup(h.project, { name: "组", concurrency: 1, inputs: [valid[0], engagement] }),
		).toThrow("任务组内任务的类型必须一致");
		for (const concurrency of [0, 3, 1.5, Number.NaN]) {
			expect(() => h.manager.createEngineGroup(h.project, { name: "组", concurrency, inputs: valid })).toThrow(
				"任务组并发上限超出范围",
			);
		}
		expect(() =>
			h.manager.createEngineGroup(h.project, {
				name: "组",
				concurrency: 1,
				inputs: [valid[0], input({ name: "任务 2", brief: "   " })],
			}),
		).toThrow("请填写任务说明");
		expect(h.manager.listGroups()).toEqual([]);
		expect(h.manager.listEngines()).toEqual([]);
		expect(h.hooks.onGroupChange).not.toHaveBeenCalled();
	});

	test("starts members up to the concurrency cap in FIFO order", async () => {
		const h = setup();
		const group = h.createGroup({ inputs: groupInputs(5), concurrency: 2 });
		expect(group.status).toBe("active");
		expect(group.startedAt).not.toBeNull();
		expect(group.concurrency).toBe(2);
		expect(h.hooks.onGroupChange).toHaveBeenCalledWith(expect.objectContaining({ id: group.id, status: "active" }));
		await drain();
		const engines = h.engines(group.id);
		expect(engines.map((engine) => engine.groupSeq)).toEqual([1, 2, 3, 4, 5]);
		expect(engines.every((engine) => engine.groupId === group.id)).toBe(true);
		expect(h.names(group.id)).toEqual([
			["任务 1", "running"],
			["任务 2", "running"],
			["任务 3", "queued"],
			["任务 4", "queued"],
			["任务 5", "queued"],
		]);
		expect(engines[0]?.startedAt).not.toBeNull();
		expect(engines[1]?.startedAt).not.toBeNull();
		expect(engines[2]?.startedAt).toBeNull();
		expect(h.hooks.beforeStart).toHaveBeenCalledTimes(1);
	});

	test("a manually saved group waits paused until it is started", async () => {
		const h = setup();
		const group = h.createGroup({ inputs: groupInputs(3), concurrency: 2, start: "manual" });
		expect(group.status).toBe("paused");
		expect(group.startedAt).toBeNull();
		expect(group.pauseNote).toBe("已保存，等待手动启动");
		await drain();
		expect(h.names(group.id)).toEqual([
			["任务 1", "queued"],
			["任务 2", "queued"],
			["任务 3", "queued"],
		]);
		expect(h.hooks.beforeStart).not.toHaveBeenCalled();

		h.manager.resumeGroupScheduling(group.id);
		await drain();
		expect(h.manager.getGroup(group.id)).toMatchObject({
			status: "active",
			pauseNote: null,
		});
		expect(h.manager.getGroup(group.id)?.startedAt).not.toBeNull();
		expect(h.names(group.id)).toEqual([
			["任务 1", "running"],
			["任务 2", "running"],
			["任务 3", "queued"],
		]);
		expect(h.hooks.beforeStart).toHaveBeenCalledTimes(1);

		h.manager.resumeGroupScheduling(group.id);
		await drain();
		expect(h.hooks.beforeStart).toHaveBeenCalledTimes(1);
	});
});

describe("task group scheduling", () => {
	test("fills freed slots on completion and finishes after mixed completed and stopped members", async () => {
		const h = setup();
		const group = h.createGroup({ inputs: groupInputs(5), concurrency: 2 });
		await drain();
		const [one, two, three, four, five] = h.engines(group.id);
		if (!one || !two || !three || !four || !five) throw new Error("Missing group members");

		expect((await h.finish(one.id)).isError).toBe(false);
		expect(h.manager.getEngine(one.id)?.status).toBe("completed");
		expect(h.names(group.id)).toEqual([
			["任务 1", "completed"],
			["任务 2", "running"],
			["任务 3", "running"],
			["任务 4", "queued"],
			["任务 5", "queued"],
		]);
		expect(h.hooks.beforeStart).toHaveBeenCalledTimes(2);

		expect((await h.finish(two.id)).isError).toBe(false);
		expect(h.names(group.id)).toEqual([
			["任务 1", "completed"],
			["任务 2", "completed"],
			["任务 3", "running"],
			["任务 4", "running"],
			["任务 5", "queued"],
		]);

		await h.manager.abortEngine(four.id);
		await drain();
		expect(h.manager.getEngine(four.id)?.status).toBe("stopped");
		expect(h.names(group.id)).toEqual([
			["任务 1", "completed"],
			["任务 2", "completed"],
			["任务 3", "running"],
			["任务 4", "stopped"],
			["任务 5", "running"],
		]);
		expect(h.manager.getGroup(group.id)?.status).toBe("active");

		expect((await h.finish(three.id)).isError).toBe(false);
		expect(h.manager.getGroup(group.id)?.status).toBe("active");
		expect(h.manager.getEngine(five.id)?.status).toBe("running");

		await h.manager.abortEngine(five.id);
		await drain();
		const completed = h.manager.getGroup(group.id);
		expect(completed).toMatchObject({ status: "completed", pauseNote: null });
		expect(completed?.endedAt).not.toBeNull();
		expect(h.hooks.onGroupChange).toHaveBeenCalledWith(
			expect.objectContaining({ id: group.id, status: "completed" }),
		);
		expect(() => h.manager.setGroupConcurrency(group.id, 1)).toThrow("已完成或已终止的任务组不能调整并发上限");
		expect(() => h.manager.resumeGroupScheduling(group.id)).toThrow("任务组已结束，不能继续");
		await expect(h.manager.stopEngineGroup(group.id)).rejects.toThrow("已完成或已终止的任务组不能终止");

		await h.manager.deleteEngineGroup(group.id);
		expect(h.manager.listGroups()).toEqual([]);
		expect(h.manager.listEngines()).toEqual([]);
	});

	test("paused members keep their slot; lowering concurrency kills nothing and raising fills slots", async () => {
		const h = setup();
		const group = h.createGroup({ inputs: groupInputs(4), concurrency: 3 });
		await drain();
		const [one, two, three, four] = h.engines(group.id);
		if (!one || !two || !three || !four) throw new Error("Missing group members");
		expect(h.names(group.id)).toEqual([
			["任务 1", "running"],
			["任务 2", "running"],
			["任务 3", "running"],
			["任务 4", "queued"],
		]);

		await h.manager.pauseEngine(two.id);
		expect(h.names(group.id)).toEqual([
			["任务 1", "running"],
			["任务 2", "paused"],
			["任务 3", "running"],
			["任务 4", "queued"],
		]);
		expect(h.hooks.beforeStart).toHaveBeenCalledTimes(1);

		h.manager.setGroupConcurrency(group.id, 2);
		await drain();
		expect(h.manager.getGroup(group.id)?.concurrency).toBe(2);
		expect(h.names(group.id)).toEqual([
			["任务 1", "running"],
			["任务 2", "paused"],
			["任务 3", "running"],
			["任务 4", "queued"],
		]);
		expect(h.hooks.beforeStart).toHaveBeenCalledTimes(1);

		const updatesBefore = h.hooks.onGroupChange.mock.calls.length;
		h.manager.setGroupConcurrency(group.id, 2);
		expect(h.hooks.onGroupChange.mock.calls.length).toBe(updatesBefore);
		expect(() => h.manager.setGroupConcurrency(group.id, 0)).toThrow("任务组并发上限超出范围");
		expect(() => h.manager.setGroupConcurrency(group.id, 5)).toThrow("任务组并发上限超出范围");
		expect(() => h.manager.setGroupConcurrency("missing", 1)).toThrow("任务组不存在");

		h.manager.setGroupConcurrency(group.id, 4);
		await drain();
		expect(h.names(group.id)).toEqual([
			["任务 1", "running"],
			["任务 2", "paused"],
			["任务 3", "running"],
			["任务 4", "running"],
		]);
		expect(h.hooks.beforeStart).toHaveBeenCalledTimes(2);
	});

	test("pausing scheduling stops new starts while running members continue, and resuming refills", async () => {
		const h = setup();
		const group = h.createGroup({ inputs: groupInputs(4), concurrency: 2 });
		await drain();
		const [one, two, three] = h.engines(group.id);
		if (!one || !two || !three) throw new Error("Missing group members");

		h.manager.pauseGroupScheduling(group.id);
		expect(h.manager.getGroup(group.id)).toMatchObject({
			status: "paused",
			pauseNote: "操作员暂停调度",
		});
		expect(() => h.manager.pauseGroupScheduling(group.id)).toThrow("只有调度中的任务组才能暂停调度");

		expect((await h.finish(one.id)).isError).toBe(false);
		expect(h.manager.getGroup(group.id)).toMatchObject({
			status: "paused",
			pauseNote: "操作员暂停调度",
		});
		expect(h.names(group.id)).toEqual([
			["任务 1", "completed"],
			["任务 2", "running"],
			["任务 3", "queued"],
			["任务 4", "queued"],
		]);
		expect(h.hooks.beforeStart).toHaveBeenCalledTimes(1);

		h.manager.resumeGroupScheduling(group.id);
		await drain();
		expect(h.manager.getGroup(group.id)).toMatchObject({ status: "active", pauseNote: null });
		expect(h.names(group.id)).toEqual([
			["任务 1", "completed"],
			["任务 2", "running"],
			["任务 3", "running"],
			["任务 4", "queued"],
		]);
		expect(h.hooks.beforeStart).toHaveBeenCalledTimes(2);
	});

	test("a paused group completes once its last member settles", async () => {
		const h = setup();
		const group = h.createGroup({ inputs: groupInputs(2), concurrency: 2 });
		await drain();
		const [one, two] = h.engines(group.id);
		if (!one || !two) throw new Error("Missing group members");
		h.manager.pauseGroupScheduling(group.id);
		await h.manager.abortEngine(one.id);
		expect(h.manager.getGroup(group.id)?.status).toBe("paused");
		await h.manager.abortEngine(two.id);
		await drain();
		expect(h.manager.getGroup(group.id)).toMatchObject({ status: "completed", pauseNote: null });
		expect(h.manager.getGroup(group.id)?.endedAt).not.toBeNull();
		expect(() => h.manager.resumeGroupScheduling(group.id)).toThrow("任务组已结束，不能继续");
		await h.manager.deleteEngineGroup(group.id);
	});
});

describe("task group failures and controls", () => {
	test("an environment check failure pauses the group without touching the queue", async () => {
		const h = setup();
		h.hooks.beforeStart.mockResolvedValueOnce({ ok: false, error: "容器未运行" });
		const group = h.createGroup({ inputs: groupInputs(3), concurrency: 2 });
		await drain();
		expect(h.manager.getGroup(group.id)).toMatchObject({
			status: "paused",
			pauseNote: "启动前环境检查失败：容器未运行",
		});
		expect(h.names(group.id)).toEqual([
			["任务 1", "queued"],
			["任务 2", "queued"],
			["任务 3", "queued"],
		]);
		expect(h.engines(group.id).every((engine) => engine.startedAt === null)).toBe(true);
		expect(h.hooks.beforeStart).toHaveBeenCalledTimes(1);

		h.hooks.beforeStart.mockResolvedValue({ ok: true });
		h.manager.resumeGroupScheduling(group.id);
		await drain();
		expect(h.manager.getGroup(group.id)).toMatchObject({ status: "active", pauseNote: null });
		expect(h.names(group.id)).toEqual([
			["任务 1", "running"],
			["任务 2", "running"],
			["任务 3", "queued"],
		]);
		expect(h.hooks.beforeStart).toHaveBeenCalledTimes(2);
	});

	test("a member that fails to start pauses holding its slot and pauses the group", async () => {
		const h = setup();
		const group = h.manager.createEngineGroup(h.project, {
			name: "任务组",
			concurrency: 2,
			inputs: groupInputs(3),
			start: "now",
		});
		const [one, two, three] = h.engines(group.id);
		if (!one || !two || !three) throw new Error("Missing group members");
		h.attach(one.id);
		h.attach(three.id);
		await drain();
		const pausedTwo = h.manager.getEngine(two.id);
		expect(pausedTwo?.status).toBe("paused");
		expect(pausedTwo?.pauseNote).toContain("启动失败：协调者模型未配置");
		expect(pausedTwo?.startedAt).toBeNull();
		expect(h.manager.getEngine(one.id)?.status).toBe("running");
		expect(h.manager.getEngine(three.id)?.status).toBe("queued");
		const pausedGroup = h.manager.getGroup(group.id);
		expect(pausedGroup?.status).toBe("paused");
		expect(pausedGroup?.pauseNote).toContain("任务「任务 2」启动失败：协调者模型未配置");

		h.manager.resumeGroupScheduling(group.id);
		await drain();
		expect(h.manager.getGroup(group.id)?.status).toBe("active");
		expect(h.manager.getEngine(three.id)?.status).toBe("queued");
		expect(h.hooks.beforeStart).toHaveBeenCalledTimes(1);

		await h.manager.abortEngine(two.id);
		await drain();
		expect(h.manager.getEngine(two.id)?.status).toBe("stopped");
		expect(h.manager.getEngine(three.id)?.status).toBe("running");
	});

	test("stopping a group stops queued and active members, and deletion is only for settled groups", async () => {
		const h = setup();
		const group = h.createGroup({ inputs: groupInputs(4), concurrency: 2 });
		await drain();
		const [one, two, three, four] = h.engines(group.id);
		if (!one || !two || !three || !four) throw new Error("Missing group members");
		await h.manager.pauseEngine(two.id);
		await expect(h.manager.deleteEngineGroup(group.id)).rejects.toThrow("只有已终止或已完成的任务组才能删除");

		await h.manager.stopEngineGroup(group.id);
		await drain();
		const stoppedGroup = h.manager.getGroup(group.id);
		expect(stoppedGroup).toMatchObject({ status: "stopped", pauseNote: "操作员终止任务组" });
		expect(stoppedGroup?.endedAt).not.toBeNull();
		expect(h.manager.getEngine(three.id)).toMatchObject({
			status: "stopped",
			pauseNote: "任务组已终止，任务未启动",
		});
		expect(h.manager.getEngine(four.id)).toMatchObject({
			status: "stopped",
			pauseNote: "任务组已终止，任务未启动",
		});
		expect(h.manager.getEngine(one.id)?.status).toBe("stopped");
		expect(h.manager.getEngine(two.id)?.status).toBe("stopped");
		await expect(h.manager.stopEngineGroup(group.id)).rejects.toThrow("已完成或已终止的任务组不能终止");
		expect(() => h.manager.resumeGroupScheduling(group.id)).toThrow("任务组已终止，不能继续");
		expect(() => h.manager.setGroupConcurrency(group.id, 1)).toThrow("已完成或已终止的任务组不能调整并发上限");

		await h.manager.deleteEngineGroup(group.id);
		expect(h.manager.listGroups()).toEqual([]);
		expect(h.manager.listEngines()).toEqual([]);
	});

	test("members inside a group cannot be deleted or resumed on their own", async () => {
		const h = setup();
		const group = h.createGroup({ inputs: groupInputs(3), concurrency: 2, start: "manual" });
		const [one, two, three] = h.engines(group.id);
		if (!one || !two || !three) throw new Error("Missing group members");

		await expect(h.manager.deleteEngine(one.id)).rejects.toThrow("任务组内的任务不能单独删除，请在任务组中管理");
		await expect(h.manager.resumeEngine(one.id)).rejects.toThrow("任务正在任务组排队，达到并发上限后会自动启动");
		await h.manager.abortEngine(one.id);
		expect(h.manager.getEngine(one.id)).toMatchObject({ status: "stopped", pauseNote: "操作员取消排队" });
		expect(h.manager.getGroup(group.id)?.status).toBe("paused");

		h.manager.resumeGroupScheduling(group.id);
		await drain();
		expect(h.manager.getEngine(two.id)?.status).toBe("running");
		expect(h.manager.getEngine(three.id)?.status).toBe("running");
		await h.manager.pauseEngine(three.id);
		h.attach(three.id);
		// The coordinator turn stays open like a real session, so the start call
		// settles its state before the prompt and is not awaited here.
		void h.manager.resumeEngine(three.id).catch(() => {});
		await drain();
		expect(h.manager.getEngine(three.id)?.status).toBe("running");

		await h.manager.stopEngineGroup(group.id);
		await drain();
		await expect(h.manager.resumeEngine(two.id)).rejects.toThrow("任务组内已终止的任务不能单独继续");
		await expect(h.manager.deleteEngine(two.id)).rejects.toThrow("任务组内的任务不能单独删除，请在任务组中管理");
	});

	test("batch start fills free slots with selected queued members in group order", async () => {
		const h = setup();
		const group = h.createGroup({ inputs: groupInputs(4), concurrency: 2 });
		await drain();
		const [one, two, three, four] = h.engines(group.id);
		if (!one || !two || !three || !four) throw new Error("Missing group members");
		expect(h.names(group.id)).toEqual([
			["任务 1", "running"],
			["任务 2", "running"],
			["任务 3", "queued"],
			["任务 4", "queued"],
		]);

		h.manager.pauseGroupScheduling(group.id);
		await h.manager.startGroupMembers(group.id, [four.id]);
		await drain();
		expect(h.hooks.beforeStart).toHaveBeenCalledTimes(1);
		expect(h.manager.getEngine(four.id)?.status).toBe("queued");

		expect((await h.finish(one.id)).isError).toBe(false);
		await drain();
		expect(h.manager.getGroup(group.id)).toMatchObject({ status: "paused", pauseNote: "操作员暂停调度" });
		expect(h.manager.getEngine(three.id)?.status).toBe("queued");
		expect(h.manager.getEngine(four.id)?.status).toBe("queued");

		await h.manager.startGroupMembers(group.id, [four.id, three.id]);
		await drain();
		expect(h.hooks.beforeStart).toHaveBeenCalledTimes(2);
		expect(h.manager.getGroup(group.id)).toMatchObject({ status: "paused", pauseNote: "操作员暂停调度" });
		expect(h.names(group.id)).toEqual([
			["任务 1", "completed"],
			["任务 2", "running"],
			["任务 3", "running"],
			["任务 4", "queued"],
		]);

		await expect(h.manager.startGroupMembers(group.id, [])).rejects.toThrow("请选择要操作的任务");
		await expect(h.manager.startGroupMembers(group.id, ["missing"])).rejects.toThrow("选中的任务不属于该任务组");
		await expect(h.manager.startGroupMembers(group.id, [two.id])).rejects.toThrow("选中的任务中没有排队中的任务");
		await expect(h.manager.startGroupMembers("missing", [three.id])).rejects.toThrow("任务组不存在");
	});

	test("batch start pauses the group when its environment check fails", async () => {
		const h = setup();
		const group = h.createGroup({ inputs: groupInputs(3), concurrency: 1 });
		await drain();
		const [one, two, three] = h.engines(group.id);
		if (!one || !two || !three) throw new Error("Missing group members");
		h.manager.pauseGroupScheduling(group.id);
		expect((await h.finish(one.id)).isError).toBe(false);
		await drain();
		expect(h.manager.getGroup(group.id)?.status).toBe("paused");
		expect(h.names(group.id)).toEqual([
			["任务 1", "completed"],
			["任务 2", "queued"],
			["任务 3", "queued"],
		]);

		h.hooks.beforeStart.mockResolvedValueOnce({ ok: false, error: "容器未运行" });
		await expect(h.manager.startGroupMembers(group.id, [two.id])).rejects.toThrow("启动前环境检查失败：容器未运行");
		expect(h.manager.getGroup(group.id)).toMatchObject({
			status: "paused",
			pauseNote: "启动前环境检查失败：容器未运行",
		});
		expect(h.names(group.id)).toEqual([
			["任务 1", "completed"],
			["任务 2", "queued"],
			["任务 3", "queued"],
		]);
		expect(h.hooks.beforeStart).toHaveBeenCalledTimes(2);
	});

	test("batch pause keeps slots and batch resume works while scheduling is paused", async () => {
		const h = setup();
		const group = h.createGroup({ inputs: groupInputs(4), concurrency: 2 });
		await drain();
		const [one, two, three, four] = h.engines(group.id);
		if (!one || !two || !three || !four) throw new Error("Missing group members");
		h.manager.pauseGroupScheduling(group.id);

		await h.manager.pauseGroupMembers(group.id, [one.id]);
		expect(h.manager.getEngine(one.id)).toMatchObject({ status: "paused", pauseNote: "操作员暂停" });
		await h.manager.startGroupMembers(group.id, [three.id]);
		await drain();
		expect(h.manager.getEngine(three.id)?.status).toBe("queued");

		await expect(h.manager.pauseGroupMembers(group.id, [three.id])).rejects.toThrow("选中的任务中没有运行中的任务");
		await expect(h.manager.pauseGroupMembers(group.id, [])).rejects.toThrow("请选择要操作的任务");
		await expect(h.manager.pauseGroupMembers(group.id, ["missing"])).rejects.toThrow("选中的任务不属于该任务组");

		h.attach(one.id);
		const resuming = h.manager.resumeGroupMembers(group.id, [one.id, two.id]);
		await drain();
		expect(h.manager.getEngine(one.id)?.status).toBe("running");
		expect(h.manager.getEngine(two.id)?.status).toBe("running");
		expect(h.manager.getEngine(three.id)?.status).toBe("queued");
		expect(h.manager.getGroup(group.id)).toMatchObject({ status: "paused", pauseNote: "操作员暂停调度" });
		h.internals.live.get(one.id)?.coordinator?.finish();
		await resuming;

		await expect(h.manager.resumeGroupMembers(group.id, [two.id])).rejects.toThrow("选中的任务中没有已暂停的任务");
		await expect(h.manager.resumeGroupMembers(group.id, [])).rejects.toThrow("请选择要操作的任务");
		await expect(h.manager.resumeGroupMembers(group.id, ["missing"])).rejects.toThrow("选中的任务不属于该任务组");
	});

	test("batch abort frees slots, refills the queue and makes stopped members final", async () => {
		const h = setup();
		const group = h.createGroup({ inputs: groupInputs(4), concurrency: 2 });
		await drain();
		const [one, two, three, four] = h.engines(group.id);
		if (!one || !two || !three || !four) throw new Error("Missing group members");
		h.manager.pauseGroupScheduling(group.id);
		await h.manager.pauseGroupMembers(group.id, [one.id]);
		expect(h.manager.getEngine(one.id)).toMatchObject({ status: "paused", pauseNote: "操作员暂停" });
		await h.manager.startGroupMembers(group.id, [three.id]);
		await drain();
		expect(h.manager.getEngine(three.id)?.status).toBe("queued");

		h.manager.resumeGroupScheduling(group.id);
		await drain();
		expect(h.manager.getEngine(three.id)?.status).toBe("queued");

		await h.manager.abortGroupMembers(group.id, [one.id, three.id]);
		await drain();
		expect(h.names(group.id)).toEqual([
			["任务 1", "stopped"],
			["任务 2", "running"],
			["任务 3", "stopped"],
			["任务 4", "running"],
		]);
		expect(h.manager.getEngine(one.id)).toMatchObject({ status: "stopped", pauseNote: "操作员终止" });
		expect(h.manager.getEngine(three.id)).toMatchObject({ status: "stopped", pauseNote: "操作员取消排队" });
		expect(h.manager.getGroup(group.id)?.status).toBe("active");
		await expect(h.manager.resumeEngine(one.id)).rejects.toThrow("任务组内已终止的任务不能单独继续");
		await expect(h.manager.steerCoordinator(one.id, "继续")).rejects.toThrow(
			"只有已暂停、运行中或已完成的工程可以向协调者追加要求",
		);
		await expect(h.manager.resumeGroupMembers(group.id, [one.id])).rejects.toThrow("选中的任务中没有已暂停的任务");
		await expect(h.manager.abortGroupMembers(group.id, [one.id])).rejects.toThrow("选中的任务中没有可终止的任务");
		await expect(h.manager.abortGroupMembers(group.id, [])).rejects.toThrow("请选择要操作的任务");
		await expect(h.manager.abortGroupMembers(group.id, ["missing"])).rejects.toThrow("选中的任务不属于该任务组");
	});

	test("batch member actions reject manually saved and terminal task groups", async () => {
		const h = setup();
		const pending = h.createGroup({ inputs: groupInputs(2), concurrency: 1, start: "manual" });
		const [pendingOne, pendingTwo] = h.engines(pending.id);
		if (!pendingOne || !pendingTwo) throw new Error("Missing group members");
		await expect(h.manager.startGroupMembers(pending.id, [pendingOne.id])).rejects.toThrow(
			"任务组尚未启动，请先启动任务组",
		);
		await expect(h.manager.resumeGroupMembers(pending.id, [pendingOne.id])).rejects.toThrow(
			"任务组尚未启动，请先启动任务组",
		);
		await expect(h.manager.pauseGroupMembers(pending.id, [pendingOne.id])).rejects.toThrow(
			"选中的任务中没有运行中的任务",
		);
		await expect(h.manager.startGroupMembers(pending.id, [pendingTwo.id, "missing"])).rejects.toThrow(
			"选中的任务不属于该任务组",
		);

		const stopped = h.createGroup({ inputs: groupInputs(2), concurrency: 2 });
		await drain();
		const [stoppedOne, stoppedTwo] = h.engines(stopped.id);
		if (!stoppedOne || !stoppedTwo) throw new Error("Missing group members");
		await h.manager.stopEngineGroup(stopped.id);
		await expect(h.manager.startGroupMembers(stopped.id, [stoppedOne.id])).rejects.toThrow("任务组已终止，不能继续");
		await expect(h.manager.resumeGroupMembers(stopped.id, [stoppedOne.id])).rejects.toThrow("任务组已终止，不能继续");
		await expect(h.manager.abortGroupMembers(stopped.id, [stoppedOne.id])).rejects.toThrow(
			"任务组已终止，不能终止任务",
		);

		const completed = h.createGroup({ inputs: groupInputs(2), concurrency: 2 });
		await drain();
		const [completedOne, completedTwo] = h.engines(completed.id);
		if (!completedOne || !completedTwo) throw new Error("Missing group members");
		expect((await h.finish(completedOne.id)).isError).toBe(false);
		expect((await h.finish(completedTwo.id)).isError).toBe(false);
		expect(h.manager.getGroup(completed.id)?.status).toBe("completed");
		await expect(h.manager.startGroupMembers(completed.id, [completedOne.id])).rejects.toThrow(
			"任务组已结束，不能继续",
		);
		await expect(h.manager.resumeGroupMembers(completed.id, [completedOne.id])).rejects.toThrow(
			"任务组已结束，不能继续",
		);
		await expect(h.manager.abortGroupMembers(completed.id, [completedOne.id])).rejects.toThrow(
			"任务组已结束，不能终止任务",
		);
	});

	test("purgeProject removes task groups and their members", async () => {
		const h = setup();
		const group = h.createGroup({ inputs: groupInputs(2), concurrency: 1, start: "manual" });
		const standalone = await h.manager.createEngine(h.project, input({ name: "独立任务", manualStart: true }));
		expect(h.manager.listGroups()).toHaveLength(1);
		expect(h.manager.listEngines()).toHaveLength(3);
		const removed = await h.manager.purgeProject(h.project.id);
		expect(removed).toBe(3);
		expect(h.manager.listGroups()).toEqual([]);
		expect(h.manager.listEngines()).toEqual([]);
		expect(h.manager.getEngine(standalone.id)).toBeUndefined();
		expect(h.manager.getGroup(group.id)).toBeUndefined();
	});
});

describe("task group restart recovery", () => {
	test("active groups refill free slots after a restart while running members become paused", async () => {
		const h = setup();
		const group = h.createGroup({ inputs: groupInputs(3), concurrency: 2 });
		await drain();
		const [one, two, three] = h.engines(group.id);
		if (!one || !two || !three) throw new Error("Missing group members");

		// Restart with an active group that has one running member and one free slot.
		h.manager.setGroupConcurrency(group.id, 1);
		await h.finish(one.id);
		expect(h.manager.getEngine(one.id)?.status).toBe("completed");
		expect(h.manager.getEngine(two.id)?.status).toBe("running");
		expect(h.manager.getEngine(three.id)?.status).toBe("queued");
		h.internals.store.setGroupConcurrency(group.id, 2);
		h.manager.dispose();

		const hooks: GroupHooks = {
			onChange: vi.fn<(engine: SentinelEngine) => void>(),
			onGroupChange: vi.fn<(group: SentinelEngineGroup) => void>(),
			onCoordinatorEvent: vi.fn<(engineId: string, event: SentinelEngineEvent) => void>(),
			onMemberEvent: vi.fn<(memberId: string, event: SentinelEngineEvent) => void>(),
			onPost: vi.fn<(engineId: string, post: SentinelSwarmPost) => void>(),
			archiveReport: vi.fn(async () => {}),
			beforeStart: vi.fn<(engine: SentinelEngine) => Promise<{ ok: boolean; error?: string }>>(),
		};
		hooks.beforeStart.mockResolvedValue({ ok: true });
		const restarted = new EngineManager(h.dir, hooks, async () => {
			throw new Error("member sessions are not used in task group tests");
		});
		cleanups.push(() => restarted.dispose());
		const internals = restarted as unknown as ManagerInternals;
		for (const engine of restarted.listEngines()) {
			const entry = internals.live.get(engine.id);
			if (entry) entry.coordinator = new FakeCoordinator(`restarted-${engine.id}`);
		}
		await drain();

		const pausedTwo = restarted.getEngine(two.id);
		expect(pausedTwo?.status).toBe("paused");
		expect(pausedTwo?.pauseNote).toContain("服务重启");
		expect(restarted.getEngine(three.id)?.status).toBe("running");
		expect(restarted.getGroup(group.id)?.status).toBe("active");
		expect(hooks.beforeStart).toHaveBeenCalledTimes(1);
	});
});
