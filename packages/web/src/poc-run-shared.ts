/**
 * What the server and the browser both need to know about a POC run.
 *
 * The server writes the recorded script and runs the rewritten command; the
 * browser shows both in the confirmation beforehand. They read the same three
 * functions here, so what the operator confirms is what runs, and a run's length
 * reads the same in the timeline as on screen. The module has no imports: the
 * browser loads it.
 */

/** The console's own folder in the work directory; a record's script goes under it, one folder per record. */
const POC_RUN_ROOT = "/work/.sentinel/poc";

/**
 * Where a run writes the record's script: the record's own folder, named by its
 * label. A label is the project's prefix and the record's number, so two records
 * of a project never share one.
 */
export function pocScriptPath(label: string, filename: string): string {
	// Labels are letters, digits, `-` and `_`; anything else a stored one might
	// carry becomes `_`, so it can never name a folder outside the run folder.
	const folder = label.replace(/[^\p{L}\p{N}_-]/gu, "_") || "vuln";
	return `${POC_RUN_ROOT}/${folder}/${filename}`;
}

/**
 * The stored command, pointing at the copy of the script a run wrote.
 *
 * Agents name the script by its bare name (`python3 poc.py`) or by where they
 * left it (`python3 /work/poc.py`). That file is not the record's: the work
 * directory is writable by the agent, and the next record that picks the same
 * name overwrites it. So each run writes the recorded script to its own folder
 * and runs that path. A mention that is not clearly the file — part of a longer
 * name, or behind a variable — is left alone; the command the operator confirms
 * is this one, never the stored one.
 */
export function effectivePocCommand(command: string, scriptPath: string, filename: string): string {
	const escaped = filename.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	// A mention starts at a word boundary and may carry a path (`./`, `/work/`, a
	// sub-folder); what follows must not continue the name (`poc.py.bak`).
	const mention = new RegExp(`(?<![\\w.$~/-])(?:[\\w.~/-]*\\/)?${escaped}(?![\\w.-])`, "g");
	return command.replace(mention, scriptPath);
}

/** A run's length once it is over: seconds to a decimal, minutes and seconds past a minute. */
export function pocRunDuration(durationMs: number): string {
	const seconds = Math.max(0, durationMs) / 1000;
	if (seconds < 60) return `${seconds.toFixed(1)} s`;
	const minutes = Math.floor(seconds / 60);
	return `${minutes} m ${String(Math.round(seconds - minutes * 60)).padStart(2, "0")} s`;
}

/** A run's length while it is still going, as a clock: `0:03`, `12:40`. */
export function pocRunElapsed(durationMs: number): string {
	const seconds = Math.max(0, Math.floor(durationMs / 1000));
	return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
