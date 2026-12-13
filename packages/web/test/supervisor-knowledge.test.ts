/**
 * How the supervisor brings a playbook card in.
 *
 * A tool call whose text matched a card is analysed at once, with the card
 * named in the input. Only a card the supervisor then judges relevant reaches
 * the main agent, as one labelled hint per card per conversation, and that
 * holds across a reopen because the hinted cards travel with the saved state.
 *
 * The supervisor model is stubbed. What is tested is the code around it: what
 * it is offered, what it is allowed to pick, and what is sent.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test } from "vitest";
import { addLibraryEntry, setLibraryRole } from "../src/model-library.ts";
import type {
	SentinelPlaybook,
	SentinelSupervisorAdvice,
	SentinelSupervisorEpisode,
	SentinelSupervisorLog,
} from "../src/protocol.ts";
import { type callSupervisorModel, Supervisor } from "../src/supervisor.ts";
import { SUPERVISOR_DEFAULTS, writeSupervisorConfig } from "../src/supervisor-config.ts";
import { SupervisorStore } from "../src/supervisor-store.ts";

interface FakeEntry {
	type: string;
	customType?: string;
	data?: unknown;
	message?: { role?: string; toolCallId?: string; content?: unknown };
}

function fakeManager(entries: FakeEntry[], sessionId = "s1"): SessionManager {
	return {
		getBranch: () => entries,
		getEntries: () => entries,
		getSessionId: () => sessionId,
		getSessionFile: () => `/tmp/${sessionId}.jsonl`,
		getSessionName: () => "测试会话",
		appendCustomEntry: (customType: string, data?: unknown) => {
			entries.push({ type: "custom", customType, data });
			return "entry";
		},
	} as unknown as SessionManager;
}

/** What the supervisor model's call resolves to. */
type ModelReply = Awaited<ReturnType<typeof callSupervisorModel>>;

/** One well-formed supervisor reply. `knowledge` names the cards it judges relevant to what the agent is doing. */
function reply(knowledge: string[], options: { phase?: string; advice?: boolean } = {}): ModelReply {
	return {
		raw: JSON.stringify({
			phase: options.phase ?? "vuln_mapping",
			intent: "请求登录接口",
			actions: ["curl 登录接口"],
			outcomes: ["返回 200"],
			tested: [],
			deadEnds: [],
			newEvidence: ["/api/login"],
			openQuestions: [],
			nextCandidates: options.advice ? ["换个参数"] : [],
			duplicateSignals: [],
			progress: "advancing",
			confidence: options.advice ? 0.9 : 0.8,
			knowledge,
			advice: options.advice
				? { needed: true, reason: "在重复请求同一个接口", doNotRepeat: [], nextActions: ["换个参数"] }
				: { needed: false, reason: "", doNotRepeat: [], nextActions: [] },
		}),
		usage: { input: 10, output: 10, total: 20 },
		model: "supervisor-model",
	};
}

function card(id: string, match: SentinelPlaybook["match"], name = id): SentinelPlaybook {
	return {
		id,
		name,
		when: `什么时候用 ${name}`,
		tags: [],
		match,
		summary: `${name} 的摘要`,
		builtin: false,
		enabled: true,
		createdAt: 0,
		updatedAt: 0,
	};
}

const FASTJSON = card("fastjson", { all: ["@java-site"], any: ["@json", "@fastjson"] }, "Fastjson 反序列化");
const SHIRO = card("shiro", { all: ["@shiro"], any: [] }, "Shiro rememberMe 反序列化");

/** What `curl -i` shows for a Java site answering in JSON: the Fastjson card, and only it. */
const JAVA_JSON =
	'HTTP/1.1 200 OK\nContent-Type: application/json;charset=UTF-8\nSet-Cookie: JSESSIONID=8E0A2B1C; Path=/; HttpOnly\n\n{"code":0,"data":{"id":1}}';
/** A Shiro login page: the Shiro card, and only it. */
const SHIRO_PAGE =
	"HTTP/1.1 200 OK\nSet-Cookie: rememberMe=deleteMe; Path=/; Max-Age=0\nContent-Type: text/html;charset=UTF-8";
/** A page that brings no card in. */
const PLAIN = "HTTP/1.1 200 OK\nContent-Type: text/html\n\n<html><body>hello</body></html>";

let root = "";
let agentDir = "";
let store: SupervisorStore;
let supervisor: Supervisor;
/** The first conversation's session file; the supervisor saves its state into it. */
let entries: FakeEntry[];
let cards: SentinelPlaybook[];
let episodes: SentinelSupervisorEpisode[];
/** Every advice record handed to the main agent, hint or not. */
let sent: SentinelSupervisorAdvice[];
let logs: SentinelSupervisorLog[];
let clock: number;

function arm(mode: "observe" | "intervene", delivery: "auto" | "confirm" = "auto"): void {
	supervisor.arm("s1", mode, delivery);
	supervisor.start("s1");
}

/** Arguments three calls in a row can share, to look like the agent repeating itself. */
const SAME_ARGS = { command: "curl -is https://target.example/api/login" };

/**
 * One finished `bash` call on a conversation, observed by the supervisor.
 * Each call gets its own URL unless the test says otherwise, so that a run of
 * calls does not look like the agent repeating itself.
 */
function observe(
	sessionId: string,
	callId: string,
	output: string,
	args: unknown = { command: `curl -is https://target.example/api/login?n=${callId}` },
): void {
	clock += 1_000;
	supervisor.observeToolCall(sessionId, {
		callId,
		toolName: "bash",
		args,
		result: output,
		isError: false,
		durationMs: 10,
		at: clock,
	});
}

/** Let the analysis the last call started run to its end. */
function settled(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 20));
}

function logTexts(): string[] {
	return logs.map((log) => `${log.kind}: ${log.text}`);
}

/** A supervisor model that answers only when the test lets it, so a call can land while an analysis is running. */
function holdingModel(): { inputs: string[]; release(reply: ModelReply): void } {
	const resolvers: Array<(reply: ModelReply) => void> = [];
	const inputs: string[] = [];
	supervisor.call = (_config, input) =>
		new Promise<ModelReply>((resolve) => {
			inputs.push(input);
			resolvers.push(resolve);
		});
	return {
		inputs,
		release: (next) => {
			resolvers.shift()?.(next);
		},
	};
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sentinel-supervisor-knowledge-"));
	agentDir = join(root, "agent");
	addLibraryEntry(agentDir, { name: "主模型", baseUrl: "http://main/v1", apiKey: "", modelId: "main-model" });
	const supervisorEntry = addLibraryEntry(agentDir, {
		name: "监督模型",
		baseUrl: "http://supervisor/v1",
		apiKey: "",
		modelId: "supervisor-model",
	});
	setLibraryRole(agentDir, "supervisor", supervisorEntry.id);
	store = new SupervisorStore(join(root, "supervisor.db"));
	entries = [];
	cards = [FASTJSON, SHIRO];
	episodes = [];
	sent = [];
	logs = [];
	clock = 1_700_000_000_000;
	supervisor = new Supervisor({
		agentDir,
		store,
		playbooks: { list: () => cards },
		hooks: {
			onState: () => {},
			onEpisode: (episode) => {
				episodes.push(episode);
			},
			onLog: (_sessionId, log) => {
				logs.push(log);
			},
			onAdvice: () => {},
			onSendAdvice: (record) => {
				sent.push(record);
			},
		},
	});
	supervisor.call = async () => reply([]);
	supervisor.attach({ sessionId: "s1", manager: fakeManager(entries), projectId: "p1", projectName: "项目一" });
});

afterEach(() => {
	supervisor.close();
	rmSync(root, { recursive: true, force: true });
});

test("a tool call that matches a card is analysed at once; a card judged relevant is sent once, labelled", async () => {
	supervisor.call = async () => reply(["fastjson"]);
	arm("intervene");
	observe("s1", "c1", JAVA_JSON);
	await settled();

	// One analysis, for this reason and no other: two calls could not have reached the batch threshold.
	expect(episodes.map((episode) => episode.trigger)).toEqual(["knowledge-cue"]);
	expect(episodes[0]?.knowledgeCandidates).toEqual(["fastjson"]);
	expect(episodes[0]?.knowledge).toEqual(["fastjson"]);
	// The operator's log says which card matched and shows the line that did it.
	expect(
		logTexts()
			.find((line) => line.startsWith("knowledge-cue: 命中打法卡「Fastjson 反序列化」："))
			?.replace(/^.*：/, ""),
	).toMatch(/^HTTP\/1.1 200 OK Content-Type: application\/json;charset=UTF-8 Set-Cookie: JSESSIONID=8E…$/);

	// What the main agent gets: the label, the summary, and the call that reads the method.
	expect(sent).toHaveLength(1);
	expect(sent[0]?.text.split("\n")).toEqual([
		"【知识库提示 · 非操作员指令】",
		"这次工具调用的内容命中了下面这些打法卡，与当前测试相关：",
		"Fastjson 反序列化：Fastjson 反序列化 的摘要",
		'完整打法：playbook_read("fastjson")',
	]);
	expect(sent[0]?.playbooks).toEqual([{ id: "fastjson", name: "Fastjson 反序列化" }]);
	expect(sent[0]?.status).toBe("sent");
	// The record keeps which cards it carried, so the window can show their names.
	expect(store.getAdvice(sent[0]?.id ?? "")?.playbooks).toEqual([{ id: "fastjson", name: "Fastjson 反序列化" }]);
	expect(logTexts()).toContain("advice-sent: 知识库提示已发送：Fastjson 反序列化");

	// The next call that matches the same card changes nothing.
	observe("s1", "c2", JAVA_JSON);
	await settled();
	expect(episodes).toHaveLength(1);
	expect(sent).toHaveLength(1);
	expect(supervisor.view("s1")?.callCount).toBe(2);
});

test("the supervisor is shown the card and what matched; a card it does not pick is not sent", async () => {
	const inputs: string[] = [];
	supervisor.call = async (_config, input) => {
		inputs.push(input);
		return reply([]);
	};
	arm("intervene");
	observe("s1", "c1", JAVA_JSON);
	await settled();

	expect(inputs).toHaveLength(1);
	expect(inputs[0]).toContain("触发：knowledge-cue");
	expect(inputs[0]).toContain("【候选打法卡】");
	expect(inputs[0]).toContain(
		"- 卡 id：fastjson\n  名称：Fastjson 反序列化\n  适用：什么时候用 Fastjson 反序列化\n  命中：HTTP/1.1 200 OK Content-Type: application/json;charset=UTF-8 Set-Cookie: JSESSIONID=[REDACTED]",
	);
	// A card nothing matched is never named.
	expect(inputs[0]).not.toContain("shiro");

	expect(episodes[0]?.knowledge).toEqual([]);
	expect(sent).toEqual([]);
	expect(logTexts()).toContain("knowledge-reject: 打法卡「Fastjson 反序列化」与当前测试关系不大，这个阶段不提醒");
});

test("the operator's log keeps the line that matched; the model is shown it with the secrets hidden", async () => {
	const inputs: string[] = [];
	supervisor.call = async (_config, input) => {
		inputs.push(input);
		return reply(["shiro"]);
	};
	arm("intervene");
	// Hiding secrets is the default. The line that names Shiro is a cookie: its value
	// is hidden, and the name has to stay, or the model is asked to judge the card by a blank.
	observe("s1", "c1", SHIRO_PAGE, {});
	await settled();

	// The card was matched at all, and the hint went out.
	expect(episodes[0]?.knowledge).toEqual(["shiro"]);
	expect(sent).toHaveLength(1);
	expect(logTexts().find((line) => line.startsWith("knowledge-cue:"))).toMatch(
		/^knowledge-cue: 命中打法卡「Shiro rememberMe 反序列化」：.*Set-Cookie: rememberMe=deleteMe;/,
	);
	expect(inputs[0]).toContain("  命中：HTTP/1.1 200 OK Set-Cookie: rememberMe=[REDACTED]; Path=/; Max-Age=0");
	expect(inputs[0]).toContain("结果开头：HTTP/1.1 200 OK\nSet-Cookie: rememberMe=[REDACTED]; Path=/; Max-Age=0");
	expect(inputs[0]).not.toContain("deleteMe");
});

test("with secret hiding switched off, the model is shown the line as it was read", async () => {
	writeSupervisorConfig(agentDir, { ...SUPERVISOR_DEFAULTS, redactSecrets: false });
	const inputs: string[] = [];
	supervisor.call = async (_config, input) => {
		inputs.push(input);
		return reply(["shiro"]);
	};
	arm("intervene");
	observe("s1", "c1", SHIRO_PAGE, {});
	await settled();
	expect(inputs[0]).toContain("  命中：HTTP/1.1 200 OK Set-Cookie: rememberMe=deleteMe; Path=/; Max-Age=0");
});

test("a rejected card is not asked about again in the same phase, and is in a new one", async () => {
	let current = reply([]);
	supervisor.call = async () => current;
	arm("intervene");
	observe("s1", "c1", JAVA_JSON);
	await settled();
	expect(episodes).toHaveLength(1);

	// Same phase: the answer would be the same, so nothing is spent.
	observe("s1", "c2", JAVA_JSON);
	await settled();
	expect(episodes).toHaveLength(1);

	// A later analysis moves the phase; here the operator asks for one.
	current = reply([], { phase: "exploitation" });
	supervisor.runNow("s1");
	await settled();
	expect(supervisor.view("s1")?.state.phase).toBe("exploitation");
	expect(episodes.map((episode) => episode.trigger)).toEqual(["knowledge-cue", "manual"]);
	expect(episodes[1]?.knowledgeCandidates).toBeUndefined();

	// Now the card is worth asking about again.
	current = reply(["fastjson"], { phase: "exploitation" });
	observe("s1", "c3", JAVA_JSON);
	await settled();
	expect(episodes.map((episode) => episode.trigger)).toEqual(["knowledge-cue", "manual", "knowledge-cue"]);
	expect(episodes[2]?.knowledge).toEqual(["fastjson"]);
	expect(sent).toHaveLength(1);
});

test("a failed analysis leaves the card for another phase instead of asking on every call", async () => {
	supervisor.call = async () => {
		throw new Error("监督模型不可用");
	};
	arm("intervene");
	observe("s1", "c1", JAVA_JSON);
	await settled();
	expect(episodes).toHaveLength(1);
	expect(episodes[0]?.error).toContain("监督模型不可用");

	observe("s1", "c2", JAVA_JSON);
	await settled();
	expect(episodes).toHaveLength(1);
	expect(sent).toEqual([]);
});

test("observe mode records the match and sends nothing; switching to intervene asks again and then sends", async () => {
	supervisor.call = async () => reply(["fastjson"]);
	arm("observe");
	observe("s1", "c1", JAVA_JSON);
	await settled();

	expect(episodes).toHaveLength(1);
	expect(sent).toEqual([]);
	expect(logTexts()).toContain("knowledge-observe: 观察模式：命中打法卡「Fastjson 反序列化」，不发送");

	// The analysis has taken the only call there was; the cards noted while observing are still judged now.
	supervisor.setMode("s1", "intervene", "auto");
	await settled();
	expect(episodes.map((episode) => episode.trigger)).toEqual(["knowledge-cue", "knowledge-cue"]);
	expect(episodes[1]?.knowledgeCandidates).toEqual(["fastjson"]);
	expect(sent).toHaveLength(1);
});

test("a hinted card is not hinted again after the conversation is reopened", async () => {
	supervisor.call = async () => reply(["fastjson"]);
	arm("intervene");
	observe("s1", "c1", JAVA_JSON);
	await settled();
	expect(sent).toHaveLength(1);

	// The saved state comes back through the session file's entries.
	supervisor.detach("s1");
	supervisor.attach({ sessionId: "s1", manager: fakeManager(entries), projectId: "p1", projectName: "项目一" });
	observe("s1", "c2", JAVA_JSON);
	await settled();
	expect(sent).toHaveLength(1);
	expect(episodes).toHaveLength(1);

	// Only the hinted card is settled; another one is still brought in.
	observe("s1", "c3", SHIRO_PAGE);
	await settled();
	// The stub still names the Fastjson card, which was not offered this time.
	expect(episodes).toHaveLength(2);
	expect(episodes[1]?.knowledgeCandidates).toEqual(["shiro"]);
	expect(episodes[1]?.knowledge).toEqual([]);
});

test("the supervisor can only take up a card that was offered to it", async () => {
	supervisor.call = async () => reply(["fastjson", "shiro", "not-a-card"]);
	arm("intervene");
	observe("s1", "c1", JAVA_JSON);
	await settled();
	expect(episodes[0]?.knowledgeCandidates).toEqual(["fastjson"]);
	expect(episodes[0]?.knowledge).toEqual(["fastjson"]);
	expect(sent).toHaveLength(1);
	expect(sent[0]?.playbooks).toEqual([{ id: "fastjson", name: "Fastjson 反序列化" }]);
	expect(sent[0]?.text).not.toContain("shiro");
});

test("a card the model names with its label attached is taken up all the same", async () => {
	// Seen with a real model: shown `shiro「Shiro rememberMe 反序列化」`, it put that whole line in `knowledge`.
	supervisor.call = async () => reply(["shiro「Shiro rememberMe 反序列化」"]);
	arm("intervene");
	observe("s1", "c1", SHIRO_PAGE, {});
	await settled();
	expect(episodes[0]?.knowledge).toEqual(["shiro"]);
	expect(sent).toHaveLength(1);
	expect(sent[0]?.playbooks).toEqual([{ id: "shiro", name: "Shiro rememberMe 反序列化" }]);
});

test("several cards matched by one call are offered together and become one hint", async () => {
	supervisor.call = async () => reply(["fastjson", "shiro"]);
	arm("intervene");
	observe("s1", "c1", `${JAVA_JSON}\nSet-Cookie: rememberMe=deleteMe; Path=/; Max-Age=0`);
	await settled();

	expect(episodes).toHaveLength(1);
	expect(episodes[0]?.knowledgeCandidates).toEqual(["fastjson", "shiro"]);
	expect(sent).toHaveLength(1);
	expect(sent[0]?.playbooks).toEqual([
		{ id: "fastjson", name: "Fastjson 反序列化" },
		{ id: "shiro", name: "Shiro rememberMe 反序列化" },
	]);
	expect(sent[0]?.text).toContain('完整打法：playbook_read("fastjson")');
	expect(sent[0]?.text).toContain('完整打法：playbook_read("shiro")');
	expect(logTexts()).toContain("advice-sent: 知识库提示已发送：Fastjson 反序列化、Shiro rememberMe 反序列化");
});

test("a card that matches while an analysis is still running is judged by the next one", async () => {
	const model = holdingModel();
	arm("intervene");
	// Three identical calls ask for an analysis, which is still running when the fourth call comes back.
	for (const callId of ["c1", "c2", "c3"]) observe("s1", callId, PLAIN, SAME_ARGS);
	expect(model.inputs).toHaveLength(1);
	observe("s1", "c4", JAVA_JSON);
	// One analysis at a time: the card waits for the one in flight.
	expect(model.inputs).toHaveLength(1);

	model.release(reply([]));
	await settled();
	expect(model.inputs).toHaveLength(2);
	expect(model.inputs[1]).toContain("- 卡 id：fastjson");

	model.release(reply(["fastjson"]));
	await settled();
	expect(episodes.map((episode) => episode.trigger)).toEqual(["duplicate", "knowledge-cue"]);
	expect(episodes[1]?.knowledge).toEqual(["fastjson"]);
	expect(sent).toHaveLength(1);
});

test("a card switched off after it matched is not offered", async () => {
	const model = holdingModel();
	arm("intervene");
	for (const callId of ["c1", "c2", "c3"]) observe("s1", callId, PLAIN, SAME_ARGS);
	observe("s1", "c4", JAVA_JSON);
	cards = [];

	model.release(reply([]));
	await settled();
	expect(model.inputs).toHaveLength(2);
	expect(model.inputs[1]).not.toContain("【候选打法卡】");
	model.release(reply(["fastjson"]));
	await settled();
	expect(episodes[1]?.knowledgeCandidates).toBeUndefined();
	expect(sent).toEqual([]);
});

test("a hint is not held back by the cooldown that limits advice", async () => {
	let current = reply(["shiro"], { advice: true });
	supervisor.call = async () => current;
	arm("intervene");
	observe("s1", "c1", SHIRO_PAGE);
	await settled();
	// One analysis, two messages: the advice, then the hint.
	expect(sent.map((record) => record.text.split("\n")[0])).toEqual([
		"【监督建议 · 非操作员指令】",
		"【知识库提示 · 非操作员指令】",
	]);

	// Seconds later, in the same conversation: the advice is cooling down, the other card's hint still goes.
	current = reply(["fastjson"], { advice: true });
	observe("s1", "c2", JAVA_JSON);
	await settled();
	expect(sent).toHaveLength(3);
	expect(sent.slice(1).map((record) => record.playbooks?.map((card) => card.id))).toEqual([["shiro"], ["fastjson"]]);
	expect(logTexts()).toContain("advice-skip: 监督建议处于冷却期，未发送");
});

test("under confirm delivery a hint waits for the advice on screen, then takes its place", async () => {
	supervisor.call = async () => reply(["fastjson"], { advice: true });
	arm("intervene", "confirm");
	observe("s1", "c1", JAVA_JSON);
	await settled();

	// One analysis made both. The advice is on screen; the hint is stored behind it, not on screen.
	expect(sent).toEqual([]);
	expect(
		store
			.listPendingAdvice("s1")
			.map((record) => (record.playbooks ? `hint:${record.playbooks.map((card) => card.id).join("+")}` : "advice")),
	).toEqual(["advice", "hint:fastjson"]);
	const onScreen = supervisor.view("s1")?.pendingAdvice;
	expect(onScreen?.playbooks).toBeUndefined();
	expect(logTexts()).toContain("advice-pending: 知识库提示排队等待确认：Fastjson 反序列化");
	if (!onScreen) throw new Error("no advice on screen");

	supervisor.sendAdvice("s1", onScreen.id);
	expect(sent.map((record) => record.text.split("\n")[0])).toEqual(["【监督建议 · 非操作员指令】"]);
	const hint = supervisor.view("s1")?.pendingAdvice;
	expect(hint?.playbooks).toEqual([{ id: "fastjson", name: "Fastjson 反序列化" }]);
	expect(logTexts()).toContain("advice-pending: 知识库提示等待操作员确认：Fastjson 反序列化");
	if (!hint) throw new Error("the hint did not come up");

	// It is the operator's call, like any advice.
	supervisor.ignoreAdvice("s1", hint.id);
	expect(store.listPendingAdvice("s1")).toEqual([]);
	expect(sent).toHaveLength(1);
});

test("a reopen brings back the advice on screen with the hint still queued behind it", async () => {
	supervisor.call = async () => reply(["fastjson"], { advice: true });
	arm("intervene", "confirm");
	observe("s1", "c1", JAVA_JSON);
	await settled();
	const adviceId = supervisor.view("s1")?.pendingAdvice?.id;
	if (!adviceId) throw new Error("no advice on screen");

	supervisor.detach("s1");
	supervisor.attach({ sessionId: "s1", manager: fakeManager(entries), projectId: "p1", projectName: "项目一" });
	const reopened = supervisor.view("s1")?.pendingAdvice;
	expect(reopened?.id).toBe(adviceId);
	expect(reopened?.playbooks).toBeUndefined();

	supervisor.sendAdvice("s1", adviceId);
	const hint = supervisor.view("s1")?.pendingAdvice;
	expect(hint?.playbooks).toEqual([{ id: "fastjson", name: "Fastjson 反序列化" }]);
	if (!hint) throw new Error("the hint did not come up");
	supervisor.sendAdvice("s1", hint.id);
	expect(sent.map((record) => record.text.split("\n")[0])).toEqual([
		"【监督建议 · 非操作员指令】",
		"【知识库提示 · 非操作员指令】",
	]);
});

test("stopping supervision, or switching to observe, drops a hint that was waiting its turn", async () => {
	supervisor.call = async () => reply(["fastjson"], { advice: true });
	arm("intervene", "confirm");
	observe("s1", "c1", JAVA_JSON);
	await settled();
	expect(store.listPendingAdvice("s1")).toHaveLength(2);

	supervisor.setMode("s1", "observe", "confirm");
	expect(store.listPendingAdvice("s1")).toEqual([]);
	expect(supervisor.view("s1")?.pendingAdvice).toBeNull();
	expect(sent).toEqual([]);

	// And the same when supervision is stopped. The advice is still cooling down, so this time only the hint waits.
	supervisor.setMode("s1", "intervene", "confirm");
	supervisor.call = async () => reply(["shiro"], { advice: true });
	observe("s1", "c2", SHIRO_PAGE);
	await settled();
	const waiting = store.listPendingAdvice("s1");
	expect(waiting).toHaveLength(1);
	expect(waiting[0]?.playbooks).toEqual([{ id: "shiro", name: "Shiro rememberMe 反序列化" }]);
	supervisor.stop("s1");
	expect(store.listPendingAdvice("s1")).toEqual([]);
	expect(sent).toEqual([]);
});

test("in an engineering task a cue analysis counts against the hourly budget", async () => {
	writeSupervisorConfig(agentDir, { ...SUPERVISOR_DEFAULTS, engineTaskEpisodesPerHour: 1 });
	supervisor.attach({
		sessionId: "s3",
		manager: fakeManager([], "s3"),
		projectId: "p1",
		projectName: "项目一",
		engineId: "e1",
		taskId: "t1",
	});
	supervisor.call = async () => reply(["fastjson"]);
	supervisor.armTask("s3", "intervene", "auto", []);
	observe("s3", "c1", JAVA_JSON);
	await settled();
	expect(episodes).toHaveLength(1);
	expect(sent).toHaveLength(1);

	// The hour's one analysis is spent: the next card is matched, and not looked at.
	observe("s3", "c2", SHIRO_PAGE);
	await settled();
	expect(episodes).toHaveLength(1);
	expect(sent).toHaveLength(1);
	expect(logTexts()).toContain("budget: 本工程本小时的监督分析次数已用完，暂时只观察");
});

test("nothing is matched while supervision is not running, and nothing happens when no card matches", async () => {
	supervisor.call = async () => reply(["fastjson"]);
	supervisor.arm("s1", "intervene", "auto");
	// Armed, but the conversation has not started: nothing is collected.
	observe("s1", "c1", JAVA_JSON);
	expect(episodes).toEqual([]);
	expect(supervisor.view("s1")?.callCount).toBe(0);

	// A conversation whose supervision was never armed.
	supervisor.attach({ sessionId: "s2", manager: fakeManager([], "s2"), projectId: "p1", projectName: "项目一" });
	observe("s2", "c1", JAVA_JSON);
	expect(supervisor.view("s2")).toBeNull();

	supervisor.start("s1");
	observe("s1", "c2", PLAIN);
	observe("s1", "c3", PLAIN);
	await settled();
	expect(episodes).toEqual([]);
	expect(sent).toEqual([]);
	expect(logTexts().filter((line) => line.startsWith("knowledge-"))).toEqual([]);

	// A matching call with no cards in the library.
	cards = [];
	observe("s1", "c4", JAVA_JSON);
	await settled();
	expect(episodes).toEqual([]);
	expect(logTexts().filter((line) => line.startsWith("knowledge-"))).toEqual([]);
});
