/**
 * Guards on the manager's public surface. An id that names nothing is answered
 * with a reason: it is never written as a row, and a synchronous setter throws
 * where its caller already expects a throw.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { EngineManager } from "../src/engine.ts";
import { removeProviderModelConfig, writeCommanderModelConfig } from "../src/model-config.ts";
import { readStoredModelLibrary, setLibraryRole } from "../src/model-library.ts";
import { writeTestModel } from "./model-fixtures.ts";

let dir: string;
let manager: EngineManager;

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "sentinel-engine-guards-"));
	// The acquire callback is never reached: nothing below starts a member.
	manager = new EngineManager(
		dir,
		{
			onChange: () => {},
			onCoordinatorEvent: () => {},
			onMemberEvent: () => {},
			onPost: () => {},
		},
		async () => {
			throw new Error("no session expected in this test");
		},
	);
});

afterAll(() => {
	manager.dispose();
	rmSync(dir, { recursive: true, force: true });
});

test("a lifecycle call on an unknown run rejects with a reason and stores nothing", async () => {
	for (const call of [
		() => manager.abortEngine("engine-does-not-exist"),
		() => manager.pauseEngine("engine-does-not-exist"),
		() => manager.resumeEngine("engine-does-not-exist"),
		() => manager.steerCoordinator("engine-does-not-exist", "继续"),
		() => manager.deleteEngine("engine-does-not-exist"),
	]) {
		await expect(call()).rejects.toThrow("工程不存在");
	}
	expect(manager.listEngines()).toEqual([]);
});

test("synchronous setters refuse an unknown run instead of writing a row for it", () => {
	expect(() => manager.setGateMode("engine-does-not-exist", "ai")).toThrow(/不存在/);
	expect(() => manager.setPresets("engine-does-not-exist", [])).toThrow(/不存在/);
	expect(() => manager.setPresetOptional("engine-does-not-exist", true)).toThrow(/不存在/);
	expect(() => manager.setReportTemplate("engine-does-not-exist", "builtin-pentest")).toThrow(/不存在/);
	expect(() => manager.cancelSchedule("engine-does-not-exist")).toThrow(/不存在/);
	expect(manager.listEngines()).toEqual([]);
});

test("judgeAvailable follows the 守门模型 role, so the AI gate is offered only when one resolves", () => {
	expect(manager.judgeAvailable()).toBe(false);
	writeTestModel(dir, { baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", modelId: "judge" }, "judge");
	expect(manager.judgeAvailable()).toBe(true);
	// 跟随主模型 is an explicit choice now, not a fallback: it still resolves while
	// 主模型 does, and the coordinator slot plays no part in the judge chain.
	setLibraryRole(dir, "judge", "follow-main");
	writeCommanderModelConfig(dir, { baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", modelId: "commander" });
	expect(manager.judgeAvailable()).toBe(true);
	// Remove the main entry's provider and nothing is left to resolve.
	const mainId = readStoredModelLibrary(dir)?.roles.main?.id ?? "";
	removeProviderModelConfig(dir, mainId);
	expect(manager.judgeAvailable()).toBe(false);
});
