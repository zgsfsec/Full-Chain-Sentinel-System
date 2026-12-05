/**
 * Supervision chosen while an engineering run is created.
 *
 * The wizard offers the switch before the run exists, so the setting has to
 * reach the stored row and be refused when the feature is off globally — a run
 * that looks supervised and is not is worse than one that says so.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { EngineManager } from "../src/engine.ts";
import type { SentinelEngineCreateInput, SentinelProjectInfo } from "../src/protocol.ts";
import { SUPERVISOR_DEFAULTS, writeSupervisorConfig } from "../src/supervisor-config.ts";

const START = Date.now() + 60_000;

function project(dir: string): SentinelProjectInfo {
	return { id: "p-create-supervision", name: "创建监督项目", cwd: dir };
}

function input(supervision?: SentinelEngineCreateInput["supervision"]): SentinelEngineCreateInput {
	return {
		name: "带监督的工程",
		targets: "10.0.0.1",
		reportTemplateId: "builtin-pentest",
		doctrines: ["attack-defense-web"],
		presetIds: [],
		presetOptional: true,
		limits: { concurrency: 1, roundLimit: 2, tokenLimit: null, timeLimitMin: null, maxRetries: 1 },
		gateMode: "auto",
		// Scheduled, so no commander and no environment check are needed here.
		schedule: { timezone: "Asia/Shanghai", startAt: START + 60_000 },
		supervision,
	};
}

function manager(dir: string): EngineManager {
	return new EngineManager(
		dir,
		{ onChange: () => {}, onCommanderEvent: () => {}, onTaskEvent: () => {} },
		async () => {
			throw new Error("no session expected");
		},
	);
}

test("a run created with supervision keeps the chosen mode, strategies and note", async () => {
	const dir = mkdtempSync(join(tmpdir(), "sentinel-create-supervision-"));
	const engines = manager(dir);
	try {
		const engine = await engines.createEngine(
			project(dir),
			input({
				enabled: true,
				mode: "intervene",
				delivery: "confirm",
				strategies: [{ strategy: "validation", customStrategyId: null }],
				note: "只测 10.0.0.1",
			}),
		);
		const stored = engines.getEngine(engine.id)?.supervision;
		expect(stored?.enabled).toBe(true);
		expect(stored?.mode).toBe("intervene");
		expect(stored?.delivery).toBe("confirm");
		expect(stored?.strategies).toEqual([{ strategy: "validation", customStrategyId: null }]);
		expect(stored?.note).toBe("只测 10.0.0.1");
	} finally {
		engines.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a run created without supervision, or with a switched-off value, has none", async () => {
	const dir = mkdtempSync(join(tmpdir(), "sentinel-create-supervision-off-"));
	const engines = manager(dir);
	try {
		const plain = await engines.createEngine(project(dir), input());
		expect(engines.getEngine(plain.id)?.supervision).toBeNull();

		const off = await engines.createEngine(
			project(dir),
			input({ enabled: false, mode: "intervene", delivery: "auto", strategies: [], note: "" }),
		);
		expect(engines.getEngine(off.id)?.supervision).toBeNull();
	} finally {
		engines.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("creating a supervised run is refused while supervision is off in the settings", async () => {
	const dir = mkdtempSync(join(tmpdir(), "sentinel-create-supervision-disabled-"));
	writeSupervisorConfig(dir, { ...SUPERVISOR_DEFAULTS, enabled: false });
	const engines = manager(dir);
	try {
		await expect(
			engines.createEngine(
				project(dir),
				input({
					enabled: true,
					mode: "observe",
					delivery: "confirm",
					strategies: [{ strategy: "steady", customStrategyId: null }],
					note: "",
				}),
			),
		).rejects.toThrow("监督功能已在 设置 → 模型 中关闭");
		// Nothing was stored: a refused creation must not leave a run behind.
		expect(engines.listEngines()).toEqual([]);

		// A run without supervision is still fine while the feature is off.
		const plain = await engines.createEngine(project(dir), input());
		expect(engines.getEngine(plain.id)?.supervision).toBeNull();
	} finally {
		engines.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});
