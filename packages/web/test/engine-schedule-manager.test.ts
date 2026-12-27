/**
 * Manager-level schedule behavior, driven by the manager's own timer: the timer
 * reaches the start hook, a start missed while the process was down is not run
 * late, a restart never auto-resumes work, and canceling a waiting plan is a
 * stored state change rather than a process-memory side effect.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { type EngineHooks, EngineManager } from "../src/engine.ts";
import { normalizeSchedule } from "../src/engine-schedule.ts";
import { EngineStore } from "../src/engine-store.ts";
import type { SentinelEngineCreateInput, SentinelProjectInfo } from "../src/protocol.ts";

const START = Date.UTC(2026, 9, 21, 0, 0, 0);
const HOUR = 60 * 60_000;
const limits: SentinelEngineCreateInput["limits"] = {
	concurrency: 1,
	roundLimit: 2,
	tokenLimit: null,
	timeLimitMin: null,
	maxRetries: 1,
};

function project(dir: string): SentinelProjectInfo {
	return { id: "p-schedule", name: "计划项目", cwd: dir };
}

function input(startAt: number): SentinelEngineCreateInput {
	return {
		name: "定时工程",
		targets: "10.0.0.1",
		reportTemplateId: "builtin-pentest",
		doctrines: ["attack-defense-web"],
		presetIds: [],
		presetOptional: true,
		limits,
		gateMode: "auto",
		schedule: { timezone: "Asia/Shanghai", startAt },
	};
}

/** A manager in a fresh directory whose members can never start. */
function managerIn(dir: string, hooks: Partial<EngineHooks> = {}): EngineManager {
	return new EngineManager(
		dir,
		{
			onChange: () => {},
			onCoordinatorEvent: () => {},
			onMemberEvent: () => {},
			onPost: () => {},
			...hooks,
		},
		async () => {
			throw new Error("no session expected");
		},
	);
}

function tempDir(label: string, options: { withProject?: boolean } = {}): string {
	const dir = mkdtempSync(join(tmpdir(), `sentinel-schedule-${label}-`));
	if (options.withProject) {
		// Starting looks the project up, as it does when a member session has to be opened.
		writeFileSync(
			join(dir, "projects.json"),
			JSON.stringify({ projects: [{ ...project(dir), workDir: dir, createdAt: "" }] }),
		);
	}
	return dir;
}

afterEach(() => {
	vi.useRealTimers();
});

test("a scheduled start checks the environment and pauses when it is not ready", async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date(START));
	const dir = tempDir("manager");
	let checks = 0;
	const manager = managerIn(dir, {
		beforeStart: async () => {
			checks += 1;
			return { ok: false, error: "Docker 未就绪" };
		},
	});
	try {
		const engine = await manager.createEngine(project(dir), input(START + 1000));
		expect(engine.status).toBe("scheduled");
		expect(engine.startedAt).toBeNull();
		expect(engine.schedule?.phase).toBe("waiting_start");
		expect(engine.members.map((member) => member.role)).toEqual(["coordinator"]);

		await vi.advanceTimersByTimeAsync(1000);
		await Promise.resolve();
		const paused = manager.getEngine(engine.id);
		expect(checks).toBe(1);
		expect(paused?.status).toBe("paused");
		expect(paused?.startedAt).toBeNull();
		expect(paused?.schedule?.phase).toBe("finished");
		expect(paused?.schedule?.finishedReason).toBe("start_failed");
		expect(paused?.pauseNote).toBe("定时启动失败：Docker 未就绪");
	} finally {
		manager.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a coordinator start failure is stored as a paused scheduled-start failure", async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date(START));
	// The environment is fine, but no coordinator model is configured.
	const dir = tempDir("start-fail", { withProject: true });
	const manager = managerIn(dir, { beforeStart: async () => ({ ok: true }) });
	try {
		const engine = await manager.createEngine(project(dir), input(START + 1000));
		await vi.advanceTimersByTimeAsync(1000);
		await Promise.resolve();
		const paused = manager.getEngine(engine.id);
		expect(paused?.status).toBe("paused");
		expect(paused?.startedAt).toBeNull();
		expect(paused?.schedule?.finishedReason).toBe("start_failed");
		expect(paused?.pauseNote).toContain("定时启动失败");
		expect(paused?.pauseNote).toContain("协调者模型未配置");
	} finally {
		manager.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a rejected environment check pauses the engine instead of stranding it as scheduled", async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date(START));
	const dir = tempDir("hook-error");
	const manager = managerIn(dir, {
		beforeStart: async () => {
			throw new Error("docker probe crashed");
		},
	});
	try {
		const engine = await manager.createEngine(project(dir), input(START + 1000));
		await vi.advanceTimersByTimeAsync(1000);
		await Promise.resolve();
		const paused = manager.getEngine(engine.id);
		expect(paused?.status).toBe("paused");
		expect(paused?.schedule?.finishedReason).toBe("start_failed");
		expect(paused?.pauseNote).toContain("定时动作失败");
	} finally {
		manager.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a start missed beyond the grace window pauses instead of auto-running", async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date(START));
	const dir = tempDir("missed");
	// Seed the row the way a process that was down across the start time would
	// leave it: still scheduled, with the planned instant already past.
	const store = new EngineStore(join(dir, "engines.db"));
	const engine = store.createEngine({
		projectId: "p1",
		projectName: "项目",
		name: "错过的计划",
		targets: [{ target: "10.0.0.1" }],
		doctrines: ["attack-defense-web"],
		limits,
		gateMode: "auto",
		status: "scheduled",
		startedAt: null,
		schedule: normalizeSchedule({ timezone: "UTC", startAt: START - 11 * 60_000 }, START - 20 * 60_000),
	});
	store.close();
	let checks = 0;
	const manager = managerIn(dir, {
		beforeStart: async () => {
			checks += 1;
			return { ok: true };
		},
	});
	try {
		await vi.runOnlyPendingTimersAsync();
		await Promise.resolve();
		const paused = manager.getEngine(engine.id);
		expect(checks).toBe(0);
		expect(paused?.status).toBe("paused");
		expect(paused?.schedule?.finishedReason).toBe("missed");
		expect(paused?.pauseNote).toBe("错过定时开始时间超过 10 分钟，计划已停用；点「继续」手动启动");
	} finally {
		manager.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a restart keeps a future plan armed but pauses a run that was already active", () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date(START));
	const dir = tempDir("restart");
	const store = new EngineStore(join(dir, "engines.db"));
	const schedule = normalizeSchedule({ timezone: "UTC", startAt: START + HOUR, deadlineAt: START + 3 * HOUR }, START);
	const active = store.createEngine({
		projectId: "p1",
		projectName: "项目",
		name: "运行中的计划",
		targets: [{ target: "10.0.0.1" }],
		doctrines: ["attack-defense-web"],
		limits,
		gateMode: "auto",
		status: "running",
		startedAt: START,
		schedule,
	});
	const recon = store.createMember({ engineId: active.id, role: "executor", name: "recon", handle: "recon" });
	store.updateMember(recon.id, { status: "working", stateReason: "working" });
	const future = store.createEngine({
		projectId: "p1",
		projectName: "项目",
		name: "未来的计划",
		targets: [{ target: "10.0.0.2" }],
		doctrines: ["attack-defense-web"],
		limits,
		gateMode: "auto",
		status: "scheduled",
		startedAt: null,
		schedule: normalizeSchedule({ timezone: "UTC", startAt: START + 2 * HOUR }, START),
	});
	store.close();

	const manager = managerIn(dir);
	try {
		const paused = manager.getEngine(active.id);
		if (!paused) throw new Error("Missing engine");
		expect(paused.status).toBe("paused");
		expect(paused.pauseNote).toBe("服务重启，工程已暂停；点「继续」恢复");
		expect(paused.schedule).toMatchObject({ phase: "finished", finishedReason: "restart" });
		// The interrupted member is not restarted by itself; resuming the run hands its work back.
		expect(paused.members.find((member) => member.id === recon.id)).toMatchObject({
			status: "waiting",
			stateReason: "paused",
		});
		expect(manager.getEngine(future.id)).toMatchObject({ status: "scheduled", schedule: { phase: "waiting_start" } });
	} finally {
		manager.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a manual-start engine is stored paused without a schedule and survives a restart unstarted", async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date(START));
	const dir = tempDir("manual");
	let checks = 0;
	const { schedule: _schedule, ...base } = input(START + HOUR);
	const manager = managerIn(dir, {
		beforeStart: async () => {
			checks += 1;
			return { ok: true };
		},
	});
	try {
		const engine = await manager.createEngine(project(dir), { ...base, manualStart: true });
		expect(engine.status).toBe("paused");
		expect(engine.startedAt).toBeNull();
		expect(engine.schedule).toBeNull();
		expect(engine.pauseNote).toBe("已保存，等待手动启动");
		expect(checks).toBe(0);
	} finally {
		manager.dispose();
	}
	const reopened = managerIn(dir);
	try {
		const engine = reopened.listEngines()[0];
		expect(engine).toMatchObject({
			status: "paused",
			startedAt: null,
			schedule: null,
			pauseNote: "已保存，等待手动启动",
		});
		expect(checks).toBe(0);
	} finally {
		reopened.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a waiting plan can be edited and canceled before it starts", async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date(START));
	const dir = tempDir("edit");
	const manager = managerIn(dir);
	try {
		const engine = await manager.createEngine(project(dir), input(START + HOUR));
		manager.setSchedule(engine.id, {
			timezone: "Asia/Shanghai",
			startAt: START + 2 * HOUR,
			pauseAt: START + 3 * HOUR,
			resumeAt: START + 4 * HOUR,
			deadlineAt: START + 5 * HOUR,
		});
		const edited = manager.getEngine(engine.id);
		expect(edited?.status).toBe("scheduled");
		expect(edited?.schedule?.startAt).toBe(START + 2 * HOUR);
		expect(edited?.schedule?.pauseAt).toBe(START + 3 * HOUR);
		manager.cancelSchedule(engine.id);
		const canceled = manager.getEngine(engine.id);
		expect(canceled?.status).toBe("stopped");
		expect(canceled?.schedule?.phase).toBe("finished");
		expect(canceled?.schedule?.finishedReason).toBe("canceled");
	} finally {
		manager.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});
