/**
 * 系统 hosts 页面的渲染冒烟测试。
 *
 * 要钉住的是：没有项目时不摆出写不了容器的保存按钮；有项目时说清写的是容器里的
 * 文件，而不是控制台所在机器的。
 */

import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { SentinelProjectInfo } from "../types.ts";
import { ContainerHostsPanel } from "./ContainerHostsPanel.tsx";

const project: SentinelProjectInfo = { id: "project-1", name: "内网渗透", cwd: "/work" };

test("without a project the page says so, instead of offering a save that cannot apply", () => {
	const html = renderToStaticMarkup(<ContainerHostsPanel project={null} />);
	expect(html).toContain("请先选择项目");
	expect(html).not.toContain("保存并应用");
});

test("with a project it offers the hosts editor and says it is the container's file", () => {
	const html = renderToStaticMarkup(<ContainerHostsPanel project={project} />);
	expect(html).toContain("系统 hosts");
	expect(html).toContain("/etc/hosts");
	expect(html).toContain("容器");
	expect(html).toContain("保存并应用");
	expect(html).toContain("添加一行");
});
