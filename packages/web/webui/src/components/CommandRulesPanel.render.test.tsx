/**
 * Render tests for 设置 → 规则模式.
 *
 * The rules say only what is dangerous, so what these pin down is the shape
 * that carries that: a row per built-in rule with its switch, level and
 * description, no per-rule handling column, a restore button that waits for a
 * switched-off rule, nothing saved before something changed, a custom rule
 * listed with how it matches, and a page that survives a console that has not
 * answered yet.
 */

import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { SentinelCommandRuleView, SentinelCommandRules, SentinelCustomCommandRule } from "../types.ts";
import { CommandRulesPanel } from "./CommandRulesPanel.tsx";

function builtin(overrides: Partial<SentinelCommandRuleView> = {}): SentinelCommandRuleView {
	return {
		id: "destroy-filesystem",
		title: "破坏文件系统",
		description: "递归删除或擦除整个系统目录",
		level: "critical",
		enabled: true,
		...overrides,
	};
}

const CUSTOM: SentinelCustomCommandRule = {
	id: "custom-1",
	title: "禁止 git push",
	match: "prefix",
	pattern: "git push",
	level: "high",
	enabled: true,
};

function render(rules: SentinelCommandRules | null): string {
	return renderToStaticMarkup(<CommandRulesPanel rules={rules} onSave={() => {}} onTest={async () => null} />);
}

/** The table rows, in order. The header and the "no rows" placeholder are not rows. */
function rows(html: string): string[] {
	return html.split('<tr class="ant-table-row').slice(1);
}

function button(html: string, label: string): string {
	return html.match(new RegExp(`<button[^>]*>(?:(?!</button>).)*${label}</span></button>`))?.[0] ?? "";
}

test("says it is loading until the console has answered", () => {
	const html = render(null);
	expect(html).toContain("正在读取规则…");
});

test("a built-in row lists rule and level, and carries no per-rule handling switch", () => {
	const html = render({
		builtin: [
			builtin(),
			builtin({ id: "persistence", title: "持久化", level: "high", enabled: false }),
			builtin({ id: "reverse-shell", title: "反弹 shell", level: "medium" }),
		],
		custom: [],
	});
	const table = rows(html);
	// The switch is the only control a row has: handling is the mode's job now.
	expect(table.map((row) => row.includes("ant-segmented"))).toEqual([false, false, false]);
	expect(table.map((row) => row.includes('aria-checked="true"'))).toEqual([true, false, true]);
	// Each rule's own level and description travel with it.
	expect(table[1]).toContain("高危");
	expect(table[1]).toContain("持久化");
	// No 命中后 column header above the rows.
	const header = html.split("<thead").at(-1)?.split("</thead>")[0] ?? "";
	expect(header).not.toContain("命中后");
});

test("nothing is saved before something changed, and restore waits for a switched-off rule", () => {
	const untouched = render({ builtin: [builtin()], custom: [CUSTOM] });
	// Stored as it ships, and nothing edited: both buttons have no work.
	expect(button(untouched, "保 存")).toContain('disabled=""');
	expect(button(untouched, "内置规则恢复默认")).toContain('disabled=""');
	// One rule switched off is not an unsaved change, but there is something to restore.
	const switchedOff = render({ builtin: [builtin({ id: "persistence", title: "持久化", enabled: false })], custom: [CUSTOM] });
	expect(button(switchedOff, "保 存")).toContain('disabled=""');
	expect(button(switchedOff, "内置规则恢复默认")).not.toContain('disabled=""');
});

test("a custom rule is listed with how it matches, and the test box is there", () => {
	const html = render({ builtin: [builtin()], custom: [CUSTOM] });
	const custom = rows(html).at(-1) ?? "";
	expect(custom).toContain("禁止 git push");
	expect(custom).toContain("开头匹配");
	expect(custom).toContain("<code>git push</code>");
	expect(html).toContain("添加规则");
	expect(html).toContain("试一条命令");
	expect(html).toContain("rules-panel__command");
});
