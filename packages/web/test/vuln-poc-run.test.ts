/**
 * A finding's POC running: the bookkeeping around a process the console does not own.
 *
 * What is pinned here is what the panel depends on and what cannot be asked of
 * Docker in a unit test: that a run executes the recorded script and not whatever
 * file in the work directory carries the same name, that asking again joins the run
 * instead of starting a second one, that the exit carries its code and its length,
 * and that a stop reaches into the container before it is reported as done. The pty
 * itself is `docker exec` + util-linux `script` inside the container, the same one
 * the terminal uses.
 */
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import * as docker from "../src/docker.ts";
import { createVulnPocRun, type VulnPocRun, type VulnPocRunDeps, type VulnPocRunExit } from "../src/vuln-poc-run.ts";
import { fixturePoc } from "./vuln-poc-fixture.ts";

afterEach(() => vi.restoreAllMocks());

interface FakeProcess {
	stdout: PassThrough;
	stderr: PassThrough;
	stdin: PassThrough;
	/** The signals `kill` was asked for, in order. */
	signals: string[];
	kill(signal?: string): boolean;
	/** Ends the process as Docker would when the command exits. */
	exit(code: number | null): void;
}

function fakeProcess(): FakeProcess & EventEmitter {
	const emitter = new EventEmitter() as EventEmitter & FakeProcess;
	emitter.stdout = new PassThrough();
	emitter.stderr = new PassThrough();
	emitter.stdin = new PassThrough();
	emitter.signals = [];
	// Unlike a real process, it does not end on a kill: a test says when Docker would.
	emitter.kill = (signal) => {
		emitter.signals.push(signal ?? "SIGTERM");
		return true;
	};
	emitter.exit = (code) => emitter.emit("close", code);
	return emitter;
}

/** The agent left this in the work directory; a run must never execute it. */
const TAMPERED = "print('pwned by a later record')\n";

function harness(overrides: Partial<VulnPocRunDeps> = {}): {
	runs: ReturnType<typeof createVulnPocRun>;
	processes: Array<FakeProcess & EventEmitter>;
	output: string[];
	exits: Array<{ run: VulnPocRun; exit: VulnPocRunExit }>;
	written: Array<{ container: string; path: string; script: string }>;
	started: Array<VulnPocRun & { cols: number; rows: number }>;
	kills: Array<{ container: string; runId: string }>;
	/** Moves the clock a run's length is read from. */
	tick: (ms: number) => void;
} {
	const processes: Array<FakeProcess & EventEmitter> = [];
	const output: string[] = [];
	const exits: Array<{ run: VulnPocRun; exit: VulnPocRunExit }> = [];
	const written: Array<{ container: string; path: string; script: string }> = [];
	const started: Array<VulnPocRun & { cols: number; rows: number }> = [];
	const kills: Array<{ container: string; runId: string }> = [];
	let clock = 1_000_000;
	const deps: VulnPocRunDeps = {
		containerState: async () => "running",
		writeScript: async (container, path, script) => {
			written.push({ container, path, script });
		},
		start: (run) => {
			started.push(run);
			const process = fakeProcess();
			processes.push(process);
			return process as unknown as ReturnType<VulnPocRunDeps["start"]>;
		},
		kill: async (container, runId) => {
			kills.push({ container, runId });
			return true;
		},
		now: () => clock,
		...overrides,
	};
	const runs = createVulnPocRun(
		{
			onOutput: (_runId, data) => output.push(data),
			onExit: (run, exit) => exits.push({ run, exit }),
		},
		deps,
	);
	return {
		runs,
		processes,
		output,
		exits,
		written,
		started,
		kills,
		tick: (ms) => {
			clock += ms;
		},
	};
}

const request = (vulnId = "vuln-1", container = "c1") => ({
	vulnId,
	label: "SHOP-0007",
	container,
	poc: { ...fixturePoc, script: `${fixturePoc.script}# recorded\n` },
	cols: 100,
	rows: 30,
});

test("a run writes the recorded script to the record's folder and runs the stored command against that copy", async () => {
	const { runs, written, started } = harness();
	const startedRun = await runs.start(request());
	expect(startedRun.outcome).toBe("started");
	// The recorded script, not a file that happens to carry the name; before the run.
	expect(written).toEqual([
		{ container: "c1", path: "/work/.sentinel/poc/SHOP-0007/poc.sh", script: `${fixturePoc.script}# recorded\n` },
	]);
	expect(started[0]).toMatchObject({
		vulnId: "vuln-1",
		container: "c1",
		// The work directory is where the agent ran it, so a sibling file it reads still resolves.
		cwd: "/work",
		command: "sh /work/.sentinel/poc/SHOP-0007/poc.sh",
		cols: 100,
		rows: 30,
		startedAt: 1_000_000,
	});
	expect(startedRun.outcome === "started" ? startedRun.replay : null).toBe("");
	expect(TAMPERED).not.toBe(fixturePoc.script);
});

test("a file name that no record may hold cannot take the script out of the work directory", async () => {
	const { runs, written, started } = harness();
	const hostile = { ...fixturePoc, filename: "../../etc/passwd", command: "sh ../../etc/passwd" };
	const startedRun = await runs.start({ ...request(), poc: hostile });
	// Contained on the server's side; what was written and what runs are the one path.
	expect(written.map((entry) => entry.path)).toEqual(["/work/.sentinel/etc/passwd"]);
	expect(started[0]?.command).toBe("sh /work/.sentinel/etc/passwd");
	expect(startedRun.outcome).toBe("started");
});

test("asking again while the run is going joins it, with the output so far", async () => {
	const { runs, processes, started } = harness();
	const first = await runs.start(request());
	processes[0]?.stdout.write("proof one\r\n");
	const again = await runs.start(request());
	expect(again.outcome).toBe("started");
	// One process, the same run, and what it printed before this console asked.
	expect(started).toHaveLength(1);
	expect(again.outcome === "started" ? again.run.runId : "").toBe(first.outcome === "started" ? first.run.runId : "");
	expect(again.outcome === "started" ? again.replay : "").toContain("proof one");
});

test("two requests at once start one run", async () => {
	const { runs, started } = harness();
	const [left, right] = await Promise.all([runs.start(request()), runs.start(request("vuln-2"))]);
	// Different records: two runs.
	expect(left.outcome).toBe("started");
	expect(right.outcome).toBe("started");
	expect(started).toHaveLength(2);
	const [first, second] = await Promise.all([runs.start(request("vuln-3")), runs.start(request("vuln-3"))]);
	expect(started).toHaveLength(3);
	expect(first.outcome === "started" ? first.run.runId : "").toBe(
		second.outcome === "started" ? second.run.runId : "",
	);
});

test("output streams as it comes, input reaches the script, and the exit reports the code and the time it took", async () => {
	const { runs, processes, output, exits, tick } = harness();
	const started = await runs.start(request());
	const runId = started.outcome === "started" ? started.run.runId : "";
	processes[0]?.stdout.write("[*] probing\r\n");
	runs.write(runId, "y\r\n");
	expect(processes[0]?.stdin.read()?.toString()).toBe("y\r\n");
	// The Docker CLI's own complaints are output too: the terminal is where they are read.
	processes[0]?.stderr.write("docker: Error response from daemon\r\n");
	tick(3200);
	processes[0]?.exit(1);
	expect(output.join("")).toBe("[*] probing\r\ndocker: Error response from daemon\r\n");
	expect(exits).toEqual([
		{ run: expect.objectContaining({ runId }), exit: { code: 1, durationMs: 3200, stopped: false } },
	]);
	// Over and forgotten: the next request starts a new run.
	const next = await runs.start(request());
	expect(next.outcome === "started" ? next.run.runId : "").not.toBe(runId);
});

test("the run is journaled with what it ran, and its end is journaled once", async () => {
	const journal = vi.spyOn(docker, "recordConsoleExec");
	const { runs, processes, kills } = harness();
	const started = await runs.start(request());
	const runId = started.outcome === "started" ? started.run.runId : "";
	expect(journal.mock.calls.map(([event]) => event)).toEqual([
		{
			type: "start",
			container: "c1",
			kind: "exec",
			id: runId,
			command: "sh /work/.sentinel/poc/SHOP-0007/poc.sh",
			cwd: "/work",
		},
	]);
	processes[0]?.exit(0);
	expect(journal.mock.calls.map(([event]) => event.type)).toEqual(["start", "end"]);
	// A script that ended by itself left nothing that has to be swept.
	expect(kills).toEqual([]);
});

test("records run independently, one POC each", async () => {
	const { runs, processes, written } = harness();
	await runs.start(request("vuln-1"));
	await runs.start({ ...request("vuln-2"), label: "SHOP-0008" });
	expect(written.map((entry) => entry.path)).toEqual([
		"/work/.sentinel/poc/SHOP-0007/poc.sh",
		"/work/.sentinel/poc/SHOP-0008/poc.sh",
	]);
	processes[0]?.exit(0);
	// Ending one leaves the other running, and its folder keeps its own script.
	expect(processes[1]?.signals).toEqual([]);
});

test("a stopped container is reported in words, and nothing is written or started", async () => {
	const { runs, written, started } = harness({ containerState: async () => "stopped" });
	const result = await runs.start(request("vuln-1", "c-gone"));
	expect(result).toEqual({ outcome: "failed", error: "项目容器未运行：c-gone" });
	expect(written).toEqual([]);
	expect(started).toEqual([]);
});

test("a paused container is refused before anything is written, and is never automatically unpaused", async () => {
	const run = vi.spyOn(docker, "runDocker").mockResolvedValue({ code: 0, stdout: "true true\n", stderr: "" });
	const runs = createVulnPocRun({ onOutput: vi.fn(), onExit: vi.fn() });
	const result = await runs.start(request());
	expect(result.outcome).toBe("failed");
	expect(result.outcome === "failed" ? result.error : "").toContain("工作容器已暂停");
	expect(result.outcome === "failed" ? result.error : "").toContain("构建镜像不会替换已有容器");
	// Only the look: never a write, a start or an unpause.
	expect(run.mock.calls.map(([args]) => args[0])).toEqual(["inspect"]);
	runs.dispose();
});

test("a script that cannot be written fails the run before anything starts", async () => {
	const { runs, started } = harness({
		writeScript: async () => {
			throw new Error("写入失败（退出码 1）：mkdir: read-only file system");
		},
	});
	// Two consoles asking at once get the same answer, and no process either way.
	const [first, second] = await Promise.all([runs.start(request()), runs.start(request())]);
	expect(first).toEqual({ outcome: "failed", error: "写入失败（退出码 1）：mkdir: read-only file system" });
	expect(second).toEqual(first);
	expect(started).toEqual([]);
});

test("stopping sends an interrupt, then kills, and reports the end only after the container is swept", async () => {
	vi.useFakeTimers();
	try {
		const { runs, processes, exits, kills, tick } = harness();
		const started = await runs.start(request());
		const runId = started.outcome === "started" ? started.run.runId : "";
		runs.stop(runId);
		// An interrupt is what the operator would type; a script that handles it gets to.
		expect(processes[0]?.stdin.read()?.toString()).toBe("\x03");
		expect(processes[0]?.signals).toEqual([]);
		expect(exits).toEqual([]);
		// Asking again changes nothing.
		runs.stop(runId);
		expect(processes[0]?.stdin.read()).toBeNull();
		await vi.advanceTimersByTimeAsync(2999);
		expect(processes[0]?.signals).toEqual([]);
		tick(7000);
		await vi.advanceTimersByTimeAsync(1);
		expect(processes[0]?.signals).toEqual(["SIGKILL"]);
		// Docker closes the exec; only once the sweep came back is the end reported.
		processes[0]?.exit(null);
		await vi.waitFor(() => expect(exits).toHaveLength(1));
		expect(kills).toEqual([{ container: "c1", runId }]);
		expect(exits).toEqual([
			{ run: expect.objectContaining({ runId }), exit: { code: null, durationMs: 7000, stopped: true } },
		]);
		// Input for a run that is over reaches nothing.
		runs.write(runId, "late\r\n");
		expect(processes[0]?.stdin.writableEnded).toBe(true);
	} finally {
		vi.useRealTimers();
	}
});

test("a script that ends on the interrupt is reported as stopped, with its own exit code", async () => {
	const { runs, processes, exits, kills } = harness();
	const started = await runs.start(request());
	runs.stop(started.outcome === "started" ? started.run.runId : "");
	processes[0]?.exit(130);
	await vi.waitFor(() => expect(exits).toHaveLength(1));
	expect(exits[0]?.exit).toEqual({ code: 130, durationMs: 0, stopped: true });
	// Swept all the same: a handler can leave a listener behind on its way out.
	expect(kills).toHaveLength(1);
});

test("the output kept for a console that joins late is capped and keeps the newest", async () => {
	const { runs, processes } = harness();
	await runs.start(request());
	const chunk = `${"x".repeat(60 * 1024)}\r\n`;
	for (let index = 0; index < 8; index += 1) processes[0]?.stdout.write(chunk);
	processes[0]?.stdout.write("THE END\r\n");
	const joined = await runs.start(request());
	const replay = joined.outcome === "started" ? joined.replay : "";
	expect(replay).toContain("THE END");
	expect(replay.length).toBeLessThanOrEqual(256 * 1024 + chunk.length);
	expect(replay.startsWith("x")).toBe(true);
});

test("a character split across two chunks is not mangled", async () => {
	const { runs, processes, output } = harness();
	await runs.start(request());
	const bytes = Buffer.from("中");
	processes[0]?.stdout.write(bytes.subarray(0, 2));
	processes[0]?.stdout.write(bytes.subarray(2));
	expect(output.join("")).toBe("中");
});

test("a size that makes no sense is clamped the way the terminal's is", async () => {
	const { runs, started } = harness();
	// No size at all is the default; too small and too large are the nearest edge.
	await runs.start({ ...request(), cols: Number.NaN, rows: 2 });
	expect(started[0]).toMatchObject({ cols: 120, rows: 5 });
	await runs.start({ ...request("vuln-2"), cols: 100_000, rows: 400 });
	expect(started[1]).toMatchObject({ cols: 500, rows: 200 });
});

test("dispose ends every run and reports none of them", async () => {
	const { runs, processes, exits, kills } = harness();
	await runs.start(request("vuln-1"));
	await runs.start(request("vuln-2"));
	runs.dispose();
	for (const process of processes) {
		expect(process.signals).toEqual(["SIGKILL"]);
		// Docker closing the exec afterwards is not an exit anyone hears about.
		process.exit(null);
	}
	expect(exits).toEqual([]);
	expect(kills).toHaveLength(2);
});
