/**
 * The web-search settings page's pure helpers.
 *
 * A key only needs to be enabled and present to join the pool; the probe status
 * is informational and must not change the row's state.
 */

import { expect, test } from "vitest";
import type { SentinelWebSearchKeyView } from "../types.ts";
import { webSearchKeyState } from "./WebSearchPanel.tsx";

function view(overrides: Partial<SentinelWebSearchKeyView> = {}): SentinelWebSearchKeyView {
	return {
		id: "tvk-1",
		label: "主账号",
		provider: "tavily",
		enabled: false,
		hasKey: false,
		verified: false,
		status: { at: null, ok: true },
		...overrides,
	};
}

test("webSearchKeyState mounts any enabled keyed key without waiting for a successful test", () => {
	expect(webSearchKeyState(view())).toBe("disabled");
	expect(webSearchKeyState(view({ enabled: true }))).toBe("unkeyed");
	expect(webSearchKeyState(view({ enabled: true, hasKey: true }))).toBe("mounted");
	// A failed probe stays informational and does not unmount the key.
	expect(
		webSearchKeyState(
			view({
				enabled: true,
				hasKey: true,
				verified: false,
				status: { at: 1, ok: false, error: "网络错误：fetch failed" },
			}),
		),
	).toBe("mounted");
	// Switching the key off still unmounts it.
	expect(webSearchKeyState(view({ enabled: false, hasKey: true, verified: true }))).toBe("disabled");
});
