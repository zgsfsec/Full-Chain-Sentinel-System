import { expect, test } from "vitest";
import {
	accordionOpenKeys,
	LOCAL_DISABLED_PAGES,
	NAV_GROUPS,
	navigationOpenKeys,
	SETTINGS_CHILDREN,
} from "./navigation.tsx";

test("each page reveals its group when navigation happens outside the menu", () => {
	for (const group of NAV_GROUPS) {
		for (const entry of group.items) {
			expect(navigationOpenKeys(entry.page)[0]).toBe(group.group);
		}
	}
	for (const entry of SETTINGS_CHILDREN) {
		expect(navigationOpenKeys(entry.page)).toEqual(["系统", "settings"]);
	}
	expect(navigationOpenKeys("plugin:example")).toEqual(["资产与工具"]);
});

test("opening another group closes the previous group and its nested settings", () => {
	expect(accordionOpenKeys(["工作台", "资产与工具"], ["工作台"])).toEqual(["资产与工具"]);
	expect(accordionOpenKeys(["系统", "settings", "执行与审计"], ["系统", "settings"])).toEqual(["执行与审计"]);
	expect(accordionOpenKeys(["资产与工具", "系统"], ["资产与工具"])).toEqual(["系统"]);
});

test("settings expand inside the system group and all groups can be closed", () => {
	expect(accordionOpenKeys(["系统", "settings"], ["系统"])).toEqual(["系统", "settings"]);
	expect(accordionOpenKeys(["系统"], ["系统", "settings"])).toEqual(["系统"]);
	expect(accordionOpenKeys(["settings"], ["系统", "settings"])).toEqual([]);
	expect(accordionOpenKeys([], ["工作台"])).toEqual([]);
});

test("the playbook library sits with the tools and opens that group, not settings", () => {
	const tools = NAV_GROUPS.find((group) => group.group === "资产与工具");
	expect(tools?.items.map((entry) => entry.page)).toContain("playbooks");
	// Not a settings child: opening it reveals that group alone.
	expect(navigationOpenKeys("playbooks")).toEqual(["资产与工具"]);
});

test("the local executor disables project-scoped container and code monitoring pages", () => {
	expect(LOCAL_DISABLED_PAGES.has("codeintel")).toBe(true);
	expect(LOCAL_DISABLED_PAGES.has("pocs")).toBe(true);
	expect(LOCAL_DISABLED_PAGES.has("proxies")).toBe(true);
});
