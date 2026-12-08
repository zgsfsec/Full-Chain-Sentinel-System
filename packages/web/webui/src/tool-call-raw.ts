/**
 * Raw content of a tool call, the way a settled step shows it.
 *
 * A finished step used to keep only a one-line summary of its arguments, so a
 * long command lost its tail and every other tool lost everything except its
 * path. The arguments are already in the transcript, so the expanded row can
 * show them verbatim: the whole command for shell calls, indented JSON for the
 * rest.
 */

/** Argument keys that carry a shell command; these rows show the command in full. */
const COMMAND_KEYS = ["command", "cmd", "script"] as const;

/** The command a call runs, when its arguments carry one. */
export function commandArgument(args: Record<string, unknown> | undefined): string | undefined {
	if (!args) return undefined;
	for (const key of COMMAND_KEYS) {
		const value = args[key];
		if (typeof value === "string") return value;
	}
	return undefined;
}

/**
 * Full text of a call: the complete command, or every argument as indented
 * JSON. Empty when the transcript has no arguments for the call.
 */
export function rawCallText(args: Record<string, unknown> | undefined): string {
	if (!args) return "";
	return commandArgument(args) ?? JSON.stringify(args, null, 2);
}
