import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { SwarmMarkdown } from "./SwarmMarkdown.tsx";

const render = (text: string): string => renderToStaticMarkup(<SwarmMarkdown text={text} />);

test("a post's Markdown comes out formatted: bold, lists, code, tables", () => {
	const html = render("**目标**：登录面\n\n- 不改数据\n- 留证据\n\n`id=1`\n\n| 项 | 值 |\n|---|---|\n| a | 1 |");
	expect(html).toContain("<strong>目标</strong>");
	expect(html).toContain("<li>不改数据</li>");
	expect(html).toContain("<code>id=1</code>");
	expect(html).toContain("<table");
	expect(html).toContain("<td>a</td>");
	expect(html).not.toContain("**");
});

test("raw HTML in a post stays the text it is: a quoted payload is shown and never rendered", () => {
	const html = render("<script>alert(1)</script><img src=x onerror=alert(1)>");
	expect(html).not.toContain("<script>");
	expect(html).not.toContain("<img");
	expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
	expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
});

test("a link opens in a new tab, and a dangerous scheme is not turned into a link", () => {
	const html = render("[证据](https://example.test/a)\n\n[坏](javascript:alert(1))");
	expect(html).toContain('href="https://example.test/a"');
	expect(html).toContain('target="_blank"');
	expect(html).toContain('rel="noopener noreferrer"');
	expect(html).not.toContain('href="javascript:');
});
