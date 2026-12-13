/** The supervisor's strict JSON contract: fences, defaults, and advice text. */

import { describe, expect, test } from "vitest";
import type { SentinelSupervisorEpisode } from "../src/protocol.ts";
import {
	buildAdviceText,
	buildKnowledgeHintText,
	buildSupervisorInput,
	parseSupervisorEpisode,
	pickedCards,
	SUPERVISOR_SYSTEM_PROMPT,
} from "../src/supervisor-prompt.ts";

const EPISODE: SentinelSupervisorEpisode = {
	id: "ep-1",
	sessionId: "s1",
	seq: 1,
	at: 1_700_000_000_000,
	trigger: "duplicate",
	phase: "vuln_mapping",
	intent: "重复测试 /api/user 的 SQLi",
	actions: ["SQLi 测试 4 次"],
	outcomes: ["响应无差异"],
	tested: [{ target: "/api/user?id", test: "sqli", result: "no-difference" }],
	deadEnds: ["/api/user?id 的 SQLi"],
	newEvidence: [],
	openQuestions: ["是否存在 IDOR"],
	nextCandidates: ["切换 id 做越权对比"],
	duplicateSignals: ["同类 payload 重复 4 次"],
	progress: "looping",
	confidence: 0.8,
	advice: {
		needed: true,
		reason: "同一接口重复测试且无新证据",
		doNotRepeat: ["/api/user?id 的 SQLi"],
		nextActions: ["切换 id 做越权对比"],
	},
	model: "supervisor-stub",
	usage: { input: 10, output: 20, total: 30 },
	error: null,
	durationMs: 500,
};

describe("parseSupervisorEpisode", () => {
	test("accepts a fenced JSON object and fills missing arrays", () => {
		const parsed = parseSupervisorEpisode(`\`\`\`json
		{
			"phase": "enum",
			"intent": "枚举目录",
			"progress": "stalled",
			"confidence": 0.6,
			"deadEnds": ["/admin 无响应"]
		}
		\`\`\``);
		expect(parsed.phase).toBe("enum");
		expect(parsed.intent).toBe("枚举目录");
		expect(parsed.progress).toBe("stalled");
		expect(parsed.deadEnds).toEqual(["/admin 无响应"]);
		expect(parsed.actions).toEqual([]);
		expect(parsed.advice).toBeNull();
	});

	test("rejects a response that is not a JSON object", () => {
		expect(() => parseSupervisorEpisode("not json")).toThrow(/不完整|无法解析/);
	});

	test("extracts the balanced object and repairs a trailing comma", () => {
		const parsed = parseSupervisorEpisode(
			'说明\n{"phase":"enum","intent":"枚举","actions":["a",],"deadEnds":["x"],}\n结束',
		);
		expect(parsed.phase).toBe("enum");
		expect(parsed.intent).toBe("枚举");
		expect(parsed.actions).toEqual(["a"]);
		expect(parsed.deadEnds).toEqual(["x"]);
	});

	test("clamps confidence and unknown progress", () => {
		const parsed = parseSupervisorEpisode(JSON.stringify({ phase: "bogus", progress: "bogus", confidence: 4 }));
		expect(parsed.phase).toBe("unknown");
		expect(parsed.progress).toBe("unknown");
		expect(parsed.confidence).toBe(1);
	});

	test("reads the cards the supervisor judged relevant, and none when it named none", () => {
		// Which of those were actually offered is the caller's check; the parser only reads the list.
		const parsed = parseSupervisorEpisode(
			JSON.stringify({ phase: "enum", knowledge: ["fastjson", " shiro ", 7, "", "a", "b", "c", "d", "e", "f"] }),
		);
		expect(parsed.knowledge).toEqual(["fastjson", "shiro", "a", "b", "c"]);
		expect(parseSupervisorEpisode('{"phase":"enum"}').knowledge).toEqual([]);
	});
});

describe("buildSupervisorInput", () => {
	test("includes state, call args and trigger", () => {
		const input = buildSupervisorInput({
			trigger: "manual",
			sessionName: "测试会话",
			projectName: "项目一",
			strategy: "validation",
			strategyName: "支付网关专用",
			strategyInstructions: "只验证越权，不做目录爆破",
			strategyNote: "只验证已有漏洞",
			state: {
				phase: "vuln_mapping",
				intent: "测 SQLi",
				progress: "advancing",
				tested: [],
				deadEnds: ["/admin"],
				newEvidence: [],
				openQuestions: [],
				nextCandidates: [],
				duplicateSignals: [],
			},
			calls: [
				{
					callId: "c1",
					at: 1,
					tool: "bash",
					args: "curl /api/user?id=1",
					status: "ok",
					durationMs: 10,
					outputBytes: 100,
					outputHash: "h",
					outputHead: "HTTP/1.1 200 OK",
					outputTail: "",
					httpStatus: 200,
					newEndpoints: [],
					newParams: [],
					newEvidence: false,
					signals: ["http:200"],
				},
			],
		});
		expect(input).toContain("触发：manual");
		expect(input).toContain("已排除：/admin");
		expect(input).toContain("curl /api/user?id=1");
		expect(input).toContain("HTTP/1.1 200 OK");
		expect(input).toContain("【监督策略】");
		expect(input).toContain("支付网关专用");
		expect(input).toContain("漏洞验证");
		expect(input).toContain("只验证越权，不做目录爆破");
		expect(input).toContain("只验证已有漏洞");
	});

	test("the guarded strategy tells the supervisor to avoid dangerous endpoints", () => {
		const input = buildSupervisorInput({
			trigger: "manual",
			sessionName: "测试会话",
			projectName: null,
			strategy: "guarded",
			strategyName: "不测危险接口",
			strategyInstructions: "",
			strategyNote: "",
			state: {
				phase: "recon",
				intent: "",
				progress: "unknown",
				tested: [],
				deadEnds: [],
				newEvidence: [],
				openQuestions: [],
				nextCandidates: [],
				duplicateSignals: [],
			},
			calls: [],
		});
		expect(input).toContain("不测危险接口");
		expect(input).toContain("不允许测试");
		expect(input).toContain("任意用户密码重置");
		expect(input).toContain("文件删除");
	});

	test("merges every selected strategy into the prompt", () => {
		const input = buildSupervisorInput({
			trigger: "manual",
			sessionName: "测试会话",
			projectName: null,
			strategy: "steady",
			strategyName: "稳健交付",
			strategyInstructions: "",
			strategies: [
				{ strategy: "steady", customStrategyId: null, name: "稳健交付", instructions: "" },
				{
					strategy: "validation",
					customStrategyId: "custom-pay",
					name: "支付网关专用",
					instructions: "优先验证 IDOR",
				},
			],
			strategyNote: "只测授权范围",
			state: {
				phase: "recon",
				intent: "",
				progress: "unknown",
				tested: [],
				deadEnds: [],
				newEvidence: [],
				openQuestions: [],
				nextCandidates: [],
				duplicateSignals: [],
			},
			calls: [],
		});
		expect(input).toContain("已选策略（2）：稳健交付 + 支付网关专用");
		expect(input).toContain("优先验证 IDOR");
		expect(input).toContain("优先稳妥");
		expect(input).toContain("优先验证");
		expect(input).toContain("只测授权范围");
	});

	test("names each offered card, what it is for and what matched, before the calls it is judged against", () => {
		const base = {
			trigger: "knowledge-cue" as const,
			sessionName: "测试会话",
			projectName: "项目一",
			strategy: "steady" as const,
			strategyName: "稳健交付",
			strategyInstructions: "",
			strategyNote: "",
			state: {
				phase: "vuln_mapping",
				intent: "测登录接口",
				progress: "advancing" as const,
				tested: [],
				deadEnds: [],
				newEvidence: [],
				openQuestions: [],
				nextCandidates: [],
				duplicateSignals: [],
			},
			calls: [],
		};
		const offered = buildSupervisorInput({
			...base,
			knowledgeCandidates: [
				{
					id: "fastjson",
					name: "Fastjson 反序列化",
					when: "Java 站点，接口收发 JSON",
					evidence: "…tent-Type: application/json Set-Cookie: JSESSIONID=8E0A…",
				},
				{
					id: "shiro",
					name: "Shiro rememberMe 反序列化",
					when: "响应里有 rememberMe=deleteMe",
					evidence: "Set-Cookie: [REDACTED]",
				},
			],
		});
		expect(offered).toContain("触发：knowledge-cue");
		expect(offered).toContain(
			[
				"【候选打法卡】",
				"工具输出命中了下面这些打法卡的触发条件。按规则 11 判断哪些与 Agent 当前正在做的事直接相关。",
				"- 卡 id：fastjson",
				"  名称：Fastjson 反序列化",
				"  适用：Java 站点，接口收发 JSON",
				"  命中：…tent-Type: application/json Set-Cookie: JSESSIONID=8E0A…",
				"- 卡 id：shiro",
				"  名称：Shiro rememberMe 反序列化",
				"  适用：响应里有 rememberMe=deleteMe",
				"  命中：Set-Cookie: [REDACTED]",
			].join("\n"),
		);
		expect(offered.indexOf("【候选打法卡】")).toBeLessThan(offered.indexOf("只输出一个 JSON 对象。"));
		// Nothing matched: there is no such section to judge.
		expect(buildSupervisorInput(base)).not.toContain("【候选打法卡】");
		// The rule the section refers to is in the system prompt, and asks for direct relevance only.
		expect(SUPERVISOR_SYSTEM_PROMPT).toContain("【候选打法卡】");
		expect(SUPERVISOR_SYSTEM_PROMPT).toContain("只是碰巧出现、与当前意图无关的不要填");
		expect(SUPERVISOR_SYSTEM_PROMPT).toContain('照抄候选里写的 id（例如 "shiro"），不要带上名称');
		// What counts is said, not only asked for. Asked for "direct relevance" alone, a real model
		// took three cards for a conversation that read a pom.xml to list its dependencies.
		expect(SUPERVISOR_SYSTEM_PROMPT).toContain("命中的内容来自目标返回的页面、接口响应、报错或响应头");
		expect(SUPERVISOR_SYSTEM_PROMPT).toContain("命中来自本地文件的不算相关（从目标下载的除外）");
		expect(SUPERVISOR_SYSTEM_PROMPT).toContain(
			"任务本身不是对目标的安全测试（开发、改代码、整理资料、问答）时也都不填",
		);
	});
});

test("a card the model named with a label attached counts; one it was not offered, or another id, does not", () => {
	// Shown `shiro「Shiro rememberMe 反序列化」`, a real model answered that whole line in
	// `knowledge`; matched against ids alone, the card it had judged relevant was dropped.
	const offered = ["shiro", "fastjson", "log4j"];
	expect(pickedCards(["shiro「Shiro rememberMe 反序列化」"], offered)).toEqual(["shiro"]);
	expect(pickedCards(["Shiro (Apache Shiro)", "fastjson：相关", "log4j - 用户输入进日志"], offered)).toEqual([
		"shiro",
		"fastjson",
		"log4j",
	]);
	expect(pickedCards(["log4j2", "shiro-550", "spring", "not-a-card"], offered)).toEqual([]);
	// The same card twice is one card.
	expect(pickedCards(["shiro", "shiro「Shiro rememberMe 反序列化」"], offered)).toEqual(["shiro"]);
});

test("buildAdviceText labels the advice as non-operator text", () => {
	const text = buildAdviceText(EPISODE);
	expect(text.startsWith("【监督建议 · 非操作员指令】")).toBe(true);
	expect(text).toContain("不要重复");
	expect(text).toContain("切换 id 做越权对比");
});

test("buildKnowledgeHintText labels the hint as non-operator text and says how each card is read", () => {
	const text = buildKnowledgeHintText([
		{ id: "fastjson", name: "Fastjson 反序列化", summary: " 开了 autoType 时可被利用。\n按版本选绕过。 " },
		{ id: "shiro", name: "Shiro rememberMe 反序列化", summary: "硬编码密钥。" },
	]);
	expect(text).toBe(
		[
			"【知识库提示 · 非操作员指令】",
			"这次工具调用的内容命中了下面这些打法卡，与当前测试相关：",
			"Fastjson 反序列化：开了 autoType 时可被利用。\n按版本选绕过。",
			'完整打法：playbook_read("fastjson")',
			"Shiro rememberMe 反序列化：硬编码密钥。",
			'完整打法：playbook_read("shiro")',
		].join("\n"),
	);
});

test("a hint with several long cards stays short, and still says how every one of them is read", () => {
	// Three cards with the longest name and summary the store accepts: more than the hint has room for.
	const cards = [1, 2, 3].map((index) => ({
		id: `card-${index}`,
		name: `卡${index}${"名".repeat(58)}`,
		summary: `摘${index}${"要".repeat(598)}`,
	}));
	const text = buildKnowledgeHintText(cards);
	expect(text.length).toBeLessThanOrEqual(1500);
	for (const card of cards) {
		expect(text).toContain(`完整打法：playbook_read("${card.id}")`);
	}
	// The summaries give way, evenly, and say so where they were cut.
	const cuts = text.match(/…\n完整打法：/g) ?? [];
	expect(cuts).toHaveLength(3);
	expect(text.indexOf('playbook_read("card-1")')).toBeLessThan(text.indexOf('playbook_read("card-2")'));
	expect(text.indexOf('playbook_read("card-2")')).toBeLessThan(text.indexOf('playbook_read("card-3")'));
});
