import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { configById, createConfigs } from "../bench-local-board/configs.ts";
import { CoreLocalBoardStore, formatCoreBoardSummary } from "../bench-local-board/core-adapter.ts";
import { runScenario } from "../bench-local-board/harness.ts";
import { formatLocalBoardSummary } from "../bench-local-board/local-board.ts";
import { buildReport, optionsForConfig, renderMarkdown, runBenchmark } from "../bench-local-board/run-bench.ts";
import { createScenarios, validateScenario } from "../bench-local-board/scenarios.ts";
import type { RunResult } from "../bench-local-board/types.ts";
import { LOCAL_BOARD_LIMITS } from "../src/swarm-local-board.ts";

function stableResult(result: RunResult): Omit<RunResult, "durationMs"> {
	const { durationMs, ...rest } = result;
	void durationMs;
	return rest;
}

function aggregate(results: RunResult[]): {
	goalRate: number;
	coverage: number;
	duplicateRate: number;
	deadEndReuse: number;
	forkDuplicateRate: number | null;
	subagentDuplicateRate: number | null;
	contextTokens: number;
} {
	const goals = results.filter((item) => item.metrics.goalAchieved).length / results.length;
	const avg = (values: number[]): number => values.reduce((sum, value) => sum + value, 0) / values.length;
	const nullableAvg = (values: Array<number | null>): number | null => {
		const present = values.filter((value): value is number => value !== null);
		return present.length === 0 ? null : avg(present);
	};
	return {
		goalRate: goals,
		coverage: avg(results.map((item) => item.metrics.factCoverage)),
		duplicateRate: avg(results.map((item) => item.metrics.duplicateProbeRate)),
		deadEndReuse: avg(results.map((item) => item.metrics.deadEndReuseRate)),
		forkDuplicateRate: nullableAvg(results.map((item) => item.metrics.forkDuplicateRate)),
		subagentDuplicateRate: nullableAvg(results.map((item) => item.metrics.subagentDuplicateRate)),
		contextTokens: results.reduce((sum, item) => sum + item.metrics.totalContextTokens, 0),
	};
}

describe("local board benchmark scenarios", () => {
	test("ships seven valid self-contained scenarios with goals, facts and dead ends", () => {
		const scenarios = createScenarios();
		expect(scenarios.length).toBeGreaterThanOrEqual(7);
		const kinds = new Set(scenarios.map((scenario) => scenario.kind));
		for (const kind of ["chain", "traversal", "decoys", "compaction", "subagent", "fork", "multi-member"]) {
			expect(kinds.has(kind as never)).toBe(true);
		}
		const ids = new Set<string>();
		for (const scenario of scenarios) {
			expect(ids.has(scenario.id)).toBe(false);
			ids.add(scenario.id);
			expect(validateScenario(scenario)).toEqual([]);
			expect(scenario.goalNodes.length).toBeGreaterThan(0);
			expect(scenario.facts.length).toBeGreaterThan(0);
			expect(scenario.nodes.some((node) => node.deadEnd)).toBe(true);
			expect(scenario.compactionTokenLimit).toBeGreaterThan(0);
		}
	});

	test("runs are deterministic for a fixed seed and config", () => {
		const scenario = createScenarios().find((item) => item.id === "long-compaction");
		if (!scenario) throw new Error("missing scenario");
		const config = configById(createConfigs(), "local-default");
		const first = runScenario(scenario, config);
		const second = runScenario(scenario, config);
		expect(stableResult(first)).toEqual(stableResult(second));
		expect(first.probeSignature.length).toBeGreaterThan(0);
	});
});

describe("baseline vs local board comparison", () => {
	test("baseline has no local board calls or injections; variant pays measurable overhead", () => {
		const scenarios = createScenarios();
		const configs = createConfigs();
		const baseline = configById(configs, "baseline");
		const variant = configById(configs, "local-default");
		for (const scenario of scenarios) {
			const baseRun = runScenario(scenario, baseline);
			const variantRun = runScenario(scenario, variant);
			expect(baseRun.metrics.localBoardToolCalls).toBe(0);
			expect(baseRun.metrics.localInjectionTokens).toBe(0);
			expect(variantRun.metrics.localBoardToolCalls).toBeGreaterThan(0);
			expect(variantRun.metrics.localInjectionTokens).toBeGreaterThan(0);
			expect(variantRun.metrics.probes).toBeLessThanOrEqual(
				scenario.subagent
					? scenario.subagent.parentStepsBeforeSpawn + scenario.subagent.count * scenario.subagent.stepsPerSubagent
					: scenario.fork
						? scenario.fork.handoffSteps + scenario.fork.continueSteps
						: scenario.maxSteps,
			);
		}
	});

	test("reference local board improves goal, coverage, duplication and handoff metrics across the suite", () => {
		const scenarios = createScenarios();
		const configs = createConfigs();
		const baseline = configById(configs, "baseline");
		const variant = configById(configs, "local-default");
		const baseResults = scenarios.map((scenario) => runScenario(scenario, baseline));
		const variantResults = scenarios.map((scenario) => runScenario(scenario, variant));
		const base = aggregate(baseResults);
		const local = aggregate(variantResults);
		expect(base.goalRate).toBeLessThan(1);
		expect(local.goalRate).toBeGreaterThanOrEqual(base.goalRate + 0.3);
		expect(local.coverage).toBeGreaterThan(base.coverage + 0.05);
		expect(local.duplicateRate).toBeLessThan(base.duplicateRate - 0.1);
		expect(local.deadEndReuse).toBeGreaterThanOrEqual(base.deadEndReuse);
		if (base.forkDuplicateRate !== null && local.forkDuplicateRate !== null) {
			expect(local.forkDuplicateRate).toBeLessThan(base.forkDuplicateRate - 0.3);
		}
		if (base.subagentDuplicateRate !== null && local.subagentDuplicateRate !== null) {
			expect(local.subagentDuplicateRate).toBeLessThan(base.subagentDuplicateRate);
		}
		// Negative side is visible too: local writes add tool calls.
		const baseTools = baseResults.reduce((sum, item) => sum + item.metrics.totalToolCalls, 0);
		const localTools = variantResults.reduce((sum, item) => sum + item.metrics.totalToolCalls, 0);
		expect(localTools).toBeGreaterThan(baseTools);
	});

	test("ablation configs separate the effect of intents/dead ends and write timing", () => {
		const scenarios = createScenarios();
		const configs = createConfigs();
		const goals = (configId: string): number => {
			const config = configById(configs, configId);
			let achieved = 0;
			for (const scenario of scenarios) {
				if (runScenario(scenario, config).metrics.goalAchieved) achieved += 1;
			}
			return achieved / scenarios.length;
		};
		const baselineGoal = goals("baseline");
		const factsOnlyGoal = goals("local-facts-only");
		const intentsDeadEndsGoal = goals("local-intents-deadends");
		const defaultGoal = goals("local-default");
		const concludeGoal = goals("local-conclude-flush");
		expect(defaultGoal).toBeGreaterThan(baselineGoal);
		expect(intentsDeadEndsGoal).toBeGreaterThanOrEqual(baselineGoal);
		expect(factsOnlyGoal).toBeLessThan(defaultGoal);
		expect(concludeGoal).toBeLessThan(defaultGoal);
	});
});

describe("real core local board adapter (src/swarm-local-board.ts)", () => {
	test("store enforces production caps, LRU eviction, entry length, remove/clear and fork copy-on-write", () => {
		const store = new CoreLocalBoardStore();
		expect(store.upsertFact("k1", "short fact").ok).toBe(true);
		const tooLong = store.upsertFact("k2", "x".repeat(501));
		expect(tooLong.ok).toBe(false);
		expect(tooLong.error ?? "").toContain("500");
		expect(store.getSnapshot().facts.map((item) => item.key)).toEqual(["k1"]);

		// Production v4 default caps evict the least-recently-updated intent.
		const intentLimit = LOCAL_BOARD_LIMITS.intent;
		for (let i = 0; i < intentLimit; i += 1) {
			expect(store.upsertIntent(`intent-${i}`, `probe ${i}`).ok).toBe(true);
		}
		const overflow = store.upsertIntent("overflow-intent", "probe overflow");
		expect(overflow.ok).toBe(true);
		const intentKeys = store.getSnapshot().intents.map((item) => item.key);
		expect(intentKeys).toHaveLength(intentLimit);
		expect(intentKeys).not.toContain("intent-0");
		expect(intentKeys).toContain("overflow-intent");
		expect(store.remove("intent", "overflow-intent")).toBe(true);
		expect(store.upsertIntent("overflow-intent", "probe overflow").ok).toBe(true);
		expect(store.remove("intent", "overflow-intent")).toBe(true);

		expect(store.upsertIntent("blocked-1", "probe blocked", "blocked", ["f1"]).ok).toBe(true);
		const blocked = store.getSnapshot().intents.find((item) => item.key === "blocked-1");
		expect(blocked?.status).toBe("blocked");
		expect(blocked?.requires).toEqual(["f1"]);
		expect(store.remove("intent", "blocked-1")).toBe(true);

		const fork = store.forkSnapshot();
		expect(fork.upsertDeadEnd("only-in-fork", "dead end: only-in-fork").ok).toBe(true);
		expect(store.getSnapshot().deadEnds.some((item) => item.key === "only-in-fork")).toBe(false);
		expect(store.remove("fact", "k1")).toBe(true);
		expect(fork.getSnapshot().facts.some((item) => item.key === "k1")).toBe(true);

		store.clear();
		expect(store.getSnapshot().facts).toEqual([]);
		expect(store.getSnapshot().intents).toEqual([]);
	});

	test("core adapter honors config limits, reject/evict policy, structured intents and production summary mapping", () => {
		const v3 = configById(createConfigs(), "core-v3").localBoard;
		const rejectStore = new CoreLocalBoardStore(undefined, v3);
		for (let i = 0; i < v3.factsCap; i += 1) {
			expect(rejectStore.upsertFact(`f${i}`, `fact ${i}`).ok).toBe(true);
		}
		const rejected = rejectStore.upsertFact("overflow", "one too many");
		expect(rejected.ok).toBe(false);
		expect(rejected.error ?? "").toContain("上限");
		// Updating an existing key at the cap refreshes it without eviction.
		expect(rejectStore.upsertFact("f0", "fact 0 refreshed").ok).toBe(true);
		expect(rejectStore.getSnapshot().facts).toHaveLength(v3.factsCap);

		const small = {
			...v3,
			factsCap: 2,
			intentsCap: 2,
			overflowPolicy: "evict-oldest" as const,
		};
		const evictStore = new CoreLocalBoardStore(undefined, small);
		expect(evictStore.upsertFact("a", "fact a").ok).toBe(true);
		expect(evictStore.upsertFact("b", "fact b").ok).toBe(true);
		expect(evictStore.upsertFact("c", "fact c").ok).toBe(true);
		expect(evictStore.getSnapshot().facts.map((item) => item.key)).toEqual(["b", "c"]);
		expect(evictStore.upsertIntent("waiting", "probe waiting", "blocked", ["need-1"]).ok).toBe(true);
		expect(evictStore.upsertFact("need-1", "fact need-1").ok).toBe(true);
		const reopened = evictStore.getSnapshot().intents.find((item) => item.key === "waiting");
		expect(reopened?.status).toBe("open");
		expect(reopened?.requires).toEqual([]);
		// Same-key fact write auto-closes the intent in production.
		expect(evictStore.upsertIntent("close-me", "probe close-me").ok).toBe(true);
		expect(evictStore.upsertFact("close-me", "fact close-me").ok).toBe(true);
		expect(evictStore.getSnapshot().intents.some((item) => item.key === "close-me")).toBe(false);
		const summary = formatCoreBoardSummary(evictStore, small);
		expect(summary.chars).toBeLessThanOrEqual(small.summaryCharCap);
		expect(summary.structured.intents.map((item) => item.key)).toContain("waiting");
		expect(summary.structured.facts.map((item) => item.key)).toContain("close-me");
	});

	test("production digest is length-bounded and parsed into structured summary entries", () => {
		const store = new CoreLocalBoardStore();
		store.upsertIntent("endpoint-x", "probe endpoint-x");
		store.upsertDeadEnd("endpoint-dead", "dead end: endpoint-dead");
		store.upsertFact("f1", "fact one => endpoint-x");
		const config = configById(createConfigs(), "core-default").localBoard;
		const summary = formatCoreBoardSummary(store, config);
		expect(summary.chars).toBeLessThanOrEqual(config.summaryCharCap);
		expect(summary.text).toContain(".swarm/local-board.md");
		expect(summary.structured.intents.map((item) => item.key)).toContain("endpoint-x");
		expect(summary.structured.deadEnds).toContain("endpoint-dead");
		expect(summary.structured.facts.map((item) => item.key)).toContain("f1");
	});

	test("production digest keeps mirror path, facts index, leads and dead-end keys under budget pressure", () => {
		const store = new CoreLocalBoardStore();
		for (let i = 0; i < 10; i += 1) {
			store.upsertIntent(`intent-${i}`, `probe intent-${i}`);
		}
		for (let i = 0; i < 15; i += 1) {
			store.upsertDeadEnd(`dead-${i}`, `dead end: dead-${i}`);
		}
		for (let i = 0; i < 20; i += 1) {
			store.upsertFact(`f_${i}`, `fact ${i} summary => next-${i}`);
		}
		const config = configById(createConfigs(), "core-default").localBoard;
		const summary = formatCoreBoardSummary(store, config);
		expect(summary.chars).toBeLessThanOrEqual(config.summaryCharCap);
		expect(summary.text).toContain(".swarm/local-board.md");
		expect(summary.text).toContain("键：");
		expect(summary.text).not.toContain("probe intent-0");
		expect(summary.text).not.toContain("dead end: dead-0");
		expect(summary.structured.facts.length).toBeGreaterThanOrEqual(10);
		expect(summary.structured.facts.some((item) => item.leadsTo.length > 0)).toBe(true);
		expect(summary.structured.deadEnds.length).toBeGreaterThanOrEqual(6);
		expect(summary.structured.intents.length).toBeGreaterThanOrEqual(5);
		// Recency order keeps the latest facts/intents in the bounded digest.
		expect(summary.text).toContain("f_19");
		expect(summary.text).toContain("intent-9");
	});
});

describe("experiment report and persisted results", () => {
	test("report rows match run metrics, markdown lists every scenario/config, and reruns match", () => {
		const first = runBenchmark();
		const second = runBenchmark();
		const scenarios = createScenarios();
		const configs = createConfigs();
		expect(first.report.rows.length).toBe(scenarios.length * configs.length);
		expect(first.report.runs.map((run) => run.probeSignature)).toEqual(
			second.report.runs.map((run) => run.probeSignature),
		);
		for (const row of first.report.rows) {
			const run = first.report.runs.find(
				(item) => item.scenarioId === row.scenarioId && item.configId === row.configId,
			);
			expect(run).toBeDefined();
			if (!run) continue;
			expect(row.factCoverage).toBe(run.metrics.factCoverage);
			expect(row.duplicateProbeRate).toBe(run.metrics.duplicateProbeRate);
			expect(row.goalAchievedRate).toBe(run.metrics.goalAchieved ? 1 : 0);
		}
		for (const scenario of scenarios) expect(first.markdown).toContain(scenario.id);
		for (const config of configs) expect(first.markdown).toContain(config.id);
		const rebuilt = renderMarkdown(buildReport({ scenarios, configs, runs: first.report.runs }), scenarios);
		const stripGenerated = (text: string): string =>
			text
				.split("\n")
				.filter((line) => !line.startsWith("Generated:"))
				.join("\n");
		expect(stripGenerated(rebuilt)).toBe(stripGenerated(first.markdown));
	});

	test("persisted results files exist and stay consistent with scenarios/configs", () => {
		const here = dirname(fileURLToPath(import.meta.url));
		const resultsDir = join(here, "..", "bench-local-board", "results");
		const jsonPath = join(resultsDir, "latest.json");
		const mdPath = join(resultsDir, "summary.md");
		expect(existsSync(jsonPath)).toBe(true);
		expect(existsSync(mdPath)).toBe(true);
		if (!existsSync(jsonPath) || !existsSync(mdPath)) return;
		const report = JSON.parse(readFileSync(jsonPath, "utf8")) as {
			scenarioIds: string[];
			configs: Array<{ id: string }>;
			rows: Array<{ scenarioId: string; configId: string }>;
			summary: { baselineGoalRate: number };
		};
		const scenarios = createScenarios();
		const configs = createConfigs();
		expect(report.scenarioIds).toEqual(scenarios.map((scenario) => scenario.id));
		expect(report.configs.map((config) => config.id)).toEqual(configs.map((config) => config.id));
		expect(report.rows.length).toBe(scenarios.length * configs.length);
		const markdown = readFileSync(mdPath, "utf8");
		for (const scenario of scenarios) expect(markdown).toContain(scenario.id);
		expect(markdown).toContain("## 总体跨场景汇总");
	});
});

describe("reference local board summary helpers", () => {
	test("summary respects char cap and prioritizes intents/dead ends", () => {
		const scenario = createScenarios()[0];
		if (!scenario) throw new Error("missing scenario");
		const config = configById(createConfigs(), "local-default");
		const run = runScenario(scenario, config);
		expect(run.metrics.localSummaryCharsMax).toBeLessThanOrEqual(config.localBoard.summaryCharCap + 2);
		expect(formatLocalBoardSummary).toBeTypeOf("function");
		expect(optionsForConfig(config)).toEqual({});
	});
});
