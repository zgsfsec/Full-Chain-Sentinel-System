/**
 * The triggers of the playbook cards: the built-in signals a trigger can name,
 * and the check that applies a card's trigger to the text of one tool call.
 *
 * A trigger is data the operator writes. Every line of `all` must appear in the
 * text, and at least one line of `any` when `any` is not empty. A line is a
 * keyword (not case-sensitive), `@` plus the name of a signal below, or `re:`
 * plus a regular expression. A signal is how several cards share one notion
 * ("this is a Java site") without each carrying its own long pattern.
 *
 * The text is what a tool call shows: its arguments and its result. It comes
 * from the target, so it is data to match, never instructions to follow.
 *
 * A built-in signal names something a target's response shows, so it is read
 * from the result only. What the agent typed is its own wording: a command
 * labelled `echo "=== shiro ==="` or a file it named `shiro-test.txt` would
 * otherwise bring the Shiro card in on every call. The arguments are still read
 * for a keyword or a `re:` line the operator wrote, and for the request form of
 * the few signals a request can carry (a JSON body, an XML body, a URL
 * parameter).
 */

import { t } from "./i18n.ts";
import type { SentinelPlaybook, SentinelPlaybookSignal } from "./protocol.ts";

export interface PlaybookSignal extends SentinelPlaybookSignal {
	/** What the signal looks like in what a tool returned. */
	pattern: RegExp;
	/** What the same signal looks like in what the agent sent; only a signal a request can carry has one. */
	request?: RegExp;
}

/** A parameter that takes an address, in a URL the agent requests as much as in one a page links to. */
const URL_PARAMETER =
	/[?&](?:url|uri|link|redirect|redirect_url|redirect_uri|next|return|returnurl|return_to|dest|destination|target|callback|callback_url|feed|feedurl|host|path|src|img|imgurl|file|page|jump|goto|view|from)=/i;

/**
 * What one signal recognises. Each pattern is a plain alternation or a short
 * sequence: it runs over every tool result of every supervised conversation, so
 * a pattern that backtracks would slow the console down, not the target.
 */
const SIGNALS: readonly PlaybookSignal[] = [
	{
		name: "java-site",
		label: "Java 站点特征",
		pattern:
			/JSESSIONID|\.jspa?\b|\.do\b|\.action\b|Apache-Coyote|Tomcat|Jetty|WebLogic|WebSphere|JBoss|WildFly|X-Powered-By:\s*(?:Servlet|JSP|JSF)|org\.apache\.(?:catalina|tomcat|struts|shiro|logging|ibatis|mybatis)|\b(?:javax|jakarta)\.(?:servlet|sql|naming)\b/i,
	},
	{
		name: "spring-boot",
		label: "Spring Boot 特征",
		// What an actuator answers, not the word `/actuator`: that is on every agent's list of paths to try,
		// and gets echoed into its own output for sites that have none.
		pattern: /X-Application-Context|Whitelabel Error Page|"_links"\s*:\s*\{|springframework/i,
	},
	{
		name: "java-error",
		label: "Java 异常堆栈",
		pattern:
			/(?:java|javax|jakarta)\.[\w.]+(?:Exception|Error)\b|\bat (?:java|javax|jakarta|org|com|sun)\.[\w.$]+\([^)\n]*:\d+\)/,
	},
	{ name: "log4j", label: "Log4j", pattern: /log4j|org\.apache\.logging/i },
	{ name: "fastjson", label: "Fastjson", pattern: /com\.alibaba\.fastjson|fastjson/i },
	{ name: "shiro", label: "Shiro", pattern: /rememberMe|deleteMe|\bshiro\b/i },
	{
		// A quoted `"` reaches the result escaped, as it does in JSON the target answered.
		name: "json",
		label: "JSON 请求或响应",
		pattern: /content-type[\\"']*\s*:\s*application\/json|^\s*\[\s*\{|^\s*\{\s*"[^"\n\\]+"\s*:/im,
		// The arguments arrive as one line of JSON (`{"command":"echo hello"}`), which is not
		// a JSON response: only a request that carries JSON is looked for there.
		request: /content-type[\\"']*\s*:\s*application\/json|--json\b|(?:-d|--data[\w-]*)\s+["'\\]*\{/i,
	},
	{
		name: "xml",
		label: "XML 请求或响应",
		pattern: /content-type[\\"']*\s*:\s*[\w.+-]+\/xml|<\?xml |<(?:soapenv|soap|s):Envelope\b/i,
		request: /content-type[\\"']*\s*:\s*[\w.+-]+\/xml/i,
	},
	{ name: "java-serialized", label: "Java 序列化数据", pattern: /rO0AB[A-Za-z0-9+/]|aced0005|ObjectInputStream/i },
	{ name: "jwt", label: "JWT", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/ },
	{
		name: "sql-error",
		label: "数据库报错",
		pattern:
			/You have an error in your SQL syntax|Unclosed quotation mark after the character string|ODBC SQL Server Driver|OLE DB Provider for SQL Server|ORA-\d{5}|PG::\w*Error|SQLite3?::\w+|unrecognized token:|mysqli?_(?:query|fetch)|PDOException/i,
	},
	{ name: "login-form", label: "登录表单", pattern: /type=\\?["']?password/i },
	{ name: "upload-form", label: "文件上传表单", pattern: /type=\\?["']?file/i },
	{
		name: "url-param",
		label: "地址类参数",
		// In a URL the agent requests as much as in one a page links to.
		pattern: URL_PARAMETER,
		request: URL_PARAMETER,
	},
	{ name: "asp-net", label: "ASP.NET 站点", pattern: /X-Powered-By:\s*ASP\.NET|__VIEWSTATE|\.aspx?\b/i },
	{
		name: "php",
		label: "PHP 站点",
		pattern: /X-Powered-By:\s*PHP|phpinfo\(|PHP (?:Warning|Notice|Parse error|Fatal error)/i,
	},
	{ name: "python-traceback", label: "Python 报错", pattern: /Traceback \(most recent call last\)/ },
	{ name: "node", label: "Node.js 站点", pattern: /node_modules|Express\b|at .+ \(.+\.js:\d+:\d+\)/ },
	{ name: "wordpress", label: "WordPress", pattern: /\/wp-(?:content|includes|admin|json|login)|WordPress/i },
	{
		name: "openapi-docs",
		label: "接口文档（Swagger / OpenAPI）",
		pattern: /swagger-ui|\/v3\/api-docs|openapi\.json|OpenAPI definition/i,
	},
];

/** The signals for the 打法库 page: names and labels, not patterns. */
export function playbookSignals(): SentinelPlaybookSignal[] {
	return SIGNALS.map((signal) => ({ name: signal.name, label: t(signal.label) }));
}

/** Why a trigger line cannot be used, or null when it can. */
export function playbookConditionError(line: string): string | null {
	if (line.startsWith("@")) {
		const name = line.slice(1).trim();
		return SIGNALS.some((signal) => signal.name === name) ? null : t("没有名为「{name}」的内置信号", { name });
	}
	if (!line.startsWith("re:")) return null;
	try {
		new RegExp(line.slice(3), "im");
		return null;
	} catch (error) {
		return t("正则无法解析：{error}", { error: error instanceof Error ? error.message : String(error) });
	}
}

/** What one tool call shows, by where it came from: what the agent sent and what came back. */
export interface PlaybookCallText {
	args: string;
	result: string;
}

/** The sides of a call a trigger line is checked against, the target's own answer first. */
const SIDES: readonly ("result" | "args")[] = ["result", "args"];

/**
 * The expression one trigger line matches with on one side of a call, or null
 * when the line is not read on that side. A keyword is matched as written, so
 * `a.b` does not also match `axb`.
 */
function conditionPattern(line: string, side: (typeof SIDES)[number]): RegExp | null {
	if (line === "") return null;
	if (line.startsWith("@")) {
		const signal = SIGNALS.find((entry) => entry.name === line.slice(1).trim());
		return (side === "args" ? signal?.request : signal?.pattern) ?? null;
	}
	if (line.startsWith("re:")) {
		try {
			return new RegExp(line.slice(3), "im");
		} catch {
			return null;
		}
	}
	return new RegExp(line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
}

/** Characters of context on each side of a match in the evidence shown to the operator. */
const EVIDENCE_CONTEXT = 40;

function evidenceOf(text: string, match: RegExpExecArray): string {
	const start = Math.max(0, match.index - EVIDENCE_CONTEXT);
	const end = Math.min(text.length, match.index + match[0].length + EVIDENCE_CONTEXT);
	// One line, so a match inside a dump of JSON or HTML stays readable.
	const body = text.slice(start, end).replace(/\s+/g, " ").trim();
	return `${start > 0 ? "…" : ""}${body}${end < text.length ? "…" : ""}`;
}

/** The evidence that a trigger line matched a call: from the result, or else from what was sent. Null when neither. */
function find(line: string, text: PlaybookCallText): string | null {
	for (const side of SIDES) {
		const pattern = conditionPattern(line, side);
		const match = pattern === null ? null : pattern.exec(text[side]);
		if (match !== null) return evidenceOf(text[side], match);
	}
	return null;
}

/**
 * The evidence that a call matched a card's trigger, or null when it did not.
 * A card with no line at all matches nothing: nothing says when it applies.
 *
 * Text on its own, as the 打法库 page tries it, counts as both what was sent
 * and what came back.
 */
export function playbookEvidence(playbook: SentinelPlaybook, text: PlaybookCallText | string): string | null {
	const { all, any } = playbook.match;
	if (all.length === 0 && any.length === 0) return null;
	const call: PlaybookCallText = typeof text === "string" ? { args: text, result: text } : text;
	let matched: string | null = null;
	for (const line of all) {
		const found = find(line, call);
		if (found === null) return null;
		matched ??= found;
	}
	if (any.length === 0) return matched;
	// An any line is what tells this card from the next, so where it matched is what is shown.
	for (const line of any) {
		const found = find(line, call);
		if (found !== null) return found;
	}
	return null;
}

export interface PlaybookCue {
	playbook: SentinelPlaybook;
	/** The text around the condition that matched; the any line, when the card has one. */
	evidence: string;
}

/** Every card whose trigger the text matched, in the stored order. */
export function matchPlaybookCues(
	text: PlaybookCallText | string,
	playbooks: readonly SentinelPlaybook[],
): PlaybookCue[] {
	const cues: PlaybookCue[] = [];
	for (const playbook of playbooks) {
		const evidence = playbookEvidence(playbook, text);
		if (evidence !== null) cues.push({ playbook, evidence });
	}
	return cues;
}
