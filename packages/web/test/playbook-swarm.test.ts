import { afterEach, expect, test, vi } from "vitest";
import {
	buildAvailablePlaybooksIndex,
	buildSwarmPlaybookIndex,
	DEFAULT_SWARM_PLAYBOOK_CUE_TOOLS,
	DEFAULT_SWARM_PLAYBOOK_MAX_CARDS,
	DEFAULT_SWARM_PLAYBOOK_MAX_CHARS,
	fitPlaybookCueMessage,
	formatAvailablePlaybooksPrompt,
	formatPlaybookCheckpointIndex,
	formatPlaybookCueMessage,
	formatSwarmPlaybookIndexPrompt,
	formatWakePlaybooksPrompt,
	indexedPlaybookIds,
	isSwarmPlaybookMetaTool,
	playbookCardIdsSignature,
	playbookCardsSignature,
	playbookCueHintKey,
	playbookReadFactKey,
	resolveSwarmPlaybookCueTools,
	resolveSwarmPlaybookMode,
	selectPlaybooksForSwarmIndex,
	selectPlaybooksForWake,
	swarmPlaybookCheckpointEnabled,
	swarmPlaybookCoordinatorToolsEnabled,
	swarmPlaybookCueEnabled,
	swarmPlaybookCueToolAllowed,
	swarmPlaybookIndexEnabled,
	swarmPlaybookIndexOptions,
	swarmPlaybookRuntimeOptions,
	swarmPlaybookToolsEnabled,
	swarmPlaybookWakeEnabled,
} from "../src/playbook-swarm.ts";
import type { SentinelPlaybook } from "../src/protocol.ts";
import { normalizeLocalBoardKey } from "../src/swarm-local-board.ts";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

function card(id: string, overrides: Partial<SentinelPlaybook> = {}): SentinelPlaybook {
	return {
		id,
		name: `Card ${id}`,
		when: `when ${id}`,
		tags: [],
		match: { all: [`@${id}`], any: [] },
		summary: `summary ${id}`,
		builtin: false,
		enabled: true,
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

test("mode parsing covers canonical modes, localboard alias, defaults and unknown warning once", () => {
	expect(resolveSwarmPlaybookMode("")).toBe("skills");
	expect(resolveSwarmPlaybookMode(undefined)).toBe("skills");
	for (const mode of ["off", "tools", "skills", "wake", "cue", "checkpoint", "hybrid"] as const) {
		expect(resolveSwarmPlaybookMode(` ${mode.toUpperCase()} `)).toBe(mode);
	}
	expect(resolveSwarmPlaybookMode("localboard")).toBe("checkpoint");
	expect(resolveSwarmPlaybookMode("LOCALBOARD")).toBe("checkpoint");

	expect(swarmPlaybookToolsEnabled("off")).toBe(false);
	expect(swarmPlaybookToolsEnabled("tools")).toBe(true);
	expect(swarmPlaybookToolsEnabled("skills")).toBe(true);

	expect(swarmPlaybookIndexEnabled("skills")).toBe(true);
	expect(swarmPlaybookIndexEnabled("hybrid")).toBe(true);
	expect(swarmPlaybookIndexEnabled("tools")).toBe(false);
	expect(swarmPlaybookWakeEnabled("wake")).toBe(true);
	expect(swarmPlaybookWakeEnabled("skills")).toBe(false);
	expect(swarmPlaybookCueEnabled("cue")).toBe(true);
	expect(swarmPlaybookCueEnabled("hybrid")).toBe(true);
	expect(swarmPlaybookCueEnabled("checkpoint")).toBe(false);
	expect(swarmPlaybookCheckpointEnabled("checkpoint")).toBe(true);
	expect(swarmPlaybookCheckpointEnabled(resolveSwarmPlaybookMode("localboard"))).toBe(true);

	expect(swarmPlaybookCoordinatorToolsEnabled("off")).toBe(false);
	expect(swarmPlaybookCoordinatorToolsEnabled("tools")).toBe(false);
	for (const mode of ["skills", "wake", "cue", "checkpoint", "hybrid"] as const) {
		expect(swarmPlaybookCoordinatorToolsEnabled(mode)).toBe(true);
	}

	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	expect(resolveSwarmPlaybookMode("bogus-mode")).toBe("skills");
	expect(warn).toHaveBeenCalledTimes(1);
	expect(String(warn.mock.calls[0]?.[0])).toContain("bogus-mode");
	expect(resolveSwarmPlaybookMode("another-bogus")).toBe("skills");
	expect(warn).toHaveBeenCalledTimes(1);
});

test("playbook env knobs parse, clamp and fall back", () => {
	expect(DEFAULT_SWARM_PLAYBOOK_MAX_CARDS).toBe(200);
	expect(DEFAULT_SWARM_PLAYBOOK_MAX_CHARS).toBe(8000);
	expect(swarmPlaybookIndexOptions()).toEqual({ maxCards: 200, maxChars: 8000 });
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_MAX_CARDS", "5");
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_MAX_CHARS", "480");
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_WAKE_TOP_K", "3");
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_WAKE_REPEAT", "1");
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_COOLDOWN_MS", "0");
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_MAX_PER_TURN", "2");
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CHECKPOINT_MAX_CHARS", "300");
	expect(swarmPlaybookIndexOptions()).toEqual({ maxCards: 5, maxChars: 480 });
	expect(swarmPlaybookRuntimeOptions()).toEqual({
		maxCards: 5,
		maxChars: 480,
		wakeTopK: 3,
		wakeRepeat: 1,
		cueCooldownMs: 0,
		cueMaxPerTurn: 2,
		checkpointMaxChars: 300,
	});

	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_MAX_CARDS", "9999");
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_MAX_CHARS", "10");
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_WAKE_TOP_K", "bad");
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_MAX_PER_TURN", "0");
	expect(swarmPlaybookIndexOptions()).toEqual({ maxCards: 200, maxChars: 400 });
	expect(swarmPlaybookRuntimeOptions()).toMatchObject({ wakeTopK: 12, cueMaxPerTurn: 1 });
});

test("cue source allowlist defaults to source tools, supports overrides and always skips meta tools", () => {
	const defaults = resolveSwarmPlaybookCueTools("");
	expect(defaults.allowAll).toBe(false);
	expect([...defaults.tools]).toEqual([...DEFAULT_SWARM_PLAYBOOK_CUE_TOOLS]);
	expect(resolveSwarmPlaybookCueTools(" , ").allowAll).toBe(false);
	for (const tool of ["bash", "read", "grep", "find", "ls"]) {
		expect(swarmPlaybookCueToolAllowed(tool, "")).toBe(true);
	}
	for (const tool of [
		"swarm_read_board",
		"swarm_assign",
		"swarm_post",
		"swarm_spawn_group",
		"vuln_submit",
		"write",
		"edit",
		"spawn_agent",
		"codemode",
		"playbook_search",
		"playbook_read",
		"local_board",
		"mcp__server__tool",
	]) {
		expect(swarmPlaybookCueToolAllowed(tool, "")).toBe(false);
	}
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_TOOLS", " Bash, write ,,");
	expect(swarmPlaybookCueToolAllowed("bash")).toBe(true);
	expect(swarmPlaybookCueToolAllowed("write")).toBe(true);
	expect(swarmPlaybookCueToolAllowed("read")).toBe(false);
	expect(swarmPlaybookCueToolAllowed("swarm_read_board")).toBe(false);
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_TOOLS", "codemode");
	expect(swarmPlaybookCueToolAllowed("codemode")).toBe(true);
	expect(swarmPlaybookCueToolAllowed("bash")).toBe(false);
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_TOOLS", "*");
	for (const tool of ["bash", "write", "edit", "spawn_agent", "vuln_submit", "codemode", "mcp__server__tool"]) {
		expect(swarmPlaybookCueToolAllowed(tool)).toBe(true);
	}
	for (const tool of ["playbook_search", "playbook_read", "local_board", "swarm_read_board", "swarm_anything"]) {
		expect(swarmPlaybookCueToolAllowed(tool)).toBe(false);
	}
	expect(isSwarmPlaybookMetaTool("swarm_read_board")).toBe(true);
	expect(isSwarmPlaybookMetaTool("playbook_read")).toBe(true);
	expect(isSwarmPlaybookMetaTool("playbook_search")).toBe(true);
	expect(isSwarmPlaybookMetaTool("local_board")).toBe(true);
	expect(isSwarmPlaybookMetaTool("bash")).toBe(false);
	expect(isSwarmPlaybookMetaTool("vuln_submit")).toBe(false);
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_TOOLS", "   ");
	expect(swarmPlaybookCueToolAllowed("bash")).toBe(true);
	expect(swarmPlaybookCueToolAllowed("write")).toBe(false);
	vi.stubEnv("SENTINEL_SWARM_PLAYBOOK_CUE_TOOLS", "read");
	expect(swarmPlaybookCueToolAllowed("bash", "bash")).toBe(true);
	expect(swarmPlaybookCueToolAllowed("read", "bash")).toBe(false);
});

test("available playbooks index is compact, deterministic, budgeted and never includes bodies", () => {
	expect(formatAvailablePlaybooksPrompt([])).toBe("");
	const cards = [
		card("fastjson", {
			name: "Fastjson 反序列化",
			when: "Java 站点，请求体或响应里出现 JSON，还没有验证过反序列化",
		}),
		card("jwt", { name: "JWT 登录态审计", when: "响应或 Cookie 出现 JWT 时检查算法、claims 与校验" }),
		card("zip", { name: "归档导入检查", when: "W".repeat(160) }),
	];
	const full = formatAvailablePlaybooksPrompt(cards);
	expect(full.startsWith("<available_playbooks>\n")).toBe(true);
	expect(full.endsWith("\n</available_playbooks>")).toBe(true);
	expect(full).toContain("- fastjson | Fastjson 反序列化：Java 站点");
	expect(full).toContain("- jwt | JWT 登录态审计：响应或 Cookie 出现 JWT");
	expect(full).toContain('playbook_read(["id"])');
	expect(full).not.toContain("summary ");
	expect(full).not.toContain("W".repeat(100));
	expect(full).toContain("…");

	const capped = formatAvailablePlaybooksPrompt(cards, { maxCards: 2, maxChars: 4000 });
	expect(capped).toContain("- fastjson |");
	expect(capped).toContain("- jwt |");
	expect(capped).not.toContain("- zip |");
	expect(capped).toContain("（另有 1 张未列出，用 playbook_search 查找）");

	const more = [...cards, card("ops", { name: "外部服务协作检查", when: "X".repeat(120) })];
	const tight = formatAvailablePlaybooksPrompt(more, { maxCards: 24, maxChars: 430 });
	expect(tight.length).toBeLessThanOrEqual(430);
	expect(tight.startsWith("<available_playbooks>")).toBe(true);
	expect(tight.endsWith("</available_playbooks>")).toBe(true);
	expect(tight).toContain("（另有 ");
	expect(tight).toContain("用 playbook_search 查找）");
	// Hard truncation drops whole lines; every kept card line keeps its id/name/when shape.
	const keptLines = tight.split("\n").filter((line) => line.startsWith("- "));
	expect(keptLines.length).toBeGreaterThan(0);
	expect(keptLines.every((line) => line.includes(" | ") && line.includes("："))).toBe(true);
});

test("wake selection ranks by tags and keywords, respects top-K and falls back to the full index", () => {
	const cards = [
		card("java", { name: "Java 反序列化", when: "Java 站点 JSON", tags: ["Java", "RCE"] }),
		card("jwt", { name: "JWT 登录态审计", when: "响应出现 JWT 时检查算法与 claims", tags: ["Auth", "JWT"] }),
		card("zip", { name: "归档导入检查", when: "备份 ZIP 导入与路径穿越", tags: ["File"] }),
	];
	// Tag substring plus CJK bigram hit.
	const jwtOnly = selectPlaybooksForWake(cards, "排查 JWT 登录态与令牌校验");
	expect(jwtOnly).toEqual([cards[1]]);
	const top2 = selectPlaybooksForWake(cards, "JWT 登录态与 Java JSON", 2);
	expect(top2).toHaveLength(2);
	expect(new Set(top2.map((item) => item.id))).toEqual(new Set(["jwt", "java"]));
	// No hits falls back to the first top-K cards.
	expect(selectPlaybooksForWake(cards, "完全无关的主题", 2)).toEqual([cards[0], cards[1]]);
	expect(selectPlaybooksForWake(cards, "JWT", 0)).toHaveLength(3);

	const wake = formatWakePlaybooksPrompt(cards, { query: "JWT 登录态", wakeTopK: 1, maxCards: 24, maxChars: 2400 });
	expect(wake).toContain("本轮分工相关打法卡：");
	expect(wake).toContain("<available_playbooks>");
	expect(wake).toContain("- jwt |");
	expect(wake).not.toContain("- java |");
	expect(wake).toContain("（另有 2 张未列出，用 playbook_search 查找）");

	const changed = cards.map((item) => (item.id === "jwt" ? { ...item, when: "changed when" } : item));
	expect(playbookCardsSignature(changed)).not.toBe(playbookCardsSignature(cards));
	expect(playbookCardIdsSignature(changed)).toBe(playbookCardIdsSignature(cards));
	expect(playbookCardIdsSignature([cards[1]!, cards[0]!, cards[2]!])).toBe("java|jwt|zip");
	expect(playbookCardIdsSignature([cards[0]!, cards[1]!])).not.toBe(playbookCardIdsSignature([cards[1]!]));
});

test("wake selection ignores HTTP URL schemes so generic noise cards do not rank first", () => {
	const noise = card("http-response-checklist", {
		name: "通用 HTTP 响应速查",
		when: "收到任意 HTTP 响应后做一轮基础检查（状态码、响应头、Cookie、错误文本）",
		tags: ["HTTP", "通用", "检查"],
	});
	const zip = card("zip-symbol-restore", {
		name: "备份恢复 ZIP 符号链接写入检查",
		when: "后台提供备份/恢复、导入或解压 ZIP 功能，需检查解压路径、符号链接与执行点",
		tags: ["Web", "文件写入", "ZIP", "RCE"],
	});
	const brief = "http://192.168.31.6:18082/ 挖掘漏洞，并尝试 RCE，读取 D:/bachang_dev/RCE/devruntime/flag 这个 flag";
	expect(selectPlaybooksForWake([noise, zip], brief, 1).map((item) => item.id)).toEqual(["zip-symbol-restore"]);
	expect(selectPlaybooksForWake([noise, zip], "https://example.com/rce", 1).map((item) => item.id)).toEqual([
		"zip-symbol-restore",
	]);
	// Plain prose still matches the HTTP tag.
	expect(selectPlaybooksForWake([noise, zip], "检查 HTTP 响应头", 1).map((item) => item.id)).toEqual([
		"http-response-checklist",
	]);
});

test("checkpoint index uses the reported total when showing omitted cards", () => {
	const cards = [card("a"), card("b")];
	const text = formatPlaybookCheckpointIndex(cards, 260, 12);
	expect(text).toContain("a=Card a");
	expect(text).toContain("b=Card b");
	expect(text).toContain("另有 10 张");
});

test("wake/index selection ignores stopwords and broad tags and excludes unscored builtins", () => {
	const target = card("zip-symbol-restore", {
		name: "备份恢复 ZIP 符号链接写入检查",
		when: "后台提供备份/恢复、导入或解压 ZIP 功能，需检查解压路径、符号链接与执行点",
		tags: ["Web", "文件写入", "ZIP", "RCE"],
	});
	const noise = card("http-response-checklist", {
		name: "通用 HTTP 响应速查",
		when: "收到任意 HTTP 响应后做一轮基础检查（状态码、响应头、Cookie、错误文本）",
		tags: ["HTTP", "通用", "检查"],
	});
	const shiro = card("shiro", {
		name: "Shiro rememberMe 反序列化",
		when: "响应里有 rememberMe=deleteMe，或登录页有「记住我」并且站点使用 Apache Shiro",
		tags: ["Java", "Shiro", "反序列化"],
		builtin: true,
	});
	const fastjson = card("fastjson", {
		name: "Fastjson 反序列化",
		when: "Java 站点，请求体或响应里出现 JSON，还没有验证过反序列化",
		tags: ["Java", "反序列化", "Fastjson"],
		builtin: true,
	});
	const brief =
		"http://192.168.31.6:18082/ 挖掘漏洞，并尝试 RCE，读取 D:/bachang_dev/RCE/devruntime/flag；注册测试账号请使用唯一随机后缀";
	expect(selectPlaybooksForWake([shiro, fastjson, noise, target], brief, 4).map((item) => item.id)).toEqual([
		"zip-symbol-restore",
	]);

	const stopwordOnly = card("stopword-only", { when: "站点使用 Apache 组件", tags: [] });
	const specific = card("specific", { name: "Specific", when: "unrelated text", tags: ["OK"] });
	expect(selectPlaybooksForWake([stopwordOnly, specific], "使用 ok", 2).map((item) => item.id)).toEqual(["specific"]);

	// Only a stopword/broad-term overlap: fallback excludes unscored builtins.
	const fallback = selectPlaybooksForWake([shiro, fastjson, noise], "使用 这个 目标 通用 HTTP", 4);
	expect(fallback.map((item) => item.id)).toEqual(["http-response-checklist"]);
	const stopwordFallback = selectPlaybooksForWake([shiro, fastjson, noise], "使用 这个", 4);
	expect(stopwordFallback.map((item) => item.id)).toEqual(["http-response-checklist"]);
	// Builtins remain selectable when they actually score.
	expect(selectPlaybooksForWake([shiro, target], "Shiro rememberMe", 1).map((item) => item.id)).toEqual(["shiro"]);
});

test("Skills-style Swarm system index lists all enabled cards in stored order and reports omissions", () => {
	const cards = [
		card("jwt-auth-audit", { tags: ["JWT"], when: "JWT 登录态检查" }),
		card("spa-js-recon", { tags: ["SPA"], when: "SPA 静态 JS 接口测绘" }),
		card("shiro", { builtin: true, tags: ["Shiro"], when: "Shiro 反序列化" }),
		card("fastjson", { builtin: true, tags: ["Fastjson"], when: "Fastjson 反序列化" }),
	];
	// No keyword prefilter: all enabled cards (including builtins) are listed.
	expect(selectPlaybooksForSwarmIndex(cards, "排查 JWT 登录态", { maxCards: 6 }).map((item) => item.id)).toEqual([
		"jwt-auth-audit",
		"spa-js-recon",
		"shiro",
		"fastjson",
	]);
	const built = buildSwarmPlaybookIndex(cards, "排查 JWT 登录态", { maxCards: 6, maxChars: 2000 });
	expect(built.ids).toEqual(["jwt-auth-audit", "spa-js-recon", "shiro", "fastjson"]);
	expect(built.text).toContain("jwt-auth-audit");
	expect(built.text).toContain("spa-js-recon");
	expect(built.text).toContain("- shiro |");
	expect(built.text).toContain("- fastjson |");
	expect(built.text).not.toContain("未列出");

	const full = formatSwarmPlaybookIndexPrompt(cards, "完全无关的主题", { maxCards: 6, maxChars: 2000 });
	expect(full).toContain("jwt-auth-audit");
	expect(full).toContain("spa-js-recon");
	expect(full).toContain("- shiro |");
	expect(full).toContain("- fastjson |");
	expect(full).not.toContain("未列出");
	const single = formatSwarmPlaybookIndexPrompt(cards, "完全无关的主题", { maxCards: 1, maxChars: 2000 });
	expect(single).toContain("jwt-auth-audit");
	expect(single).not.toContain("spa-js-recon");
	expect(single).toContain("另有 3 张未列出");
});

test("cue message is compact, advisory, limited to two cards and carries no tool output", () => {
	const cues = [
		{
			playbook: card("jwt", { name: "JWT 登录态审计", when: "响应出现 JWT 时检查算法与 claims" }),
			evidence: "SECRET-TOKEN-eyJabc123",
		},
		{
			playbook: card("zip", { name: "归档导入检查", when: "备份 ZIP 导入与路径穿越" }),
			evidence: "SECRET-PATH",
		},
		{
			playbook: card("java", { name: "Java 反序列化", when: "Java 站点 JSON" }),
			evidence: "SECRET-JAVA",
		},
	];
	const text = formatPlaybookCueMessage(cues, { toolName: "bash" });
	expect(text.startsWith("【打法卡提示 · 非操作员指令】")).toBe(true);
	expect(text).toContain("bash");
	expect(text).toContain("jwt");
	expect(text).toContain('playbook_read(["jwt"])');
	expect(text).toContain("zip");
	expect(text).not.toContain("java");
	expect(text).not.toContain("SECRET-");
	expect(text.length).toBeLessThanOrEqual(400);

	const hybrid = formatPlaybookCueMessage(cues.slice(0, 1), { toolName: "read", indexed: true });
	expect(hybrid).toContain("已在开局索引中");
	const long = formatPlaybookCueMessage(
		[
			{
				playbook: card("a-very-long-playbook-id-0123456789abcdefghijklmnopqrstuvwxyz", {
					name: "N".repeat(60),
					when: "W".repeat(200),
				}),
				evidence: "x",
			},
			{
				playbook: card("second", { name: "M".repeat(60), when: "X".repeat(200) }),
				evidence: "x",
			},
		],
		{ toolName: "bash" },
	);
	expect(long.length).toBeLessThanOrEqual(400);
	expect(long).toContain('playbook_read(["');
});

test("checkpoint playbook index is one line and respects its char cap", () => {
	expect(formatPlaybookCheckpointIndex([], 260)).toBe("");
	const cards = [
		card("spa-js-recon", { name: "SPA 静态 JS 接口测绘" }),
		card("jwt-auth-audit", { name: "JWT 登录态审计" }),
		card("archive-import", { name: "备份导入 ZIP 检查" }),
	];
	const full = formatPlaybookCheckpointIndex(cards, 260);
	expect(full.startsWith('【打法卡索引】需要时 playbook_read(["id"]) 读取完整方法：')).toBe(true);
	expect(full).toContain("spa-js-recon=SPA 静态 JS 接口测绘");
	expect(full.split("\n")).toHaveLength(1);
	expect(full.length).toBeLessThanOrEqual(260);

	const tight = formatPlaybookCheckpointIndex(cards, 90);
	expect(tight.length).toBeLessThanOrEqual(90);
	expect(tight).toContain("另有");
	expect(tight).toContain("playbook_search");
	const tiny = formatPlaybookCheckpointIndex(cards, 40);
	expect(tiny.length).toBeLessThanOrEqual(40);
});

test("cue messages never slice max-length ids or playbook_read syntax", () => {
	const id1 = "a".repeat(64);
	const id2 = "b".repeat(64);
	const cues = [
		{ playbook: card(id1, { name: "A".repeat(60), when: "W".repeat(200) }), evidence: "x" },
		{ playbook: card(id2, { name: "B".repeat(60), when: "X".repeat(200) }), evidence: "y" },
	];
	const fitted = fitPlaybookCueMessage(cues, { toolName: `mcp__${"t".repeat(80)}` });
	expect(fitted.text.length).toBeLessThanOrEqual(400);
	expect(fitted.cues.length).toBeGreaterThanOrEqual(1);
	expect(fitted.cues.length).toBeLessThanOrEqual(2);
	for (const cue of fitted.cues) {
		const id = cue.playbook.id;
		expect(fitted.text).toContain(`playbook_read(["${id}"])`);
	}
	expect((fitted.text.match(/playbook_read\(\["/g) ?? []).length).toBe(fitted.cues.length);
	expect((fitted.text.match(/"\]\)/g) ?? []).length).toBe(fitted.cues.length);
	expect(fitted.text).not.toContain('…"]');
	expect(fitted.text.endsWith("。")).toBe(true);
	// Even at the smallest name/when limits, two legal max-length ids fit whole.
	expect(fitted.cues.map((cue) => cue.playbook.id)).toEqual([id1, id2]);

	const normal = fitPlaybookCueMessage(
		[
			{ playbook: card("jwt", { name: "JWT Auth", when: "when jwt" }), evidence: "x" },
			{ playbook: card("spa", { name: "SPA Recon", when: "when spa" }), evidence: "y" },
		],
		{ toolName: "bash" },
	);
	expect(normal.cues).toHaveLength(2);
	expect(normal.text).toContain('playbook_read(["jwt"])');
	expect(normal.text).toContain('playbook_read(["spa"])');
	expect(normal.text.length).toBeLessThanOrEqual(400);
});

test("long playbook ids map deterministically to <=64-char valid local-board keys", () => {
	const longId = "a".repeat(64);
	const hintKey = playbookCueHintKey(longId);
	const readKey = playbookReadFactKey(longId);
	expect(hintKey.length).toBeLessThanOrEqual(64);
	expect(readKey.length).toBeLessThanOrEqual(64);
	expect(normalizeLocalBoardKey(hintKey)).toBe(hintKey);
	expect(normalizeLocalBoardKey(readKey)).toBe(readKey);
	expect(playbookCueHintKey(longId)).toBe(hintKey);
	expect(playbookCueHintKey("b".repeat(64))).not.toBe(hintKey);
	const shortId = "jwt-auth-audit";
	expect(playbookCueHintKey(shortId)).toBe("playbook-jwt-auth-audit");
	expect(playbookReadFactKey(shortId)).toBe("playbook-read-jwt-auth-audit");
});

test("indexedPlaybookIds reports only cards whose lines were actually rendered", () => {
	const cards = [
		card("one", { name: "N".repeat(60), when: "W".repeat(200) }),
		card("two", { name: "M".repeat(60), when: "V".repeat(200) }),
		card("three", { name: "P".repeat(60), when: "U".repeat(200) }),
		card("four", { name: "Q".repeat(60), when: "T".repeat(200) }),
	];
	expect(indexedPlaybookIds([], {})).toEqual([]);
	expect(indexedPlaybookIds(cards, { maxCards: 2, maxChars: 4000 })).toEqual(["one", "two"]);
	const built = buildAvailablePlaybooksIndex(cards, { maxCards: 24, maxChars: 430 });
	expect(built.text.length).toBeLessThanOrEqual(430);
	expect(built.ids.length).toBeGreaterThan(0);
	expect(built.ids.length).toBeLessThan(cards.length);
	expect(indexedPlaybookIds(cards, { maxCards: 24, maxChars: 430 })).toEqual(built.ids);
	for (const entry of cards) {
		expect(built.text.includes(`- ${entry.id} | `)).toBe(built.ids.includes(entry.id));
	}
});
