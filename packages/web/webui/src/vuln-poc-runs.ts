/**
 * What the console knows about the POC runs it has seen.
 *
 * A run's output arrives as many small messages, one per chunk. Routing that
 * through React state would re-render the page per chunk, so it is kept the way
 * the terminal's is: the socket handler hands each chunk to the run here, and the
 * panel showing that run is told. Only a run beginning or ending changes the
 * snapshot React reads — the drawer's 「上次运行」 line and the run bar are made of
 * those, and of nothing in between.
 *
 * A finished run stays here, with its output, until the page is reloaded or the
 * record runs again: 「查看输出」 after the terminal overlay was closed reads it from
 * here. The server keeps only the output of a run still going, for a console that
 * joins one late.
 */

import { effectivePocCommand, pocRunElapsed, pocRunDuration, pocScriptPath } from "../../src/poc-run-shared.ts";
import { t } from "./i18n.ts";
import type { SentinelServerMessage, SentinelVulnerability } from "./types.ts";

// The two formatters are read by the drawer and by the panel. They come through
// here so the one import from the server's code stays at this level, where
// `server-imports.test.ts` follows it.
export { pocRunElapsed, pocRunDuration };

export type VulnPocRunInfo = Omit<Extract<SentinelServerMessage, { type: "vuln_poc_started" }>, "type" | "replay">;
export type VulnPocRunExit = Omit<Extract<SentinelServerMessage, { type: "vuln_poc_exit" }>, "type" | "runId">;

/** A run as the page shows it: what it runs, and how it ended once it did. */
export interface VulnPocRunView {
	info: VulnPocRunInfo;
	/** Null while the script is running. */
	exit: VulnPocRunExit | null;
}

export interface VulnPocRunsSnapshot {
	byRun: Readonly<Record<string, VulnPocRunView>>;
	/** The newest run seen of each record, by record id. */
	lastOf: Readonly<Record<string, string>>;
}

/** The newest run of a record, read from a snapshot. */
export function lastRunOf(snapshot: VulnPocRunsSnapshot, vulnId: string): VulnPocRunView | null {
	const runId = snapshot.lastOf[vulnId];
	return runId ? (snapshot.byRun[runId] ?? null) : null;
}

/** What the run bar of the terminal overlay says about the run. */
export type PocRunBar = "starting" | "failed" | "live" | "over" | "none";

/**
 * The one thing the run bar says, from what the overlay knows:
 *
 * - `asked`: it has asked the server for a start that no run has answered yet;
 * - `startToken`: how many starts it was opened for — the first is measured before it is asked;
 * - `failure`: why the last start began nothing, cleared as soon as another is asked for;
 * - `view`: the newest run of the record, which stays on screen while a new start is on its way.
 *
 * Only one of these is the case at a time. A re-run that is on its way is a start, not
 * the result still on the screen; one that began nothing is not that result either.
 */
export function pocRunBar(asked: boolean, startToken: number, failure: string | null, view: VulnPocRunView | null): PocRunBar {
	if (failure) return "failed";
	if (asked || (startToken > 0 && !view)) return "starting";
	if (!view) return "none";
	return view.exit ? "over" : "live";
}

/** What the store tells the terminal showing a run. Output is not in the snapshot: it comes one event per chunk. */
export type VulnPocRunEvent =
	| { kind: "started"; runId: string; vulnId: string }
	| { kind: "output"; runId: string; data: string };

/** Output kept for 「查看输出」 once the overlay is closed: as much as the server keeps for a console that joins late. */
const OUTPUT_LIMIT = 256 * 1024;

/** The command a run of this record executes — the stored one, pointing at the copy of the script the run writes. Null without a POC. */
export function pocRunCommand(vuln: SentinelVulnerability): string | null {
	if (!vuln.poc) return null;
	return effectivePocCommand(vuln.poc.command, pocScriptPath(vuln.label, vuln.poc.filename), vuln.poc.filename);
}

/** The folder a run writes the record's script to, for the confirmation. Null without a POC. */
export function pocRunFolder(vuln: SentinelVulnerability): string | null {
	if (!vuln.poc) return null;
	const path = pocScriptPath(vuln.label, vuln.poc.filename);
	return path.slice(0, path.lastIndexOf("/"));
}

/**
 * What the traffic audit is searched for on a record's behalf: the host of its target.
 *
 * A target is free text — "host, URL, IP:port or service" is what the submission tool
 * asks for — and the audit's search is matched against each record's host, path and
 * query. So a URL gives its hostname and `host:port/path` gives the host. Anything
 * else gives nothing: the page then opens unfiltered, and not on a search that
 * cannot match.
 */
export function pocRunTrafficQuery(target: string): string {
	const trimmed = target.trim();
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
		try {
			return hostShape(new URL(trimmed).hostname);
		} catch {
			return "";
		}
	}
	// Without a scheme, the part before any path or query is the host. `host:port`
	// gives the host; an IPv6 address is colons all through and is left as it is.
	const authority = trimmed.split(/[/?#]/)[0] ?? "";
	const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(authority);
	const withPort = /^([^:]+):\d+$/.exec(authority);
	return hostShape(bracketed?.[1] ?? withPort?.[1] ?? authority);
}

/** A host, with the brackets an IPv6 address is written with left off — the audit keeps the address bare; empty for anything that is not a host. */
function hostShape(host: string): string {
	const bare = host.replace(/^\[|\]$/g, "");
	return /^[\p{L}\p{N}._:-]+$/u.test(bare) ? bare : "";
}

/** Terminal colour and cursor codes removed, for the clipboard and for reading a failure. */
export function stripAnsi(text: string): string {
	return text
		// CSI sequences: colour, cursor movement, screen clearing.
		.replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, "")
		// The rest of the escape sequences: OSC titles, character-set switches.
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b[@-Z\\-_]/g, "");
}

/** What a failed run most often is, read off its own last lines: a Python script whose module the container lacks. */
export function diagnosePocFailure(output: string): { title: string; fix: string } | null {
	const found = /ModuleNotFoundError: No module named '([\w.]+)'/.exec(stripAnsi(output));
	// pip installs the top-level package: `requests.auth` is not a package of its own.
	const name = found?.[1]?.split(".")[0];
	if (!name) return null;
	return { title: t("脚本依赖 {name}，项目容器里没有安装", { name }), fix: `pip install ${name}` };
}

export class VulnPocRuns {
	private readonly infos = new Map<string, VulnPocRunInfo>();
	private readonly exits = new Map<string, VulnPocRunExit>();
	private readonly outputs = new Map<string, string>();
	private readonly newest = new Map<string, string>();
	/** Readers of the snapshot: React, through `subscribe`. */
	private readonly subscribers = new Set<() => void>();
	/** The terminal showing a run, told of each chunk. */
	private readonly listeners = new Set<(event: VulnPocRunEvent) => void>();
	private current: VulnPocRunsSnapshot = { byRun: {}, lastOf: {} };

	/** For `useSyncExternalStore`: the same function every time, and a new value only when a run began or ended. */
	readonly subscribe = (listener: () => void): (() => void) => {
		this.subscribers.add(listener);
		return () => {
			this.subscribers.delete(listener);
		};
	};

	readonly snapshot = (): VulnPocRunsSnapshot => this.current;

	/** The terminal showing a run subscribes with this; returns the unsubscribe function for its effect cleanup. */
	onEvent(listener: (event: VulnPocRunEvent) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	/** A run is live, in this console or in another. `replay` is what it printed before this console knew of it. */
	started(message: Extract<SentinelServerMessage, { type: "vuln_poc_started" }>): void {
		const info: VulnPocRunInfo = {
			runId: message.runId,
			vulnId: message.vulnId,
			command: message.command,
			cwd: message.cwd,
			startedAt: message.startedAt,
		};
		// A run this console already follows keeps what it has: it has every chunk,
		// which is at least what the server's buffer holds.
		if (!this.infos.has(info.runId)) {
			this.infos.set(info.runId, info);
			this.outputs.set(info.runId, message.replay ?? "");
		}
		this.newest.set(info.vulnId, info.runId);
		this.publish();
		for (const listener of this.listeners) listener({ kind: "started", runId: info.runId, vulnId: info.vulnId });
	}

	output(runId: string, data: string): void {
		// Output of a run this console never saw begin — the page reloaded while it
		// was going — has nowhere to go; asking to run joins it with its scrollback.
		// Nor after its exit: the server sends the exit last.
		if (!this.infos.has(runId) || this.exits.has(runId)) return;
		const kept = `${this.outputs.get(runId) ?? ""}${data}`;
		this.outputs.set(runId, kept.length > OUTPUT_LIMIT ? kept.slice(-OUTPUT_LIMIT) : kept);
		for (const listener of this.listeners) listener({ kind: "output", runId, data });
	}

	exited(runId: string, exit: VulnPocRunExit): void {
		if (!this.infos.has(runId) || this.exits.has(runId)) return;
		this.exits.set(runId, exit);
		this.publish();
	}

	view(runId: string): VulnPocRunView | null {
		const info = this.infos.get(runId);
		return info ? { info, exit: this.exits.get(runId) ?? null } : null;
	}

	/** The newest run of a record: the finished one 「查看输出」 shows, or the one still going. */
	last(vulnId: string): VulnPocRunView | null {
		const runId = this.newest.get(vulnId);
		return runId ? (this.view(runId) ?? null) : null;
	}

	outputOf(runId: string): string {
		return this.outputs.get(runId) ?? "";
	}

	/** Forget every run, in a snapshot React reads as none. */
	clear(): void {
		this.infos.clear();
		this.exits.clear();
		this.outputs.clear();
		this.newest.clear();
		this.publish();
	}

	private publish(): void {
		const byRun: Record<string, VulnPocRunView> = {};
		for (const [runId, info] of this.infos) byRun[runId] = { info, exit: this.exits.get(runId) ?? null };
		this.current = { byRun, lastOf: Object.fromEntries(this.newest) };
		for (const subscriber of this.subscribers) subscriber();
	}
}
