/**
 * The operator's terminals: one persistent shell per project, in its container
 * or directly on the host for a local executor.
 *
 * It is a real pty, because much of what a shell is used for during an engagement is
 * interactive — `nc -lvnp`, `top`, `ssh -t`, meterpreter — and a line-based
 * `docker exec` can run none of it. The pty is created *inside* the container by
 * util-linux `script`, which is already in the toolbox image; that keeps the console
 * free of a native module (it ships as a single-file binary on three platforms) and
 * needs no second image.
 *
 * Each project keeps its own shell. Closing the panel does not end a shell — watching
 * a listener is the point — so each output is kept in a ring buffer and replayed when
 * its panel reopens.
 * Nothing here is audited or gated: it is the operator's own shell, not a tool call.
 */

import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { TextDecoder } from "node:util";
import { getShellConfig } from "@earendil-works/pi-coding-agent";
import { recordConsoleExec, runDocker } from "./docker.ts";
import { getServerLanguage, t } from "./i18n.ts";
import type { SentinelExecutorKind } from "./protocol.ts";

/** Scrollback kept for a panel that was closed and reopened. */
const BUFFER_LIMIT = 256 * 1024;

/** Size used when the panel has not measured itself yet. */
const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 30;

/** The shell a fresh pty runs; `bash` when the image has it, `sh` otherwise. */
const SHELL = "stty rows {rows} cols {cols}; command -v bash >/dev/null 2>&1 && exec bash; exec sh";

export interface SentinelTerminalSession {
	status: "running" | "exited";
	projectId: string;
	projectName: string;
	container: string;
	cols: number;
	rows: number;
	startedAt: number;
	/** Exit code once the shell is gone; null while it runs. */
	code: number | null;
}

export type TerminalOpenResult =
	/** Attached to a live shell (created here, or reopened after the panel closed). */
	{ outcome: "opened"; session: SentinelTerminalSession; replay: string } | { outcome: "failed"; error: string };

export interface TerminalHooks {
	onOutput(projectId: string, data: string): void;
	onExit(projectId: string, code: number | null): void;
}

export interface TerminalDeps {
	/** Paused containers cannot accept docker exec, even when Running is true. */
	containerState(container: string): Promise<"running" | "paused" | "stopped">;
	/** Starts the shell; injectable so the bookkeeping is testable without Docker. */
	start(
		container: string,
		cols: number,
		rows: number,
		terminalId?: string,
		workdir?: string,
	): ChildProcessWithoutNullStreams;
	/** Starts the shell on the host; injectable for the same reason as start. */
	startLocal?(workdir: string, cols: number, rows: number, terminalId?: string): LocalShellProcess;
	now(): number;
}

export interface LocalShellProcess extends ChildProcessWithoutNullStreams {
	/** True when the host shell is attached without a pty and needs local echo/line editing. */
	localLineMode?: boolean;
	/** The pipe shell is its own process group, so closing also ends running commands. */
	localProcessGroup?: boolean;
}

export interface Terminal {
	open(input: {
		projectId: string;
		projectName: string;
		container: string;
		/** Project directory inside the container; defaults to /work. */
		containerRoot?: string;
		executorKind?: SentinelExecutorKind;
		/** Project directory on the host, for a local terminal. */
		workDir?: string;
		cols: number;
		rows: number;
	}): Promise<TerminalOpenResult>;
	write(projectId: string, data: string): void;
	close(projectId: string): void;
	session(projectId: string): SentinelTerminalSession | null;
	sessions(): SentinelTerminalSession[];
	dispose(): void;
}

interface Live {
	session: SentinelTerminalSession;
	child: ChildProcessWithoutNullStreams;
	decoder: TextDecoder;
	chunks: string[];
	length: number;
	/** Project directory the shell opens in; tied to the session like the container. */
	containerRoot: string;
	/** The host shell has no pty: echo and edit input in the console instead. */
	lineMode: boolean;
	pending: string;
	history: string[];
	historyIndex: number;
	escape: string;
	lineStart: boolean;
}

function clamp(value: number, low: number, high: number, fallback: number): number {
	if (!Number.isFinite(value)) return fallback;
	return Math.min(high, Math.max(low, Math.trunc(value)));
}

/**
 * Why a paused container is refused, and where its pausing is undone. Shared with
 * the POC run, which meets the same container: pausing is deliberate, so nothing
 * here unpauses it to get a shell or a run.
 */
export function pausedContainerError(container: string): string {
	return getServerLanguage() === "en"
		? `Project work container is paused: ${container}. Check Execution & Audit → Egress management, then start or rebuild the work container on the Projects page; building an image does not replace existing containers.`
		: `项目工作容器已暂停：${container}。请到「执行与审计 → 出网管理」查看原因，再到「项目」页启动或重建工作容器；构建镜像不会替换已有容器。`;
}

function spawnShell(
	container: string,
	cols: number,
	rows: number,
	terminalId?: string,
	workdir = "/work",
): ChildProcessWithoutNullStreams {
	const command = SHELL.replace("{rows}", String(rows)).replace("{cols}", String(cols));
	// `script` gives the shell a pty inside the container; `-q` keeps its own banner
	// off the screen, `-f` flushes so output is not held back in blocks, and the
	// `/dev/null` typescript file is what util-linux wants as an argument.
	return spawn(
		"docker",
		[
			"exec",
			"-i",
			"-e",
			"TERM=xterm-256color",
			...(terminalId ? ["-e", `SENTINEL_TERMINAL_ID=${terminalId}`] : []),
			"-w",
			workdir,
			container,
			"script",
			"-qfc",
			command,
			"/dev/null",
		],
		{ stdio: ["pipe", "pipe", "pipe"] },
	);
}

function ptyAvailable(kind: "script" | "expect"): boolean {
	// macOS has /bin/sh but no /bin/true, so probe with a POSIX shell builtin.
	const command = kind === "script" ? "true" : "spawn -noecho /bin/sh -c true\nexpect eof";
	const args = kind === "script" ? ["-qfc", command, "/dev/null"] : ["-c", command];
	const probe = spawnSync(kind === "script" ? "script" : "expect", args, {
		encoding: "utf8",
		timeout: 3000,
		windowsHide: true,
	});
	return probe.status === 0 && !probe.error && !String(probe.stderr ?? "").trim();
}

let cachedLocalShellMode: "script" | "expect" | "pipe" | undefined;

function localShellMode(): "script" | "expect" | "pipe" {
	if (cachedLocalShellMode) return cachedLocalShellMode;
	if (process.platform === "linux" && ptyAvailable("script")) cachedLocalShellMode = "script";
	else if (process.platform === "darwin" && ptyAvailable("expect")) cachedLocalShellMode = "expect";
	else cachedLocalShellMode = "pipe";
	return cachedLocalShellMode;
}

function withLocalMode(
	child: ChildProcessWithoutNullStreams,
	lineMode: boolean,
	localProcessGroup = false,
): LocalShellProcess {
	return Object.assign(child, { localLineMode: lineMode, localProcessGroup });
}

function localShellExecutable(): string {
	if (process.platform === "win32") {
		try {
			return getShellConfig().shell;
		} catch {
			return process.env.ComSpec ?? "cmd.exe";
		}
	}
	return process.env.SHELL || "/bin/sh";
}

function spawnLocalPipe(workdir: string, cols: number, rows: number, terminalId?: string): LocalShellProcess {
	const windows = process.platform === "win32";
	const shell = localShellExecutable();
	const env = {
		...process.env,
		TERM: "xterm-256color",
		COLUMNS: String(cols),
		LINES: String(rows),
		...(terminalId ? { SENTINEL_TERMINAL_ID: terminalId } : {}),
	};
	const child = spawn(shell, [], {
		cwd: workdir,
		env,
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
		detached: !windows,
	});
	return withLocalMode(child, true, !windows);
}

function spawnLocalShell(workdir: string, cols: number, rows: number, terminalId?: string): LocalShellProcess {
	const mode = localShellMode();
	if (mode === "pipe") return spawnLocalPipe(workdir, cols, rows, terminalId);
	const env = {
		...process.env,
		TERM: "xterm-256color",
		...(terminalId ? { SENTINEL_TERMINAL_ID: terminalId } : {}),
	};
	const shell = localShellExecutable();
	if (mode === "expect") {
		const script = [
			`set rows ${rows}`,
			`set cols ${cols}`,
			"set timeout 0",
			"spawn -noecho $env(SENTINEL_LOCAL_SHELL)",
			"stty rows $rows columns $cols",
			"interact",
		].join("\n");
		return withLocalMode(
			spawn("expect", ["-c", script], {
				cwd: workdir,
				env: { ...env, SENTINEL_LOCAL_SHELL: shell },
				stdio: ["pipe", "pipe", "pipe"],
				windowsHide: true,
			}),
			false,
		);
	}
	const quoted = `'${shell.replaceAll("'", "'\\''")}'`;
	const command = `stty rows ${rows} cols ${cols}; exec ${quoted}`;
	return withLocalMode(
		spawn("script", ["-qfc", command, "/dev/null"], {
			cwd: workdir,
			env,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		}),
		false,
	);
}

/**
 * Whether a container can take a `docker exec`: a paused one cannot, even while
 * Docker reports it as Running. Shared with the POC run, which execs the same way.
 */
export async function containerState(container: string): Promise<"running" | "paused" | "stopped"> {
	const state = await runDocker(["inspect", "-f", "{{.State.Running}} {{.State.Paused}}", container], {
		timeoutMs: 15000,
	});
	if (state.code !== 0) return "stopped";
	if (state.stdout.trim() === "true true") return "paused";
	return state.stdout.trim() === "true false" ? "running" : "stopped";
}

const defaultDeps: TerminalDeps = {
	containerState,
	start: spawnShell,
	startLocal: spawnLocalShell,
	now: () => Date.now(),
};

export function createTerminal(hooks: TerminalHooks, deps: TerminalDeps = defaultDeps): Terminal {
	const live = new Map<string, Live>();
	const startLocal = deps.startLocal ?? spawnLocalShell;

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

	const stop = (entry: Live | undefined): void => {
		if (!entry) return;
		// Marked before the kill so the close handler below knows this exit was
		// deliberate: the panel already learned about it from `terminal_state closed`
		// and would otherwise print "process exited" over the reset screen.
		entry.session.status = "exited";
		entry.child.stdin.end();
		const local = entry.child as LocalShellProcess;
		if (entry.lineMode && local.localProcessGroup && local.pid) {
			try {
				process.kill(-local.pid, "SIGTERM");
				return;
			} catch {
				// The process group has already ended; fall back to the shell handle.
			}
		}
		entry.child.kill("SIGTERM");
	};

	const start = (input: {
		projectId: string;
		projectName: string;
		container: string;
		containerRoot?: string;
		executorKind?: SentinelExecutorKind;
		workDir?: string;
		cols: number;
		rows: number;
	}): Live => {
		const terminalId = randomUUID();
		const local = input.executorKind === "local";
		const containerRoot = local ? (input.workDir ?? "") : (input.containerRoot ?? "/work");
		if (!local) {
			// A shell the operator opened has no end to report: what they start in it is theirs to keep.
			recordConsoleExec({ type: "start", container: input.container, kind: "terminal", id: terminalId });
		}
		const child = local
			? startLocal(containerRoot, input.cols, input.rows, terminalId)
			: deps.start(input.container, input.cols, input.rows, terminalId, containerRoot);
		const entry: Live = {
			session: {
				status: "running",
				projectId: input.projectId,
				projectName: input.projectName,
				container: input.container,
				cols: input.cols,
				rows: input.rows,
				startedAt: deps.now(),
				code: null,
			},
			child,
			containerRoot,
			// A chunk boundary can fall inside a multi-byte character; the streaming
			// decoder keeps the tail until the rest arrives.
			decoder: new TextDecoder("utf-8"),
			chunks: [],
			length: 0,
			lineMode: local && (child as LocalShellProcess).localLineMode === true,
			pending: "",
			history: [],
			historyIndex: 0,
			escape: "",
			lineStart: false,
		};
		const onData = (chunk: Buffer): void => {
			const text = entry.decoder.decode(chunk, { stream: true });
			append(entry, text);
			hooks.onOutput(entry.session.projectId, text);
		};
		child.stdout.on("data", onData);
		// The Docker CLI's own failures ("no such container", "container is not
		// running") arrive here; showing them in the terminal beats a silent panel.
		child.stderr.on("data", onData);
		child.stdin.on("error", () => {
			// The shell may exit before the last keystroke is written; the exit code
			// is what the panel reports.
		});
		child.on("error", (error) => {
			append(entry, `\r\n${String(error)}\r\n`);
			hooks.onOutput(entry.session.projectId, `\r\n${String(error)}\r\n`);
		});
		child.on("close", (code) => {
			const deliberate = entry.session.status === "exited";
			entry.session.status = "exited";
			entry.session.code = code;
			if (!deliberate) hooks.onExit(entry.session.projectId, code);
		});
		if (entry.lineMode) {
			const intro = `\x1b[2m${containerRoot}\x1b[0m\r\n$ `;
			append(entry, intro);
			hooks.onOutput(entry.session.projectId, intro);
		}
		return entry;
	};

	/** Echo and edit input locally when the host shell is a plain pipe. */
	const writeLineMode = (entry: Live, data: string): void => {
		let output = "";
		const emit = (text: string): void => {
			if (!text) return;
			output += text;
		};
		const setLine = (line: string): void => {
			entry.pending = line;
			entry.lineStart = false;
			emit(`\r\x1b[K$ ${line}`);
		};
		const handleEscape = (sequence: string): void => {
			if (sequence === "\x1b[A") {
				if (entry.historyIndex > 0) {
					entry.historyIndex -= 1;
					setLine(entry.history[entry.historyIndex] ?? "");
				}
				return;
			}
			if (sequence === "\x1b[B") {
				if (entry.historyIndex < entry.history.length) {
					entry.historyIndex += 1;
					setLine(entry.history[entry.historyIndex] ?? "");
				}
				return;
			}
			if (sequence === "\x1b[C" || sequence === "\x1b[D") return;
		};
		for (let index = 0; index < data.length; index += 1) {
			const char = data[index] ?? "";
			if (entry.escape) {
				entry.escape += char;
				if (/[A-Za-z~]$/.test(entry.escape)) {
					const sequence = entry.escape;
					entry.escape = "";
					handleEscape(sequence);
				}
				continue;
			}
			if (char === "\x1b") {
				entry.escape = char;
				continue;
			}
			if (char === "\r" || char === "\n") {
				if (char === "\r" && data[index + 1] === "\n") index += 1;
				const line = entry.pending;
				if (line.trim()) {
					if (entry.history[entry.history.length - 1] !== line) entry.history.push(line);
					if (entry.history.length > 200) entry.history.shift();
				}
				entry.historyIndex = entry.history.length;
				entry.pending = "";
				emit("\r\n");
				entry.child.stdin.write(`${line}\n`);
				entry.lineStart = true;
				continue;
			}
			if (char === "\x7f" || char === "\b") {
				const chars = Array.from(entry.pending);
				if (chars.length > 0) {
					chars.pop();
					entry.pending = chars.join("");
					emit("\b \b");
				}
				continue;
			}
			if (char === "\x03") {
				emit("^C\r\n");
				if (entry.pending) {
					entry.pending = "";
				} else {
					const local = entry.child as LocalShellProcess;
					if (entry.lineMode && local.localProcessGroup && local.pid) {
						try {
							process.kill(-local.pid, "SIGINT");
						} catch {
							// The command already finished.
						}
					} else {
						entry.child.kill("SIGINT");
					}
				}
				entry.lineStart = true;
				continue;
			}
			if (char === "\t") {
				if (entry.lineStart) {
					entry.lineStart = false;
					emit("$ ");
				}
				entry.pending += "\t";
				emit("\t");
				continue;
			}
			if (char >= " ") {
				if (entry.lineStart) {
					entry.lineStart = false;
					emit("$ ");
				}
				entry.pending += char;
				emit(char);
			}
		}
		if (!output) return;
		append(entry, output);
		hooks.onOutput(entry.session.projectId, output);
	};

	return {
		async open(input) {
			const cols = clamp(input.cols, 20, 500, DEFAULT_COLS);
			const rows = clamp(input.rows, 5, 200, DEFAULT_ROWS);
			const local = input.executorKind === "local";
			if (local && !input.workDir) return { outcome: "failed", error: t("项目工作目录不可用，终端不可用") };
			if (!local) {
				const state = await deps.containerState(input.container);
				if (state === "paused") return { outcome: "failed", error: pausedContainerError(input.container) };
				if (state !== "running") {
					return { outcome: "failed", error: t("项目容器未运行：{container}", { container: input.container }) };
				}
			}

			const existing = live.get(input.projectId);
			if (
				existing?.session.status === "running" &&
				existing.session.container === input.container &&
				existing.containerRoot === (local ? (input.workDir ?? "") : (input.containerRoot ?? "/work"))
			) {
				return { outcome: "opened", session: existing.session, replay: replay(existing) };
			}
			if (existing) {
				// An exited shell, or a replaced project container, has nothing to preserve.
				stop(existing);
				live.delete(input.projectId);
			}
			const entry = start({ ...input, cols, rows });
			live.set(input.projectId, entry);
			return { outcome: "opened", session: entry.session, replay: "" };
		},

		write(projectId, data) {
			const entry = live.get(projectId);
			if (!entry || entry.session.status !== "running" || entry.child.stdin.destroyed) return;
			if (entry.lineMode) {
				writeLineMode(entry, data);
				return;
			}
			entry.child.stdin.write(data);
		},

		close(projectId) {
			const entry = live.get(projectId);
			if (!entry) return;
			stop(entry);
			live.delete(projectId);
		},

		session(projectId) {
			return live.get(projectId)?.session ?? null;
		},

		sessions() {
			return [...live.values()].map((entry) => entry.session);
		},

		dispose() {
			for (const entry of live.values()) stop(entry);
			live.clear();
		},
	};
}
