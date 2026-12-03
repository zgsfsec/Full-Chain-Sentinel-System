import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { PasswordlessForm, SecurityPanel } from "./SecurityPanel.tsx";

/** A 43-character string, the shape the page generates. */
const TOKEN = "QCbkqvBzHl3tewnR9o1ncqjILhhhr9hV9s3u_Wd7CUE";
/** What both the string and the link show in place of a secret: its last four characters. */
const TAIL = `${"•".repeat(12)}${TOKEN.slice(-4)}`;

/**
 * Rendered on the server, the page is in its first state, and no effect has
 * run: the section switch shows 修改密码, and nothing of the entry is on
 * screen. That is the state worth pinning down — the entry is off until the
 * administrator switches it on, and nothing about it is rendered by default.
 */
test("the security page opens on the password sub-page, behind a two-way section switch", () => {
	const html = renderToStaticMarkup(<SecurityPanel username="operator" />);
	// The switch offers both sub-pages, and opens on the password one…
	expect(html).toContain('role="tablist"');
	expect(html).toContain('title="修改密码"');
	expect(html).toContain('title="免密登录"');
	expect(html).toMatch(/ant-segmented-item-selected[^>]*><input[^>]*><div[^>]*title="修改密码"/);
	// …and the password form is the one on screen.
	expect(html).toContain("security-current-password");
	expect(html).toContain("当前登录：operator");
	expect(html).toContain("密码只以哈希存在本机");
	// The password page warns that its change reaches the entry page too.
	expect(html).toContain("修改密码后，免密登录链接同时失效");
	// No string, no link, no copy button.
	for (const absent of ["security-entry-token", "security-entry-url", "/auth/auto/", "复制链接"]) {
		expect(html, absent).not.toContain(absent);
	}
});

test("the entry page keeps the string and the link masked until revealed", () => {
	const html = renderToStaticMarkup(<PasswordlessForm entry={{ enabled: true, token: TOKEN }} />);
	// The link keeps its origin and path readable; only the string is hidden.
	// There is no window in this renderer, so the origin is left out.
	expect(html).toContain(`value="/auth/auto/${TAIL}"`);
	expect(html).toContain(`value="${TAIL}"`);
	// Everything of the string but its last four characters is off the page.
	expect(html).not.toContain(TOKEN.slice(0, -4));
	expect(html).toContain("这是当前生效的链接。");
	expect(html).toContain("复制链接");
	// And the page says where the string is kept, which is not where the password is.
	expect(html).toContain("免密字符串原样保存在服务端的 auth.json 中");
});

test("with the entry off, the page has no string and no link to leak", () => {
	const html = renderToStaticMarkup(<PasswordlessForm entry={{ enabled: false, token: null }} />);
	expect(html).toContain('aria-checked="false"');
	expect(html).toContain("security-entry-current");
	for (const absent of ["security-entry-token", "security-entry-url", "/auth/auto/", TAIL]) {
		expect(html, absent).not.toContain(absent);
	}
});
