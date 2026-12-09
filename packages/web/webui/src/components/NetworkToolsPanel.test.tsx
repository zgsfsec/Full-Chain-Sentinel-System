/**
 * 网络工具页面的渲染冒烟测试。
 *
 * 要钉住的是两件事：没有项目时不能摆出一堆跑不了的按钮；有项目时四个测试都在，
 * 而 hosts 不再挂在这一页里——它有自己的设置页。
 */

import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { SentinelProjectInfo } from "../types.ts";
import { NetworkToolsPanel } from "./NetworkToolsPanel.tsx";

const project: SentinelProjectInfo = { id: "project-1", name: "内网渗透", cwd: "/work" };

test("without a project the page says so, instead of offering tools that cannot run", () => {
	const html = renderToStaticMarkup(<NetworkToolsPanel project={null} />);
	expect(html).toContain("请先选择项目");
	expect(html).not.toContain("运行");
});

test("with a project it offers the four tests", () => {
	const html = renderToStaticMarkup(<NetworkToolsPanel project={project} />);
	expect(html).toContain("连通性测试");
	// antd puts a space between two Chinese characters in a button label.
	expect(html).toMatch(/运\s*行/);
	for (const tool of ["ping", "curl", "traceroute", "dig"]) expect(html).toContain(tool);
});

test("hosts live on their own settings page, not here", () => {
	const html = renderToStaticMarkup(<NetworkToolsPanel project={project} />);
	expect(html).not.toContain("保存并应用");
	expect(html).not.toContain("添加一行");
});
