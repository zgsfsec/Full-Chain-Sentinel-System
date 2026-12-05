/**
 * The engineering supervision panel is the only surface for a run's supervision.
 * These static assertions pin what an operator must always see: the switch, the
 * cross-task findings, the duplicate work, the advice with its send/ignore
 * actions, and the hourly budget.
 */

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import type { SentinelEngineSupervisionView } from "../types.ts";
import { EngineSupervisionPanel } from "./EngineSupervisionPanel.tsx";

function view(overrides: Partial<SentinelEngineSupervisionView> = {}): SentinelEngineSupervisionView {
	return {
		engineId: "e1",
		enabled: true,
		mode: "intervene",
		delivery: "confirm",
		strategies: [{ strategy: "steady", customStrategyId: null }],
		note: "只测 10.0.0.5",
		status: "idle",
		running: false,
		lastAnalysisAt: 5,
		analysisCount: 2,
		usage: { input: 10, output: 5, total: 15 },
		state: {
			progress: "looping",
			summary: "两个任务在测同一个接口",
			findings: ["任务 1 和任务 2 都在打 /api/user"],
			duplicateWork: ["重复测试 /api/user 的 SQLi"],
			nextActions: ["先让任务 1 收敛，再派发验证任务"],
		},
		advice: [],
		lastError: null,
		budget: { used: 2, limit: 6 },
		model: { entryId: "m1", entryName: "监督模型", modelId: "supervisor-model", followedMain: false },
		...overrides,
	};
}

function render(current: SentinelEngineSupervisionView | null): string {
	return renderToStaticMarkup(
		<EngineSupervisionPanel
			engineId="e1"
			view={current}
			defaultStrategies={[{ strategy: "steady", customStrategyId: null }]}
			tasks={[
				{
					id: "t1",
					engineId: "e1",
					title: "Web 面侦察",
					objective: "找入口",
					target: "10.0.0.5",
					workspace: "/work/tasks/t1",
					status: "running",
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
				},
			]}
			onSend={() => {}}
		/>,
	);
}

describe("EngineSupervisionPanel", () => {
	test("without a view the panel shows the switch and one explanation", () => {
		const html = render(null);
		expect(html).toContain("开启工程监督");
		expect(html).toContain("每个 worker 会话都被任务级监督");
		// Nothing else: without a run there is nothing to show.
		expect(html).not.toContain("立即分析");
		expect(html).not.toContain("重复劳动");
	});

	test("the live view shows the progress, the findings and the duplicate work", () => {
		const html = render(view());
		expect(html).toContain("循环");
		expect(html).toContain("两个任务在测同一个接口");
		expect(html).toContain("任务 1 和任务 2 都在打 /api/user");
		expect(html).toContain("重复测试 /api/user 的 SQLi");
		expect(html).toContain("先让任务 1 收敛，再派发验证任务");
		expect(html).toContain("已用 2 / 6 次");
		expect(html).toContain("立即分析");
	});

	test("a pending advice offers sending and ignoring it", () => {
		const html = render(
			view({
				advice: [
					{
						id: "adv1",
						engineId: "e1",
						at: 7,
						target: "task",
						taskId: "t1",
						kind: "duplicate",
						text: "不要重复测试 /api/user",
						status: "pending",
						sentAt: null,
					},
				],
			}),
		);
		expect(html).toContain("任务");
		expect(html).toContain("重复劳动");
		expect(html).toContain("不要重复测试 /api/user");
		// antd may put a space between the two characters of a CJK label.
		expect(html).toMatch(/发\s*送/);
		expect(html).toMatch(/忽\s*略/);
		// The advice names the task it is about.
		expect(html).toContain("Web 面侦察");
	});

	test("a sent advice has no actions left", () => {
		const html = render(
			view({
				advice: [
					{
						id: "adv1",
						engineId: "e1",
						at: 7,
						target: "commander",
						taskId: null,
						kind: "off-track",
						text: "换一条路",
						status: "sent",
						sentAt: 8,
					},
				],
			}),
		);
		expect(html).toContain("指挥官");
		expect(html).toContain("偏离目标");
		expect(html).toContain("已发送");
		expect(html).not.toMatch(/忽\s*略/);
	});

	test("the last error is shown and the three modes are offered", () => {
		const html = render(view({ lastError: "监督模型超时", running: true, status: "error" }));
		expect(html).toContain("监督模型超时");
		expect(html).toContain("观察");
		expect(html).toContain("介入 · 自动");
		expect(html).toContain("介入 · 确认");
	});
});
