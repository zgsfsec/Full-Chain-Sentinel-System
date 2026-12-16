/**
 * Running a finding's POC: one process per run, in the record's project container.
 *
 * The hub keeps a record's script with the record, and the file the agent left in
 * the work directory is not that script any more: the agent can edit it, and the
 * next record that picks the same name overwrites it. So a run first writes the
 * recorded script to the record's own folder, and runs the stored command with the
 * script's name pointing at that copy.
 *
 * The run is a process of its own rather than a command typed into the operator's
 * shell. That shell may be busy with a listener, and a command typed into it would
 * become the listener's input. It gets a pty the way the terminal does — created
 * inside the container by util-linux `script` — so that a script which asks a
 * question can be answered, and so that a run has a beginning and an end with an
 * exit code.
 *
 * A record runs one POC at a time. Asking again while its run is still going joins
 * that run, with the output so far, so a console that reloaded does not start a
 * second copy.
 *
 * The operator started it, so it is neither gated nor judged: the command is
 * journaled like any other exec of the console's, the output is shown as it comes,
 * and whether it reproduced the flaw is read against the record's success criteria.
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { TextDecoder } from "node:util";
import { containerPathFor, killContainerBashProcesses, recordConsoleExec } from "./docker.ts";
import { resolveWorkPath, writeFile } from "./files.ts";
import { t } from "./i18n.ts";
import { effectivePocCommand, pocScriptPath } from "./poc-run-shared.ts";
import type { SentinelVulnPoc } from "./protocol.ts";
import { containerState, pausedContainerError } from "./terminal.ts";

/** Output kept for a console that joins a run already going. */
const BUFFER_LIMIT = 256 * 1024;

/** Size used when the terminal has not measured itself yet. */
const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 30;

/** How long a script gets to end after its interrupt before it is killed. */
const STOP_GRACE_MS = 3000;

/** One running POC, as the console shows it. */
export interface VulnPocRun {
	runId: string;
	vulnId: string;
	container: string;
	/** The stored command, pointing at the copy of the script this run wrote. */
	command: string;
	cwd: string;
	startedAt: number;
}

/** How a run ended. `stopped` says the operator ended it, not the script. */
export interface VulnPocRunExit {
	code: number | null;
	durationMs: number;
	stopped: boolean;
}

export type VulnPocStartResult =
	| { outcome: "started"; run: VulnPocRun; replay: string }
	| { outcome: "failed"; error: string };

export interface VulnPocRunHooks {
	onOutput(runId: string, data: string): void;
	onExit(run: VulnPocRun, exit: VulnPocRunExit): void;
}

export interface VulnPocRunDeps {
	/** Paused containers cannot accept docker exec, even when Running is true. */
	containerState(container: string): Promise<"running" | "paused" | "stopped">;
	/** Writes the recorded script into the record's folder, before the command runs. */
	writeScript(container: string, path: string, script: string, containerRoot?: string): Promise<void>;
	/** Starts the process; injectable so the bookkeeping is testable without Docker. */
	start(run: VulnPocRun & { cols: number; rows: number }): ChildProcessWithoutNullStreams;
	/** Kills what the run started inside the container, which outlive the console's end of it. */
	kill(container: string, runId: string): Promise<boolean>;
	now(): number;
}

export interface VulnPocRuns {
	start(input: {
		vulnId: string;
		/** The record's label; it names the folder the script is written to. */
		label: string;
		container: string;
		/** Project directory inside the container (/work/<hash>, or /work for legacy). */
		containerRoot?: string;
		poc: SentinelVulnPoc;
		cols: number;
		rows: number;
	}): Promise<VulnPocStartResult>;
	write(runId: string, data: string): void;
	stop(runId: string): void;
	dispose(): void;
}

interface Live {
	run: VulnPocRun;
	child: ChildProcessWithoutNullStreams;
	decoder: TextDecoder;
	chunks: string[];
	length: number;
	/** The operator asked for this run to stop, so its end is reported as theirs. */
	stopping: boolean;
	killTimer: ReturnType<typeof setTimeout> | undefined;
	/** The end is reported once: the close handler, a stop and a shutdown can all reach it. */
	done: boolean;
}

function clamp(value: number, low: number, high: number, fallback: number): number {
	if (!Number.isFinite(value)) return fallback;
	return Math.min(high, Math.max(low, Math.trunc(value)));
}

/**
 * `script -c` hands its command to `sh`. The stored command was written for bash,
 * which is what the agent ran it with, so it is quoted for sh and given to bash; an
 * image without bash gets sh.
 */
function shellCommand(command: string): string {
	const quoted = `'${command.replaceAll("'", `'\\''`)}'`;
	return `command -v bash >/dev/null 2>&1 && exec bash -c ${quoted}; exec sh -c ${quoted}`;
}

function spawnRun(run: VulnPocRun & { cols: number; rows: number }): ChildProcessWithoutNullStreams {
	// `script` gives the command a pty inside the container; `-q` keeps its banner off
	// the screen, `-f` flushes so output is not held back in blocks, `-e` returns the
	// command's own exit status, and `/dev/null` is the typescript file it insists on.
	return spawn(
		"docker",
		[
			"exec",
			"-i",
			"-e",
			"TERM=xterm-256color",
			// On every process the run starts, so a stop can find them in the container.
			"-e",
			`SENTINEL_EXEC_ID=${run.runId}`,
			"-w",
			run.cwd,
			run.container,
			"script",
			"-qefc",
			`stty rows ${run.rows} cols ${run.cols}; ${shellCommand(run.command)}`,
			"/dev/null",
		],
		{ stdio: ["pipe", "pipe", "pipe"] },
	);
}

const defaultDeps: VulnPocRunDeps = {
	containerState,
	writeScript: async (container, path, script, containerRoot) => {
		await writeFile(container, path, Buffer.from(script, "utf8"), undefined, containerRoot);
	},
	start: spawnRun,
	kill: (container, runId) => killContainerBashProcesses(container, `SENTINEL_EXEC_ID=${runId}`),
	now: () => Date.now(),
};

export function createVulnPocRun(hooks: VulnPocRunHooks, deps: VulnPocRunDeps = defaultDeps): VulnPocRuns {
	const live = new Map<string, Live>();
	/** Starts still under way, by record: a second request joins one instead of racing it. */
	const starting = new Map<string, Promise<VulnPocStartResult>>();

	const forVuln = (vulnId: string): Live | undefined =>
		[...live.values()].find((entry) => entry.run.vulnId === vulnId);

	const replay = (entry: Live): string => entry.chunks.join("");

	const append = (entry: Live, text: string): void => {
		if (!text) return;
		entry.chunks.push(text);
		entry.length += text.length;
		// Trim whole chunks so the buffer never splits an escape sequence.
		while (entry.length > BUFFER_LIMIT && entry.chunks.length > 1) {
			const dropped = entry.chunks.shift();
			entry.length -= dropped?.length ?? 0;
		}
	};

	/** The run is over: journal its end and report it, once and only after the container is clean. */
	const finish = (entry: Live, exit: VulnPocRunExit): void => {
		if (entry.done) return;
		entry.done = true;
		clearTimeout(entry.killTimer);
		live.delete(entry.run.runId);
		recordConsoleExec({ type: "end", container: entry.run.container, id: entry.run.runId, endedAt: deps.now() });
		try {
			hooks.onExit(entry.run, exit);
		} catch (error) {
			// What the exit is noted for must not break the runs still going.
			console.error("[sentinel-server] POC 运行结束的处理失败:", error);
		}
	};

	const launch = (run: VulnPocRun & { cols: number; rows: number }): Live => {
		// Journaled with what it runs, which the operator's shell cannot be: its
		// commands are typed, this one is the record's.
		recordConsoleExec({
			type: "start",
			container: run.container,
			kind: "exec",
			id: run.runId,
			command: run.command,
			cwd: run.cwd,
		});
		const child = deps.start(run);
		const entry: Live = {
			run,
			child,
			// A chunk boundary can fall inside a multi-byte character; the streaming
			// decoder keeps the tail until the rest arrives.
			decoder: new TextDecoder("utf-8"),
			chunks: [],
			length: 0,
			stopping: false,
			killTimer: undefined,
			done: false,
		};
		const onData = (chunk: Buffer): void => {
			const text = entry.decoder.decode(chunk, { stream: true });
			append(entry, text);
			hooks.onOutput(run.runId, text);
		};
		child.stdout.on("data", onData);
		// The Docker CLI's own failures ("no such container", "container is not
		// running") arrive here; in the output is where the operator looks for them.
		child.stderr.on("data", onData);
		child.stdin.on("error", () => {
			// The script may exit before the last keystroke is written; the exit is
			// what the console reports.
		});
		child.on("error", (error) => {
			const text = `\r\n${String(error)}\r\n`;
			append(entry, text);
			hooks.onOutput(run.runId, text);
		});
		child.on("close", (code) => {
			const exit: VulnPocRunExit = { code, durationMs: deps.now() - run.startedAt, stopped: entry.stopping };
			if (!entry.stopping) {
				finish(entry, exit);
				return;
			}
			// A stopped run is swept before it is reported: a script can leave a
			// listener behind that the interrupt never reached. Killing the console's
			// end of it does not reach into the container.
			void deps.kill(run.container, run.runId).then(() => finish(entry, exit));
		});
		return entry;
	};

	const begin = async (input: Parameters<VulnPocRuns["start"]>[0]): Promise<VulnPocStartResult> => {
		const state = await deps.containerState(input.container);
		if (state === "paused") return { outcome: "failed", error: pausedContainerError(input.container) };
		if (state !== "running") {
			return { outcome: "failed", error: t("项目容器未运行：{container}", { container: input.container }) };
		}

		// Asked for again while still going: joined, with what it printed so far.
		const existing = forVuln(input.vulnId);
		if (existing) return { outcome: "started", run: existing.run, replay: replay(existing) };

		// Contained once more on the server's side: the path is built from what the
		// record stores, and what is written and what runs are this same string.
		const containerRoot = (input.containerRoot ?? "/work").replace(/\/+$/, "") || "/work";
		const logicalScriptPath = resolveWorkPath(pocScriptPath(input.label, input.poc.filename));
		const scriptPath = containerPathFor(logicalScriptPath, containerRoot);
		try {
			await deps.writeScript(input.container, logicalScriptPath, input.poc.script, containerRoot);
		} catch (error) {
			return { outcome: "failed", error: error instanceof Error ? error.message : String(error) };
		}
		const { cols, rows } = input;
		const entry = launch({
			runId: randomUUID(),
			vulnId: input.vulnId,
			container: input.container,
			command: effectivePocCommand(input.poc.command, scriptPath, input.poc.filename),
			cwd: containerRoot,
			startedAt: deps.now(),
			cols: clamp(cols, 20, 500, DEFAULT_COLS),
			rows: clamp(rows, 5, 200, DEFAULT_ROWS),
		});
		live.set(entry.run.runId, entry);
		return { outcome: "started", run: entry.run, replay: "" };
	};

	return {
		async start(input) {
			const inFlight = starting.get(input.vulnId);
			if (!inFlight) {
				const attempt = begin(input);
				starting.set(input.vulnId, attempt);
				try {
					return await attempt;
				} finally {
					starting.delete(input.vulnId);
				}
			}
			// The first request decides: its failure is this one's, and its run is joined.
			// A run that already ended by then is not joined; a new one starts.
			const first = await inFlight;
			const joined = first.outcome === "started" ? live.get(first.run.runId) : undefined;
			if (joined) return { outcome: "started", run: joined.run, replay: replay(joined) };
			return first.outcome === "failed" ? first : begin(input);
		},

		write(runId, data) {
			const entry = live.get(runId);
			if (!entry || entry.done || entry.child.stdin.destroyed) return;
			entry.child.stdin.write(data);
		},

		stop(runId) {
			const entry = live.get(runId);
			if (!entry || entry.done || entry.stopping) return;
			entry.stopping = true;
			// An interrupt is what the operator would type into a terminal: a script
			// that cleans up after itself gets the chance to.
			entry.child.stdin.write("\x03");
			// One that ignores it is killed on the console's side. The container's
			// side is swept by the close handler, which is also what reports the end.
			entry.killTimer = setTimeout(() => {
				entry.child.stdin.end();
				entry.child.kill("SIGKILL");
			}, STOP_GRACE_MS);
		},

		dispose() {
			// The console is closing: nothing is reported, the runs are only ended.
			for (const entry of live.values()) {
				entry.done = true;
				clearTimeout(entry.killTimer);
				entry.child.stdin.end();
				entry.child.kill("SIGKILL");
				recordConsoleExec({
					type: "end",
					container: entry.run.container,
					id: entry.run.runId,
					endedAt: deps.now(),
				});
				void deps.kill(entry.run.container, entry.run.runId);
			}
			live.clear();
		},
	};
}
