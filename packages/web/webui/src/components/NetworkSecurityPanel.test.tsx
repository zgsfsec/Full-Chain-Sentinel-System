import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { NetworkSecurityPanel } from "./NetworkSecurityPanel.tsx";

test("security settings require a project and show the containment and migration behavior", () => {
	const html = renderToStaticMarkup(<NetworkSecurityPanel project={null} />);
	expect(html).toContain("请先选择项目");
	expect(html).toContain("禁止内网连接");
	expect(html).toContain("保存并立即应用");
	expect(html).toContain("/work 保留");
	expect(html).toContain("Linux 容器");
	expect(html.match(/<input[^>]*type="checkbox"[^>]*>/)?.[0]).toContain("disabled");
});
