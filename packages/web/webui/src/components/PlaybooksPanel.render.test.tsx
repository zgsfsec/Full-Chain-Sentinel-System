/**
 * Render tests for 资产与工具 → 打法库.
 *
 * A card is only as useful as the page that shows when it comes in. What these
 * pin down: a row per card with its switch and its trigger spelled out (a
 * signal by what it recognises, a keyword or regex as written, and how the
 * lines join), a shipped card without a delete and the operator's own card with
 * one, a card whose body is gone marked as such with its switch unusable, the
 * try-out box, and a page that survives a console that has not answered yet.
 */

import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { SentinelPlaybookSignal, SentinelPlaybookView } from "../types.ts";
import { PlaybooksPanel } from "./PlaybooksPanel.tsx";

const SIGNALS: SentinelPlaybookSignal[] = [
	{ name: "java-site", label: "Java 站点特征" },
	{ name: "json", label: "JSON 请求或响应" },
	{ name: "sql-error", label: "数据库报错" },
];

function card(overrides: Partial<SentinelPlaybookView> = {}): SentinelPlaybookView {
	return {
		id: "fastjson",
		name: "Fastjson 反序列化",
		when: "Java 站点，请求体或响应里出现 JSON，还没有验证过反序列化",
		tags: ["Java", "反序列化", "Fastjson"],
		match: { all: ["@java-site"], any: ["@json", "@fastjson"] },
		summary: "Fastjson 是 Java 的 JSON 库。",
		builtin: true,
		enabled: true,
		createdAt: 0,
		updatedAt: 0,
		text: "# Fastjson 反序列化\n",
		textMissing: false,
		...overrides,
	};
}

const OWN: SentinelPlaybookView = card({
	id: "sql-mysql",
	name: "SQL 注入（MySQL 报错）",
	when: "参数会进数据库查询，响应里出现数据库报错",
	tags: ["Web"],
	match: { all: ["@sql-error"], any: ["mysql", "re:^select\\b"] },
	builtin: false,
});

function render(playbooks: SentinelPlaybookView[]): string {
	return renderToStaticMarkup(
		<PlaybooksPanel data={{ playbooks, signals: SIGNALS }} onSave={async () => null} onDelete={async () => null} onTest={async () => null} />,
	);
}

/** The table rows, in order, each cut where it ends. The header and the "no rows" placeholder are not rows. */
function rows(html: string): string[] {
	return html
		.split('<tr class="ant-table-row')
		.slice(1)
		.map((row) => row.split("</tr>")[0] ?? "");
}

/** A tag with this text; which colour and style antd gave it is not the point. */
const tag = (text: string): RegExp => new RegExp(`<span class="ant-tag[^"]*">${text}</span>`);

/** Whether a row carries a button with this label. antd puts a space between two Chinese characters. */
function hasButton(row: string, first: string, second: string): boolean {
	return new RegExp(`<button[^>]*>(?:(?!</button>).)*${first} ?${second}</span></button>`).test(row);
}

test("says it is loading until the console has answered", () => {
	expect(renderToStaticMarkup(<PlaybooksPanel data={null} onSave={async () => null} onDelete={async () => null} onTest={async () => null} />)).toContain(
		"正在读取打法卡…",
	);
});

test("a shipped card is a row with its switch, its name, when it applies and its trigger as the operator reads it", () => {
	const html = render([card()]);
	const row = rows(html)[0] ?? "";
	expect(row).toContain('aria-checked="true"');
	expect(row).toContain('aria-label="启用「Fastjson 反序列化」"');
	expect(row).toContain("<strong>Fastjson 反序列化</strong>");
	expect(tag("内置").test(row)).toBe(true);
	expect(row).toContain("Java 站点，请求体或响应里出现 JSON，还没有验证过反序列化");
	// The lines that must all appear, then the ones of which one is enough, each joined by the word that says so.
	expect(row).toMatch(/Java 站点特征<\/span><\/div><div class="ant-space-item"><span[^>]*>且任一<\/span>/);
	expect(row).toMatch(/且任一<\/span><\/div><div class="ant-space-item"><span class="ant-tag[^>]*>JSON 请求或响应<\/span>/);
	expect(row).toMatch(
		/JSON 请求或响应<\/span><\/div><div class="ant-space-item"><span[^>]*>或<\/span><\/div><div class="ant-space-item"><span class="ant-tag[^>]*>@fastjson<\/span>/,
	);
});

test("a shipped card can be edited and switched, not removed", () => {
	const row = rows(render([card()]))[0] ?? "";
	expect(hasButton(row, "编", "辑")).toBe(true);
	expect(hasButton(row, "删", "除")).toBe(false);
});

test("the operator's own card says so and can be removed", () => {
	const row = rows(render([OWN]))[0] ?? "";
	expect(tag("自定义").test(row)).toBe(true);
	expect(tag("内置").test(row)).toBe(false);
	expect(hasButton(row, "编", "辑")).toBe(true);
	expect(hasButton(row, "删", "除")).toBe(true);
	// A keyword and a regex are shown as written, not as if they were signals.
	expect(row).toContain("<code>mysql</code>");
	expect(row).toContain("<code>re:^select\\b</code>");
	expect(tag("数据库报错").test(row)).toBe(true);
});

test("a trigger with lines of which one is enough does not claim they all must appear", () => {
	const row = rows(render([card({ match: { all: [], any: ["@json"] } })]))[0] ?? "";
	expect(row).toMatch(/>任一</);
	expect(row).not.toContain("且任一");
	// Two lines that must all appear are joined by 且, and nothing about either-or is said.
	const both = rows(render([card({ match: { all: ["@java-site", "@json"], any: [] } })]))[0] ?? "";
	expect(both).toMatch(/Java 站点特征<\/span><\/div><div class="ant-space-item"><span[^>]*>且<\/span>/);
	expect(both).not.toContain("任一");
});

test("a card with no trigger says it will do nothing", () => {
	const row = rows(render([card({ match: { all: [], any: [] } })]))[0] ?? "";
	expect(row).toContain("没有触发条件，这张卡不会生效");
});

test("a switched-off card shows its switch off", () => {
	const row = rows(render([card({ enabled: false })]))[0] ?? "";
	expect(row).toContain('aria-checked="false"');
});

test("a card whose body file is gone is marked, and its switch cannot be used", () => {
	const row = rows(render([card({ text: "", textMissing: true })]))[0] ?? "";
	expect(row).toContain("正文文件丢失");
	expect(row).toContain("这张卡的正文文件丢了，请重新编辑");
	expect(row).toContain("ant-switch-disabled");
	// The row is still listed with what it had, and can be edited to be repaired.
	expect(row).toContain("Fastjson 反序列化");
	expect(hasButton(row, "编", "辑")).toBe(true);
});

test("the page offers to add a card and to try a piece of text", () => {
	const html = render([card(), OWN]);
	expect(rows(html)).toHaveLength(2);
	const header = html.split("<thead").at(-1)?.split("</thead>")[0] ?? "";
	expect(header).toContain("启用");
	expect(header).toContain("打法卡");
	expect(header).toContain("触发条件");
	expect(header).toContain("操作");
	expect(html).toContain("添加打法卡");
	expect(html).toContain("试一试");
	expect(html).toContain("playbooks-panel__text");
	expect(html).toContain("不会发送提醒");
	// Nothing is asked of the console until something is typed.
	expect(html).toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*测 ?试<\/span><\/button>/);
});

test("an empty library says so and still offers to add a card", () => {
	const html = render([]);
	expect(html).toContain("还没有打法卡");
	expect(html).toContain("添加打法卡");
});
