import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { ConnectionStatus } from "./ConnectionStatus.tsx";

test("the connection is one dot, and a lost connection is explained on hover only", () => {
	// Nothing visible but the dot; the text is what a screen reader announces.
	const online = renderToStaticMarkup(createElement(ConnectionStatus, { connected: true }));
	expect(online).toBe(
		'<span class="console-header__conn" role="status"><span class="console-dot is-on"></span><span class="console-visually-hidden">已连接</span></span>',
	);

	// What used to be a banner across the page: reconnecting, and which address to open.
	const offline = renderToStaticMarkup(createElement(ConnectionStatus, { connected: false }));
	expect(offline).toBe(
		'<span class="console-header__conn" role="status"><span class="console-dot is-reconnecting"></span><span class="console-visually-hidden">与后端连接已断开，正在自动重连… 若浏览器提示 ERR_ADDRESS_INVALID，请确认打开的是 http://127.0.0.1:端口 （0.0.0.0 不是可访问地址）。</span></span>',
	);
});
