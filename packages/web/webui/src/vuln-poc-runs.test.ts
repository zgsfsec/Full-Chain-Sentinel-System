/**
 * What the console keeps about POC runs.
 *
 * Output is not React state here — a run prints in many small chunks — so what
 * is pinned is the split: chunks reach the terminal as events and never change
 * the snapshot, while a run beginning or ending does, once. And that a finished
 * run stays readable for 「查看输出」, with its output bounded; plus the reading
 * of a failure off the output, and the command the confirmation shows.
 */
import { expect, test } from "vitest";
import { fixturePoc } from "../../test/vuln-poc-fixture.ts";
import type { SentinelVulnerability } from "./types.ts";
import {
	diagnosePocFailure,
	type VulnPocRunEvent,
	lastRunOf,
	pocRunBar,
	pocRunCommand,
	pocRunFolder,
	pocRunTrafficQuery,
	stripAnsi,
	type VulnPocRunsSnapshot,
	VulnPocRuns,
} from "./vuln-poc-runs.ts";

const started = (runId: string, vulnId = "v1", replay?: string) => ({
	type: "vuln_poc_started" as const,
	runId,
	vulnId,
	command: "sh /work/.sentinel/poc/E2E-0001/poc.sh",
	cwd: "/work",
	startedAt: 1000,
	...(replay === undefined ? {} : { replay }),
});

const info = (runId: string, vulnId = "v1") => ({
	runId,
	vulnId,
	command: "sh /work/.sentinel/poc/E2E-0001/poc.sh",
	cwd: "/work",
	startedAt: 1000,
});

test("output reaches the terminal as it comes, and the snapshot changes only when a run begins or ends", () => {
	const runs = new VulnPocRuns();
	const events: VulnPocRunEvent[] = [];
	runs.onEvent((event) => events.push(event));
	const snapshots: VulnPocRunsSnapshot[] = [];
	runs.subscribe(() => snapshots.push(runs.snapshot()));

	// Of a run this console never saw begin: nowhere to go.
	runs.output("r1", "orphan\r\n");
	expect(events).toEqual([]);
	expect(runs.last("v1")).toBeNull();

	runs.started(started("r1"));
	runs.output("r1", "proof\r\n");
	runs.output("r1", "\x1b[32m[+] vulnerable\x1b[0m\r\n");
	expect(events).toEqual([
		{ kind: "started", runId: "r1", vulnId: "v1" },
		{ kind: "output", runId: "r1", data: "proof\r\n" },
		{ kind: "output", runId: "r1", data: "\x1b[32m[+] vulnerable\x1b[0m\r\n" },
	]);
	// Two chunks later, still the one snapshot: React has not rendered for either.
	expect(snapshots).toHaveLength(1);
	expect(runs.snapshot()).toEqual({
		byRun: { r1: { info: info("r1"), exit: null } },
		lastOf: { v1: "r1" },
	});
	// The raw output is kept as it came: the terminal takes escape codes.
	expect(runs.outputOf("r1")).toBe("proof\r\n\x1b[32m[+] vulnerable\x1b[0m\r\n");

	runs.exited("r1", { code: 0, durationMs: 3200, stopped: false });
	// The exit is reported once, however many consoles hear it twice.
	runs.exited("r1", { code: 1, durationMs: 1, stopped: false });
	expect(snapshots).toHaveLength(2);
	expect(runs.last("v1")).toEqual({ info: info("r1"), exit: { code: 0, durationMs: 3200, stopped: false } });
	// The server sends the exit last; anything after it is not kept.
	runs.output("r1", "late\r\n");
	expect(runs.outputOf("r1")).not.toContain("late");
	expect(events).toHaveLength(3);
});

test("a finished run stays readable until the record runs again, which takes its place", () => {
	const runs = new VulnPocRuns();
	runs.started(started("r1"));
	runs.output("r1", "first run\r\n");
	runs.exited("r1", { code: 0, durationMs: 10, stopped: false });
	// 「查看输出」 after the overlay was closed reads this.
	expect(runs.outputOf("r1")).toBe("first run\r\n");

	runs.started(started("r2"));
	expect(lastRunOf(runs.snapshot(), "v1")?.info.runId).toBe("r2");
	expect(runs.last("v1")?.exit).toBeNull();
	// The old one is not rewritten by the new run's output.
	expect(runs.outputOf("r1")).toBe("first run\r\n");
	expect(runs.view("r1")?.exit?.code).toBe(0);
	// Another record's runs are its own.
	expect(lastRunOf(runs.snapshot(), "v2")).toBeNull();
});

test("a run announced again is not started over: a console that follows it keeps every chunk, a late one takes the replay", () => {
	const runs = new VulnPocRuns();
	runs.started(started("r1"));
	runs.output("r1", "one\r\n");
	runs.output("r1", "two\r\n");
	// Another console asked for the same record: the server announces the run again, with its own buffer.
	runs.started(started("r1", "v1", "one\r\n"));
	expect(runs.outputOf("r1")).toBe("one\r\ntwo\r\n");

	// This console reloaded while the run was going: what the server kept is all it has.
	runs.started(started("r9", "v9", "before the reload\r\n"));
	runs.output("r9", "after\r\n");
	expect(runs.outputOf("r9")).toBe("before the reload\r\nafter\r\n");
});

test("the output kept for 「查看输出」 is bounded, and keeps the newest", () => {
	const runs = new VulnPocRuns();
	runs.started(started("r1"));
	runs.output("r1", `OLDEST${"x".repeat(200 * 1024)}\r\n`);
	runs.output("r1", `${"y".repeat(200 * 1024)}\r\n`);
	runs.output("r1", "THE END\r\n");
	const kept = runs.outputOf("r1");
	expect(kept.length).toBeLessThanOrEqual(256 * 1024);
	expect(kept.endsWith("THE END\r\n")).toBe(true);
	// The beginning is what went.
	expect(kept).not.toContain("OLDEST");
});

test("clear forgets every run, in a snapshot that says so", () => {
	const runs = new VulnPocRuns();
	runs.started(started("r1"));
	runs.exited("r1", { code: 0, durationMs: 1, stopped: false });
	runs.clear();
	expect(runs.snapshot()).toEqual({ byRun: {}, lastOf: {} });
	expect(runs.last("v1")).toBeNull();
	expect(runs.outputOf("r1")).toBe("");
});

test("the run bar says one thing: what is happening now, not what the screen still shows", () => {
	// Opened for a first start: the terminal is being measured, and nothing has been asked yet.
	expect(pocRunBar(false, 1, null, null)).toBe("starting");
	expect(pocRunBar(true, 1, null, null)).toBe("starting");
	// Answered by a run.
	expect(pocRunBar(false, 1, null, { info: info("r1"), exit: null })).toBe("live");
	const over = { info: info("r1"), exit: { code: 0, durationMs: 3200, stopped: false } };
	expect(pocRunBar(false, 1, null, over)).toBe("over");
	// A re-run is on its way. The last result is still on the screen, and is not what is happening.
	expect(pocRunBar(true, 2, null, over)).toBe("starting");
	// It began nothing: the bar says so, over that same result, as it does for a first start.
	const down = "项目容器未运行：sentinel-3f2b8c14-9d5e";
	expect(pocRunBar(true, 2, down, over)).toBe("failed");
	expect(pocRunBar(true, 1, down, null)).toBe("failed");
	// Retried: the failure went with the request.
	expect(pocRunBar(true, 2, null, over)).toBe("starting");
	// Opened only to see a run (「查看输出」): nothing is asked, so nothing is starting.
	expect(pocRunBar(false, 0, null, over)).toBe("over");
	expect(pocRunBar(false, 0, null, null)).toBe("none");
});

const record: SentinelVulnerability = {
	id: "v1",
	label: "E2E-0001",
	number: 1,
	projectId: "p1",
	projectName: "靶场",
	source: "主代理",
	title: "未授权访问",
	severity: "high",
	cvss: 7.5,
	status: "confirmed",
	target: "10.0.0.5",
	description: "描述",
	packet: "GET /",
	poc: fixturePoc,
	evidence: [],
	notes: [],
	review: { state: "queued", at: 0 },
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
	severityMismatch: false,
};

test("the confirmation shows the command that will run, and where its script goes", () => {
	// The stored command names the file the agent left; the run executes the record's own copy.
	expect(fixturePoc.command).toBe("sh poc.sh");
	expect(pocRunCommand(record)).toBe("sh /work/.sentinel/poc/E2E-0001/poc.sh");
	expect(pocRunFolder(record)).toBe("/work/.sentinel/poc/E2E-0001");
	// A record without a POC has neither.
	const { poc: _poc, ...legacy } = record;
	expect(pocRunCommand(legacy)).toBeNull();
	expect(pocRunFolder(legacy)).toBeNull();
});

test("the traffic audit is searched for the target's host, and for nothing when the target is not one", () => {
	// A URL gives its hostname, whatever port and path it names.
	expect(pocRunTrafficQuery("https://shop.example.com")).toBe("shop.example.com");
	expect(pocRunTrafficQuery("http://10.0.0.5:8080/admin?x=1")).toBe("10.0.0.5");
	// Without a scheme the host is what comes before any path, and `host:port` gives
	// the host: the audit keeps the port in a field of its own.
	expect(pocRunTrafficQuery(" shop.example.com:8443/api/order/export ")).toBe("shop.example.com");
	expect(pocRunTrafficQuery("web")).toBe("web");
	expect(pocRunTrafficQuery("[::1]:8080/x")).toBe("::1");
	// An IPv6 address is colons all through; its last group is not a port.
	expect(pocRunTrafficQuery("2001:db8::1")).toBe("2001:db8::1");
	// Not a host: no search, so the page opens on everything and not on nothing.
	expect(pocRunTrafficQuery("Apache Log4j 2.14")).toBe("");
	expect(pocRunTrafficQuery("")).toBe("");
	expect(pocRunTrafficQuery("https://")).toBe("");
});

test("escape codes are stripped for the clipboard, and a missing module is read off the output", () => {
	expect(stripAnsi("\x1b[1;32m[+] vulnerable\x1b[0m at \x1b]0;title\x07home\x1b[2K\r\n")).toBe("[+] vulnerable at home\r\n");
	// Colours around the line do not hide it; the fix names the top-level package.
	expect(
		diagnosePocFailure("Traceback…\r\n\x1b[31mModuleNotFoundError: No module named 'requests.auth'\x1b[0m\r\n"),
	).toEqual({ title: "脚本依赖 requests，项目容器里没有安装", fix: "pip install requests" });
	// Anything else is left to the output itself.
	expect(diagnosePocFailure("Connection refused")).toBeNull();
	expect(diagnosePocFailure("")).toBeNull();
});
