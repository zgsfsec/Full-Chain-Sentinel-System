import type { SentinelClientMessage, SentinelPlaybookView, SentinelServerMessage } from "../../../src/protocol.ts";
import type { ClientExample, ServerExample } from "./types.ts";

/** The Fastjson card as a fresh console ships it, with a shorter body than the real one. */
const FASTJSON: SentinelPlaybookView = {
	id: "fastjson",
	name: "Fastjson 反序列化",
	when: "Java 站点，请求体或响应里出现 JSON，还没有验证过反序列化",
	tags: ["Java", "反序列化", "Fastjson"],
	match: { all: ["@java-site"], any: ["@json", "@fastjson"] },
	summary: "Fastjson 是 Java 的 JSON 库，开了 autoType 时会把 JSON 里 @type 指定的类实例化，可被利用执行代码。",
	builtin: true,
	enabled: true,
	createdAt: 1763973000000,
	updatedAt: 1763973000000,
	text: "# Fastjson 反序列化\n\n适用：Java 站点，接口接收或返回 JSON，还没有验证过反序列化。\n\n## 1. 识别\n…",
	textMissing: false,
};

/** A card the operator wrote. */
const OWN: SentinelPlaybookView = {
	id: "sql-mysql",
	name: "SQL 注入（MySQL 报错）",
	when: "参数会进数据库查询，响应里出现数据库报错",
	tags: ["Web", "SQL 注入"],
	match: { all: ["@sql-error"], any: ["mysql"] },
	summary: "报错里带查询语句时，先确认是哪种数据库。",
	builtin: false,
	enabled: true,
	createdAt: 1763973000001,
	updatedAt: 1763973000001,
	text: "# SQL 注入\n\n1. 用单引号看报错。\n2. 用报错注入取数据。",
	textMissing: false,
};

/** One valid example of each browser-to-server message described in playbooks.md. */
export const client = {
	get_playbooks: {
		type: "get_playbooks",
	},
	save_playbook: {
		type: "save_playbook",
		playbook: {
			name: "SQL 注入（MySQL 报错）",
			when: "参数会进数据库查询，响应里出现数据库报错",
			tags: ["Web", "SQL 注入"],
			match: { all: ["@sql-error"], any: ["mysql"] },
			summary: "报错里带查询语句时，先确认是哪种数据库。",
			text: "# SQL 注入\n\n1. 用单引号看报错。\n2. 用报错注入取数据。",
		},
	},
	delete_playbook: {
		type: "delete_playbook",
		id: "sql-mysql",
	},
	test_playbooks: {
		type: "test_playbooks",
		text: "HTTP/1.1 200 OK\nContent-Type: application/json;charset=UTF-8\nSet-Cookie: JSESSIONID=8E0A2B1C; Path=/; HttpOnly",
	},
} satisfies Partial<{ [K in SentinelClientMessage["type"]]: ClientExample<K> }>;

/** One valid example of each server-to-browser message described in playbooks.md. */
export const server = {
	playbooks: {
		type: "playbooks",
		playbooks: [FASTJSON, OWN],
		signals: [
			{ name: "java-site", label: "Java 站点特征" },
			{ name: "json", label: "JSON 请求或响应" },
			{ name: "sql-error", label: "数据库报错" },
		],
	},
	playbooks_test_result: {
		type: "playbooks_test_result",
		result: {
			hits: [
				{
					id: "fastjson",
					name: "Fastjson 反序列化",
					evidence:
						"…tent-Type: application/json;charset=UTF-8 Set-Cookie: JSESSIONID=8E0A2B1C; Path=/; HttpOnly…",
				},
			],
		},
	},
} satisfies Partial<{ [K in SentinelServerMessage["type"]]: ServerExample<K> }>;
