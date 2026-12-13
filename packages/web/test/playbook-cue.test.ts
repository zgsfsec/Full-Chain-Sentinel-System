/**
 * A playbook's trigger: the built-in signals, the three ways to write a
 * condition, the must/any semantics, and the evidence an operator sees.
 */

import { expect, test } from "vitest";
import { matchPlaybookCues, playbookConditionError, playbookEvidence, playbookSignals } from "../src/playbook-cue.ts";
import type { SentinelPlaybook } from "../src/protocol.ts";
import { toolCallTexts } from "../src/supervisor-digest.ts";

function playbook(id: string, match: SentinelPlaybook["match"]): SentinelPlaybook {
	return {
		id,
		name: id,
		when: "",
		tags: [],
		match,
		summary: "",
		builtin: false,
		enabled: true,
		createdAt: 0,
		updatedAt: 0,
	};
}

function signalCard(name: string): SentinelPlaybook {
	return playbook(name, { all: [`@${name}`], any: [] });
}

/** One thing each signal recognises, in the text a tool call shows. */
const EXAMPLES: Record<string, string> = {
	"java-site": "Set-Cookie: JSESSIONID=8E0A2B1C; Path=/; HttpOnly",
	"spring-boot": "X-Application-Context: example",
	"java-error": "java.lang.NullPointerException\n\tat com.example.Service.handle(Service.java:42)",
	log4j: "at org.apache.logging.log4j.core.Logger.error(Logger.java:166)",
	fastjson: "com.alibaba.fastjson.JSONException: syntax error, expect {, actual string",
	shiro: "Set-Cookie: rememberMe=deleteMe; Path=/; Max-Age=0",
	json: "Content-Type: application/json;charset=UTF-8",
	xml: '<?xml version="1.0" encoding="UTF-8"?>',
	"java-serialized": "rO0ABXNyABFqYXZhLnV0aWwuSGFzaE1hcA==",
	jwt: "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl",
	"sql-error": "You have an error in your SQL syntax; check the manual",
	"login-form": '<input type="password" name="pwd">',
	"upload-form": "<input type='file' name='f'>",
	"url-param": "GET /go?redirect_url=https%3A%2F%2Fexample.com HTTP/1.1",
	"asp-net": "__VIEWSTATE: dDwtNTE2MDE1Ozts",
	php: "PHP Warning:  fopen(x): failed to open stream",
	"python-traceback": "Traceback (most recent call last):",
	node: "Error: boom\n    at Object.<anonymous> (/app/node_modules/express/lib/application.js:30:9)",
	wordpress: "/wp-content/plugins/akismet/readme.txt",
	"openapi-docs": '<script src="/swagger-ui/bootstrap.js">',
};

test("every signal matches what it names, and the list shown to the page is exactly those signals", () => {
	expect(
		playbookSignals()
			.map((signal) => signal.name)
			.sort(),
	).toEqual(Object.keys(EXAMPLES).sort());
	for (const [name, text] of Object.entries(EXAMPLES)) {
		expect(playbookEvidence(signalCard(name), text), name).not.toBeNull();
	}
	expect(playbookSignals().every((signal) => signal.label.length > 0)).toBe(true);
});

test("a signal is not tripped by an unrelated response", () => {
	for (const name of Object.keys(EXAMPLES)) {
		expect(playbookEvidence(signalCard(name), "HTTP/1.1 200 OK\nContent-Type: text/html\n\nhello"), name).toBeNull();
	}
});

test("a keyword is matched as written, whatever its case, and a dot in it is a dot", () => {
	const dot = playbook("dot", { all: ["a.b"], any: [] });
	expect(playbookEvidence(dot, "xx a.b yy")).not.toBeNull();
	expect(playbookEvidence(dot, "xx axb yy")).toBeNull();
	expect(playbookEvidence(playbook("case", { all: ["fastjson"], any: [] }), "FastJSON")).not.toBeNull();
});

test("re: is a regular expression, checked over lines and without regard to case", () => {
	const serverError = playbook("error", { all: ["re:^HTTP/\\d\\.\\d 500$"], any: [] });
	expect(playbookEvidence(serverError, "x\nhttp/1.1 500\ny")).not.toBeNull();
	expect(playbookEvidence(serverError, "HTTP/1.1 500 OK")).toBeNull();
});

test("every line of all must appear, and one of any when there are any", () => {
	const card = playbook("both", { all: ["alpha", "beta"], any: ["gamma", "delta"] });
	expect(playbookEvidence(card, "alpha beta delta")).not.toBeNull();
	expect(playbookEvidence(card, "alpha gamma")).toBeNull();
	expect(playbookEvidence(card, "alpha beta epsilon")).toBeNull();
	// An empty any column asks for nothing more.
	expect(playbookEvidence(playbook("all-only", { all: ["alpha"], any: [] }), "alpha")).not.toBeNull();
	// An empty all column leaves the choice to any.
	expect(playbookEvidence(playbook("any-only", { all: [], any: ["delta"] }), "delta")).not.toBeNull();
});

test("a card with no condition matches nothing", () => {
	expect(playbookEvidence(playbook("empty", { all: [], any: [] }), "anything at all")).toBeNull();
});

test("a condition that cannot be used never matches, and says why when the card is saved", () => {
	const unknown = playbook("unknown", { all: ["@no-such-signal"], any: [] });
	expect(playbookEvidence(unknown, "anything")).toBeNull();
	expect(playbookConditionError("@no-such-signal")).toContain("没有名为「no-such-signal」的内置信号");
	expect(playbookConditionError("@java-site")).toBeNull();

	const broken = playbook("broken", { all: ["re:("], any: [] });
	expect(playbookEvidence(broken, "anything")).toBeNull();
	expect(playbookConditionError("re:(")).toContain("正则无法解析");
	expect(playbookConditionError("re:^ok$")).toBeNull();
	expect(playbookConditionError("a keyword")).toBeNull();
});

test("the evidence is the text around the match, on one line, marked where it was cut", () => {
	const card = playbook("jwt", { all: ["@jwt"], any: [] });
	const text = `${"x".repeat(200)}\nAuthorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl\n${"y".repeat(200)}`;
	const evidence = playbookEvidence(card, text);
	expect(evidence).not.toBeNull();
	expect(evidence).toContain("Authorization: Bearer eyJhbGciOi");
	expect(evidence).not.toContain("\n");
	expect(evidence?.startsWith("…")).toBe(true);
	expect(evidence?.endsWith("…")).toBe(true);
	// A match at the very start of the text is not cut on the left.
	expect(playbookEvidence(card, EXAMPLES.jwt)?.startsWith("…")).toBe(false);
});

test("matchPlaybookCues returns the matching cards in order, each with what matched", () => {
	const cards = [
		playbook("first", { all: ["alpha"], any: ["beta"] }),
		playbook("second", { all: ["@shiro"], any: [] }),
		playbook("third", { all: ["alpha"], any: [] }),
	];
	const cues = matchPlaybookCues("beta then alpha; rememberMe=deleteMe", cards);
	expect(cues.map((cue) => cue.playbook.id)).toEqual(["first", "second", "third"]);
	// The any line is what tells `first` from a card that asks for alpha alone, so it is the line shown.
	expect(cues[0]?.evidence).toContain("beta");
	expect(cues[1]?.evidence).toContain("rememberMe=deleteMe");
	expect(cues[2]?.evidence).toContain("alpha");
});

/** The Fastjson card's shape: a Java site whose call shows JSON somewhere. */
const JAVA_JSON = playbook("java-json", { all: ["@java-site"], any: ["@json", "@fastjson"] });
const JAVA_PAGE =
	"HTTP/1.1 200 OK\nServer: Apache-Coyote/1.1\nSet-Cookie: JSESSIONID=abc; Path=/\nContent-Type: text/html\n<html>login</html>";

test("a call's own arguments are one line of JSON, which is not a JSON response", () => {
	// Every call's arguments are serialised as JSON, so reading the json signal there
	// would make the Fastjson card fire on every call against any Java site.
	const echo = toolCallTexts({ args: { command: "echo hello" }, result: "hello\n" });
	expect(echo.args).toBe('{"command":"echo hello"}');
	expect(playbookEvidence(signalCard("json"), echo)).toBeNull();
	const read = toolCallTexts({ args: { path: "/work/notes.txt" }, result: "just text\n" });
	expect(playbookEvidence(signalCard("json"), read)).toBeNull();
	const javaPage = toolCallTexts({ args: { command: "curl -si http://target/login.jsp" }, result: JAVA_PAGE });
	expect(playbookEvidence(JAVA_JSON, javaPage)).toBeNull();
});

test("a JSON request in the arguments counts as JSON", () => {
	const sent = toolCallTexts({
		args: { command: `curl --json -d '{"user":"a"}' http://target/api/login` },
		result: "",
	});
	expect(playbookEvidence(signalCard("json"), sent)).not.toBeNull();
	const header = toolCallTexts({
		args: { command: `curl -H 'Content-Type: application/json' http://target/api/users` },
		result: "",
	});
	expect(playbookEvidence(signalCard("json"), header)).not.toBeNull();
});

test("a response that is JSON counts as JSON", () => {
	const call = toolCallTexts({
		args: { command: "curl -si http://target/api/users" },
		result: JAVA_PAGE.replace("text/html", "application/json"),
	});
	expect(playbookEvidence(signalCard("json"), call)).not.toBeNull();
	const body = toolCallTexts({ args: { command: "curl -s http://target/api/users" }, result: '{"code":0,"data":[]}' });
	expect(playbookEvidence(signalCard("json"), body)).not.toBeNull();
});

test("a built-in signal is not read from what the agent itself typed", () => {
	// A label the agent writes, or a file it named, is its own wording: the Shiro card
	// would come in on every call otherwise.
	const labelled = toolCallTexts({
		args: { command: "echo '=== shiro check ==='; curl -s http://target/" },
		result: "<html>plain</html>",
	});
	expect(playbookEvidence(signalCard("shiro"), labelled)).toBeNull();
	const written = toolCallTexts({
		args: { path: "/work/shiro-notes.md", content: "Apache Shiro uses rememberMe" },
		result: "",
	});
	expect(playbookEvidence(signalCard("shiro"), written)).toBeNull();
	// What a call returns is the target's answer, whatever the agent named things: a listing
	// of the agent's own files is read like any other result.
	const listed = toolCallTexts({ args: { command: "ls /work" }, result: "shiro-test.txt\nnotes.md\n" });
	expect(playbookEvidence(signalCard("shiro"), listed)).not.toBeNull();
});

test("a path the agent tried is not a feature; what the target answered there is", () => {
	// `/actuator` is on every agent's list of paths to try, and the label it prints ends up in the
	// result: on a site with no actuator that made the Log4j2 card a candidate on every path sweep.
	const probed = toolCallTexts({
		args: {
			command:
				'for p in /actuator /actuator/health; do echo "===== $p ====="; curl -s -i "http://target$p" | head -5; done',
		},
		result:
			"===== /actuator =====\nHTTP/1.1 302 Found\nlocation: /login\n===== /actuator/health =====\nHTTP/1.1 302 Found\n",
	});
	expect(playbookEvidence(signalCard("spring-boot"), probed)).toBeNull();
	const actuator = toolCallTexts({
		args: { command: "curl -s http://target/actuator" },
		result: '{"_links":{"self":{"href":"/actuator","templated":false}}}',
	});
	expect(playbookEvidence(signalCard("spring-boot"), actuator)).not.toBeNull();
});

test("a keyword or re: line the operator wrote is read in the arguments as well", () => {
	const keyword = playbook("keyword", { all: ["rememberMe"], any: [] });
	const sent = toolCallTexts({ args: { command: "curl -b rememberMe=1 http://target/" }, result: "" });
	expect(playbookEvidence(keyword, sent)).toContain("rememberMe=1");
	const pattern = playbook("pattern", { all: ['re:^\\{"path"'], any: [] });
	expect(playbookEvidence(pattern, toolCallTexts({ args: { path: "/work/x" }, result: "" }))).not.toBeNull();
});

test("the trigger reads the arguments and the result as the target sent them, hiding nothing", () => {
	const args = { command: `curl -i -H 'Content-Type: application/json' -d '{"user":"a"}' https://target/api/login` };
	const result = {
		content: [{ type: "text", text: "\u001b[32mHTTP/1.1 200 OK\nSet-Cookie: JSESSIONID=abc; Path=/\u001b[0m" }],
	};
	const text = toolCallTexts({ args, result });
	// A cookie header is what names a Java site and a Shiro install. Treating it as a secret here would leave no line to match.
	expect(text.result).toContain("Set-Cookie: JSESSIONID=abc");
	expect(text.result).not.toContain("\u001b");
	expect(playbookEvidence(signalCard("java-site"), text)).not.toBeNull();
	expect(playbookEvidence(signalCard("json"), text)).not.toBeNull();
});

test("a quote that reaches the trigger escaped, as it does in JSON arguments, still matches", () => {
	const text = toolCallTexts({
		args: { command: `curl -d '{"user":"a"}' https://target/api/login` },
		result: '<input type="password" name="pwd">',
	});
	expect(text.args).toContain(`{\\"user\\":\\"a\\"}`);
	expect(playbookEvidence(signalCard("json"), text)).not.toBeNull();
	expect(playbookEvidence(signalCard("login-form"), text)).not.toBeNull();
});
