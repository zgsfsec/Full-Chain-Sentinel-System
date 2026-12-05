/**
 * The supervision settings the create wizard offers.
 *
 * What is pinned: the switch is the only thing shown while it is off, turning it
 * on reveals the three ways to act with the strategy list, and the switch is
 * unavailable while the feature is off in the settings.
 */

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { EngineSupervisionFields, type EngineSupervisionDraft } from "./EngineSupervisionFields.tsx";

const OFF: EngineSupervisionDraft = {
	enabled: false,
	mode: "auto",
	strategies: [{ strategy: "steady", customStrategyId: null }],
	note: "",
};

function render(value: EngineSupervisionDraft, available = true): string {
	return renderToStaticMarkup(
		<EngineSupervisionFields value={value} available={available} onChange={() => {}} />,
	);
}

describe("EngineSupervisionFields", () => {
	test("while it is off, only the switch and its label are shown", () => {
		const html = render(OFF);
		expect(html).toContain("开启工程监督");
		// No mode, no strategies, no note: nothing to fill in before it is on.
		expect(html).not.toContain("介入 · 自动");
		expect(html).not.toContain("监督策略");
		expect(html).not.toContain("补充说明");
	});

	test("turning it on shows the three modes, the strategies and the note", () => {
		const html = render({
			...OFF,
			enabled: true,
			mode: "confirm",
			strategies: [
				{ strategy: "steady", customStrategyId: null },
				{ strategy: "validation", customStrategyId: null },
			],
			note: "只测 10.0.0.5",
		});
		expect(html).toContain("观察");
		expect(html).toContain("介入 · 自动");
		expect(html).toContain("介入 · 确认");
		expect(html).toContain("监督策略");
		expect(html).toContain("稳健交付");
		expect(html).toContain("漏洞验证");
		expect(html).toContain("只测 10.0.0.5");
		expect(html).toContain("创建后可在工程页随时修改");
	});

	test("the feature being off in the settings says so instead of offering a dead switch", () => {
		const html = render(OFF, false);
		expect(html).toContain("监督功能已在 设置 → 模型 中关闭");
		expect(html).toMatch(/disabled/);
	});
});
