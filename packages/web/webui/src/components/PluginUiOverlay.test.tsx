import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { SentinelPluginView } from "../types.ts";
import { PluginUiOverlay, type PluginUiContext } from "./PluginUiOverlay.tsx";

const plugin = {
	hostId: "h",
	hostName: "预览主机",
	hostLocal: true,
	manifest: {
		id: "p",
		name: "演示插件",
		version: "1.0.0",
		author: "demo",
		ui: { entry: "/ui/index.html", title: "演示插件", protocol: 1, sidebar: { label: "演示插件", icon: "/ui/icon.svg" } },
	},
} as unknown as SentinelPluginView;

const context: PluginUiContext = {
	plugin: { id: "p", name: "演示插件", version: "1.0.0", author: "demo" },
	host: { id: "h", name: "预览主机" },
	project: null,
	tools: [],
	configKeys: [],
};

test("the page variant fills the content area and keeps the iframe sandbox", () => {
	const html = renderToStaticMarkup(
		<PluginUiOverlay
			variant="page"
			plugin={plugin}
			nonce="n1"
			token="t"
			context={context}
			onCall={async () => ({ ok: true, result: null })}
			onClose={() => {}}
		/>,
	);
	expect(html).toContain("plugui-page");
	expect(html).toContain('sandbox="allow-scripts"');
	expect(html).not.toContain("allow-same-origin");
});
