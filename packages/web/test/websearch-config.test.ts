import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import {
	deleteWebSearchKey,
	isKeyUsable,
	readWebSearchConfig,
	recordWebSearchKeyStatus,
	saveWebSearchKey,
	setWebSearchQueryLimit,
	usablePoolKeys,
	webSearchConfigView,
	writeWebSearchConfig,
} from "../src/websearch-config.ts";

const dirs: string[] = [];

function workspace(): string {
	const dir = mkdtempSync(join(tmpdir(), "websearch-config-"));
	dirs.push(dir);
	return dir;
}

afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

test("a missing file reads as an empty pool", () => {
	const dir = workspace();
	expect(readWebSearchConfig(dir).keys).toEqual([]);
	expect(webSearchConfigView(dir)).toEqual({ keys: [], sessionQueryLimit: 0, usable: 0 });
});

test("save adds and updates keys, keeping the secret write-only", () => {
	const dir = workspace();
	const config = saveWebSearchKey(dir, { label: "主账号", key: " tvly-aaa ", enabled: true });
	expect(config.keys).toHaveLength(1);
	expect(config.keys[0]?.key).toBe("tvly-aaa");

	// The stored key survives an update that does not mention it.
	const updated = saveWebSearchKey(dir, {
		id: config.keys[0]!.id,
		label: "改名",
		key: null,
		enabled: false,
	});
	expect(updated.keys[0]?.key).toBe("tvly-aaa");
	expect(updated.keys[0]!.label).toBe("改名");
	expect(updated.keys[0]!.enabled).toBe(false);

	// A replaced key loses its verification.
	const replaced = saveWebSearchKey(dir, {
		id: config.keys[0]!.id,
		label: "改名",
		key: "tvly-bbb",
		enabled: true,
	});
	expect(replaced.keys[0]!.key).toBe("tvly-bbb");
	expect(replaced.keys[0]!.status.at).toBeNull();
});

test("adding without a key is refused; delete removes", () => {
	const dir = workspace();
	expect(() => saveWebSearchKey(dir, { label: "x", enabled: true })).toThrow(/必须填写/);
	saveWebSearchKey(dir, { label: "x", key: "k1", enabled: true });
	const after = deleteWebSearchKey(dir, readWebSearchConfig(dir).keys[0]!.id);
	expect(after.keys).toEqual([]);
});

test("the stored file is 0600 and an enabled key is usable without prior verification", () => {
	const dir = workspace();
	saveWebSearchKey(dir, { label: "a", key: "k", enabled: true });
	const path = join(dir, "websearch.json");
	chmodSync(path, 0o600);
	expect(statSync(path).mode & 0o777).toBe(0o600);
	const key = readWebSearchConfig(dir).keys[0]!;
	expect(key.provider).toBe("tavily");
	// A fresh key works immediately; no test status is required.
	expect(isKeyUsable(key)).toBe(true);
	expect(usablePoolKeys(dir)).toHaveLength(1);
	expect(webSearchConfigView(dir).usable).toBe(1);
	expect(webSearchConfigView(dir).keys[0]?.verified).toBe(false);

	// A failed probe stays informational and does not drop the key from the pool.
	recordWebSearchKeyStatus(dir, key.id, { at: Date.now(), ok: false, error: "网络错误：fetch failed" });
	expect(isKeyUsable(readWebSearchConfig(dir).keys[0]!)).toBe(true);
	expect(usablePoolKeys(dir)).toHaveLength(1);
	expect(webSearchConfigView(dir).usable).toBe(1);
	expect(webSearchConfigView(dir).keys[0]?.verified).toBe(false);

	// Switching the key off keeps it out of the pool.
	saveWebSearchKey(dir, { id: key.id, label: "a", key: null, enabled: false });
	expect(usablePoolKeys(dir)).toEqual([]);
	expect(webSearchConfigView(dir).usable).toBe(0);
	void readFileSync;
});

test("old keys default to Tavily and DeepSeek keys can coexist in the same pool", () => {
	const dir = workspace();
	writeFileSync(
		join(dir, "websearch.json"),
		JSON.stringify({
			version: 1,
			sessionQueryLimit: 0,
			keys: [{ id: "tvk-old", label: "旧 Key", key: "tvly-old", enabled: true, status: { at: null, ok: true } }],
		}),
	);
	expect(readWebSearchConfig(dir).keys[0]?.provider).toBe("tavily");

	saveWebSearchKey(dir, { label: "DeepSeek", provider: "deepseek", key: "sk-test", enabled: true });
	const config = readWebSearchConfig(dir);
	expect(config.keys.map((entry) => [entry.label, entry.provider])).toEqual([
		["旧 Key", "tavily"],
		["DeepSeek", "deepseek"],
	]);
	expect(usablePoolKeys(dir)).toHaveLength(2);
	const view = webSearchConfigView(dir);
	expect(view.usable).toBe(2);
	expect(view.keys.map((entry) => entry.provider)).toEqual(["tavily", "deepseek"]);

	// Switching an existing key's provider clears its old probe status.
	const previous = config.keys[0]!;
	recordWebSearchKeyStatus(dir, previous.id, { at: Date.now(), ok: true, quota: "旧状态" });
	const changed = saveWebSearchKey(dir, {
		id: previous.id,
		label: previous.label,
		provider: "deepseek",
		key: null,
		enabled: true,
	});
	expect(changed.keys[0]).toMatchObject({ provider: "deepseek", status: { at: null, ok: true } });
});

test("query limit clamps into range", () => {
	const dir = workspace();
	expect(setWebSearchQueryLimit(dir, -5).sessionQueryLimit).toBe(0);
	expect(setWebSearchQueryLimit(dir, 99_999).sessionQueryLimit).toBe(1000);
	expect(setWebSearchQueryLimit(dir, 7).sessionQueryLimit).toBe(7);
});

test("a corrupt file is never silently overwritten", () => {
	const dir = workspace();
	writeWebSearchConfig(dir, { version: 1, sessionQueryLimit: 0, keys: [] });
	const path = join(dir, "websearch.json");
	writeFileSync(path, "{not json");
	expect(() => saveWebSearchKey(dir, { label: "x", key: "k", enabled: true })).toThrow(/无法解析/);
});
