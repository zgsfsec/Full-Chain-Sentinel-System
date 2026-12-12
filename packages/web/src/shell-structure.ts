/**
 * What a shell command is made of, short of running it.
 *
 * A rule that matches text can be walked around: `"rm" -rf /`, `'r'm -rf /` and
 * `sudo bash -c "$(… | base64 -d)"` all run the same thing and share no useful
 * substring with `rm -rf /`. So a command is first reduced to the simple
 * commands it would run — a name, its arguments and the commands that feed it —
 * and the rules in `command-rules.ts` read that.
 *
 * It is a reader, not a shell. Both branches of an `if` are kept because which
 * one runs is not known here; wrappers (`sudo`, `timeout`, `xargs`) are opened
 * one level at a time; a literal script handed to `bash -c` or `eval`, or a
 * literal text run through `base64 -d`, is read as commands of its own.
 * Whatever depends on a value that exists only at run time is marked `dynamic`
 * rather than guessed. Depth and length are capped, and past a cap the analysis
 * says `opaque` instead of pretending to have read everything.
 */

/** How deep text inside text is read: `$(…)`, `bash -c`, a decoded payload. */
const MAX_DEPTH = 3;
/** Past this the text is not read; the analysis says `opaque` instead of guessing. */
const MAX_COMMAND_CHARS = 200_000;
/** Decoded text is read only up to this size, so a short command cannot unfold into a huge one. */
const MAX_DECODED_CHARS = 64 * 1024;
/** How far back a decoder's input is followed before the text is called unknown. */
const MAX_CHAIN = 8;

export interface ShellWord {
	/** Quotes and escapes removed; expansions are left as written (`$HOME`). */
	text: string;
	/** The word as it was written. */
	raw: string;
	/** Holds an expansion or an unquoted glob, so its value exists only at run time. */
	dynamic: boolean;
}

export interface ShellCommand {
	/** argv[0] with the directory dropped, so `/bin/rm` reads as `rm`; null for an expansion or a glob. */
	name: string | null;
	/** argv[0] as read. */
	commandWord: ShellWord;
	/** argv[1..]. */
	args: ShellWord[];
	/** `VAR=value` words written before the command. */
	assigns: ShellWord[];
	/** Commands whose output reaches this one through a pipe, `$(…)`, backticks or `<(…)`. */
	fedBy: ShellCommand[];
	/** Where `>`, `>>` and their variants write. */
	outputs: ShellWord[];
	/** Where `<` and its variants read. */
	inputs: ShellWord[];
	/** The text of a `<<` heredoc or a `<<<` here-string that feeds the command. */
	stdinText: string | null;
	/** True when that text holds an expansion, so it is not known until run time. */
	stdinDynamic: boolean;
	/** The script the command was handed as text: `bash -c`, `python -c`, `eval`, or a heredoc. */
	inlineScript: ShellWord | null;
	/** The name, or the script it runs, exists only at run time. */
	dynamic: boolean;
}

export interface ShellAnalysis {
	/** The command as it was written. */
	text: string;
	/** Every command that would run: wrappers, the contents of literal inline scripts and decoded text included. */
	commands: ShellCommand[];
	/** The text stops inside a quote, a substitution or a heredoc. */
	incomplete: boolean;
	/** Some text was not read: a nesting or length limit was reached. */
	opaque: boolean;
}

interface AnalysisFlags {
	incomplete: boolean;
	opaque: boolean;
}

interface ScanResult {
	/** Commands read here; their wrappers, inline scripts and decoded text are opened afterwards. */
	raw: ShellCommand[];
	/** Commands that came out of a `$(…)`, a backtick or a `<(…)`, read in full by a nested reader. */
	ready: ShellCommand[];
}

interface Heredoc {
	delimiter: string;
	stripTabs: boolean;
	text: string | null;
}

/** A command while it is still being read. */
interface Draft {
	words: ShellWord[];
	outputs: ShellWord[];
	inputs: ShellWord[];
	hereWords: ShellWord[];
	heredocs: Heredoc[];
	/** Commands read out of `$(…)`, backticks and `<(…)` inside this command's words. */
	substitutions: ShellCommand[];
}

function newDraft(): Draft {
	return { words: [], outputs: [], inputs: [], hereWords: [], heredocs: [], substitutions: [] };
}

function isBlank(ch: string): boolean {
	return ch === " " || ch === "\t" || ch === "\r";
}

/** The list or pipeline operator at `index`, or null when another character starts there. */
function operatorAt(source: string, index: number): string | null {
	if (source.startsWith(";;&", index)) return ";;&";
	const two = source.slice(index, index + 2);
	if (two === ";;" || two === ";&" || two === "&&" || two === "||" || two === "|&") return two;
	const ch = source.charAt(index);
	return ch === ";" || ch === "&" || ch === "|" ? ch : null;
}

function isAssignment(word: ShellWord): boolean {
	return /^[A-Za-z_][A-Za-z0-9_]*=/.test(word.raw);
}

/** The program a command word runs, with its directory dropped. */
function nameOf(word: ShellWord): string | null {
	if (word.dynamic) return null;
	const base = word.text.slice(word.text.lastIndexOf("/") + 1);
	return base === "" ? null : base;
}

/** `~`, `$HOME` and `${HOME}` as the directory they stand for in a container that runs as root. */
export function homeNormalized(path: string): string {
	return path
		.replace(/^~(?=\/|$)/, "/root")
		.replace(/^\$\{HOME\}(?=\/|$)/, "/root")
		.replace(/^\$HOME(?=\/|$)/, "/root");
}

/** Whether a command carries an option: `-r` also inside `-rf`, or a long `--recursive`. */
export function hasFlag(command: ShellCommand, short: string, ...long: string[]): boolean {
	for (const arg of command.args) {
		if (arg.text === "--") return false;
		if (long.includes(arg.text)) return true;
		if (arg.text.startsWith("-") && !arg.text.startsWith("--") && arg.text !== "-") {
			if (arg.text.slice(1).includes(short)) return true;
		}
	}
	return false;
}

/** Whether one of the command's arguments is exactly this word (`-delete`, `--`, `-exec`). */
export function hasWord(command: ShellCommand, ...words: string[]): boolean {
	return command.args.some((arg) => words.includes(arg.text));
}

const SHELL_NAMES: ReadonlySet<string> = new Set([
	"sh",
	"bash",
	"dash",
	"zsh",
	"ksh",
	"mksh",
	"ash",
	"yash",
	"fish",
	"tcsh",
	"csh",
]);

export function isShell(name: string | null): boolean {
	return name !== null && SHELL_NAMES.has(name);
}

/**
 * Commands that run another command. Opening them one level at a time is what
 * lets a rule written for `rm` also see `sudo timeout 10 rm`. The value lists
 * the short options that take their value as a separate word.
 */
const WRAPPER_OPTION_VALUES: Readonly<Record<string, readonly string[]>> = {
	sudo: ["-u", "-g", "-h", "-p", "-C", "-r", "-t", "-T", "-D", "-R", "-U"],
	doas: ["-u", "-C"],
	exec: ["-a"],
	stdbuf: ["-i", "-o", "-e"],
	nice: ["-n"],
	ionice: ["-c", "-n", "-p"],
	xargs: ["-I", "-n", "-P", "-d", "-E", "-s", "-L", "-a"],
	env: ["-u", "-C"],
	timeout: [],
};

const WRAPPERS: ReadonlySet<string> = new Set([
	...Object.keys(WRAPPER_OPTION_VALUES),
	"nohup",
	"setsid",
	"command",
	"builtin",
	"time",
	"chroot",
	"busybox",
	"toybox",
]);

/** Long options that take their value as a separate word (`--user root`). */
const WRAPPER_LONG_OPTION_VALUES: ReadonlySet<string> = new Set([
	"--user",
	"--group",
	"--host",
	"--prompt",
	"--close-from",
	"--role",
	"--type",
	"--other-user",
	"--chdir",
	"--chroot",
	"--command-timeout",
	"--adjustment",
	"--unset",
	"--max-args",
	"--max-procs",
	"--max-lines",
	"--max-chars",
	"--replace",
	"--delimiter",
	"--eof",
	"--arg-file",
]);

/** Interpreters that take their script as one argument, and the option that introduces it. */
const SCRIPT_FLAG: Readonly<Record<string, string>> = {
	sh: "-c",
	bash: "-c",
	dash: "-c",
	zsh: "-c",
	ksh: "-c",
	mksh: "-c",
	ash: "-c",
	yash: "-c",
	python: "-c",
	python2: "-c",
	python3: "-c",
	perl: "-e",
	ruby: "-e",
	node: "-e",
	nodejs: "-e",
	php: "-r",
	lua: "-e",
	powershell: "-c",
	pwsh: "-c",
};

/** Options before the script that take their value as a separate word (`bash -o pipefail -c`). */
const SCRIPT_OPTION_VALUES: ReadonlySet<string> = new Set(["-o", "-O", "-W", "-X", "-r", "-I", "-C"]);
const SCRIPT_LONG_OPTION_VALUES: ReadonlySet<string> = new Set([
	"--rcfile",
	"--init-file",
	"--require",
	"--check-select",
	"--exclude",
	"--include",
]);

class Scanner {
	private readonly source: string;
	private readonly depth: number;
	private readonly flags: AnalysisFlags;
	private index = 0;
	/** Commands read here, wrappers and inline scripts still closed. */
	private readonly commands: ShellCommand[] = [];
	/** Commands that came out of a substitution, already read in full. */
	private readonly expanded: ShellCommand[] = [];
	/** The command before the `|`, waiting to become the next command's input. */
	private pendingPipe: ShellCommand | null = null;
	/** The last command closed on this line, so `(a; b) | c` still finds what feeds `c`. */
	private lastClosed: ShellCommand | null = null;
	/** Inside the header of `for … do` / `select … do`, which is not a command. */
	private skipUntilDo = false;
	private inCase = false;
	/** Inside a `case` item's pattern list, which is not a command either. */
	private casePattern = false;
	private heredocsPending: Heredoc[] = [];

	constructor(source: string, depth: number, flags: AnalysisFlags) {
		this.source = source;
		this.depth = depth;
		this.flags = flags;
	}

	scan(): ScanResult {
		let draft = newDraft();
		for (;;) {
			this.skipBlanks();
			if (this.index >= this.source.length) break;
			const ch = this.source.charAt(this.index);
			if (ch === "\n") {
				// The heredoc bodies follow this newline and belong to the command before it.
				this.index += 1;
				this.readHeredocBodies();
				this.close(draft);
				draft = newDraft();
				this.pendingPipe = null;
				this.lastClosed = null;
				continue;
			}
			if (ch === "#") {
				this.skipComment();
				continue;
			}
			// `&>` and `&>>` are redirections; a bare `&` is a list operator.
			if (this.source.startsWith("&>", this.index)) {
				this.readRedirection(draft);
				continue;
			}
			const operator = operatorAt(this.source, this.index);
			if (operator !== null) {
				this.index += operator.length;
				const finished = this.close(draft);
				draft = newDraft();
				// `(a; b) | c` and `if x; then y; fi | c`: the pipe starts at the last command closed.
				this.pendingPipe = operator === "|" || operator === "|&" ? (finished ?? this.lastClosed) : null;
				if (this.inCase && (operator === ";;" || operator === ";&" || operator === ";;&")) this.casePattern = true;
				continue;
			}
			if (ch === "(") {
				this.index += 1;
				// `name() {` declares a function: the name is not a command.
				if (this.skipBlanksAhead() === ")") {
					draft.words = [];
					this.index += 1;
				}
				this.close(draft);
				draft = newDraft();
				continue;
			}
			if (ch === ")") {
				this.index += 1;
				this.close(draft);
				draft = newDraft();
				this.pendingPipe = null;
				if (this.inCase) this.casePattern = false;
				continue;
			}
			if ((ch === "<" || ch === ">") && this.source.charAt(this.index + 1) !== "(") {
				this.readRedirection(draft);
				continue;
			}
			if (ch >= "0" && ch <= "9" && /^\d+[<>]/.test(this.source.slice(this.index, this.index + 4))) {
				this.readRedirection(draft);
				continue;
			}
			draft.words.push(this.readWord(draft));
		}
		this.readHeredocBodies();
		this.close(draft);
		return { raw: this.commands, ready: this.expanded };
	}

	/** Skip spaces, tabs and escaped newlines. */
	private skipBlanks(): void {
		for (;;) {
			const ch = this.source.charAt(this.index);
			if (isBlank(ch)) this.index += 1;
			else if (this.source.startsWith("\\\n", this.index)) this.index += 2;
			else return;
		}
	}

	/** Skip blanks and return the character that follows. */
	private skipBlanksAhead(): string {
		this.skipBlanks();
		return this.source.charAt(this.index);
	}

	private skipComment(): void {
		const end = this.source.indexOf("\n", this.index);
		this.index = end === -1 ? this.source.length : end;
	}

	/**
	 * Close the command being read. Returns it, or null when it held no command
	 * (a keyword, or assignments and redirections only). What its `$(…)` ran is
	 * kept either way.
	 */
	private close(draft: Draft): ShellCommand | null {
		this.expanded.push(...draft.substitutions);
		const pipeFrom = this.pendingPipe;
		this.pendingPipe = null;
		let words = draft.words;
		for (;;) {
			const head = words[0];
			if (head === undefined || head.dynamic) break;
			const keyword = head.text;
			if (keyword === "do" && this.skipUntilDo) {
				this.skipUntilDo = false;
				words = words.slice(1);
				continue;
			}
			if (this.skipUntilDo) return null;
			if (keyword === "esac") {
				this.inCase = false;
				this.casePattern = false;
				return null;
			}
			if (this.inCase && this.casePattern) return null;
			if (keyword === "for" || keyword === "select") {
				this.skipUntilDo = true;
				return null;
			}
			if (keyword === "case") {
				this.inCase = true;
				this.casePattern = true;
				return null;
			}
			if (keyword === "function") {
				// `function name {`: the name is not a command either.
				words = words[1] !== undefined && !words[1].dynamic ? words.slice(2) : words.slice(1);
				continue;
			}
			if (
				keyword === "if" ||
				keyword === "then" ||
				keyword === "else" ||
				keyword === "elif" ||
				keyword === "while" ||
				keyword === "until" ||
				keyword === "do" ||
				keyword === "coproc" ||
				keyword === "!" ||
				keyword === "in" ||
				keyword === "{" ||
				keyword === "}"
			) {
				words = words.slice(1);
				continue;
			}
			if (keyword === "fi" || keyword === "done") return null;
			break;
		}
		let first = 0;
		for (;;) {
			const word = words[first];
			if (word === undefined || !isAssignment(word)) break;
			first += 1;
		}
		const rest = words.slice(first);
		const commandWord = rest[0];
		if (commandWord === undefined) return null;
		const heredocs = draft.heredocs.map((heredoc) => heredoc.text ?? "").filter((text) => text !== "");
		const hereStrings = draft.hereWords.map((word) => word.text);
		const stdinParts = hereStrings.length > 0 ? hereStrings : heredocs;
		const command: ShellCommand = {
			name: nameOf(commandWord),
			commandWord,
			args: rest.slice(1),
			assigns: words.slice(0, first),
			fedBy: pipeFrom === null ? [...draft.substitutions] : [pipeFrom, ...draft.substitutions],
			outputs: draft.outputs,
			inputs: draft.inputs,
			stdinText: stdinParts.length > 0 ? stdinParts.join("\n") : null,
			stdinDynamic: draft.hereWords.some((word) => word.dynamic),
			inlineScript: null,
			dynamic: commandWord.dynamic,
		};
		this.commands.push(command);
		this.lastClosed = command;
		return command;
	}

	/** Read one word: everything up to the next blank or operator, with quotes and escapes removed. */
	private readWord(draft: Draft): ShellWord {
		const start = this.index;
		let text = "";
		let dynamic = false;
		let bracket = false;
		while (this.index < this.source.length) {
			const ch = this.source.charAt(this.index);
			// `<(…)` and `>(…)` are process substitutions, i.e. part of the word.
			const redirection = (ch === "<" || ch === ">") && this.source.charAt(this.index + 1) !== "(";
			if (
				isBlank(ch) ||
				ch === "\n" ||
				ch === "(" ||
				ch === ")" ||
				redirection ||
				operatorAt(this.source, this.index) !== null
			) {
				break;
			}
			if (ch === "\\") {
				const next = this.source.charAt(this.index + 1);
				if (next === "") {
					this.index += 1;
					this.flags.incomplete = true;
					continue;
				}
				if (next === "\n") {
					this.index += 2;
					continue;
				}
				text += next;
				this.index += 2;
				continue;
			}
			if (ch === "'") {
				text += this.readSingleQuoted();
				continue;
			}
			if (ch === '"') {
				const quoted = this.readDoubleQuoted(draft);
				text += quoted.text;
				dynamic = dynamic || quoted.dynamic;
				continue;
			}
			if (ch === "$") {
				if (this.source.charAt(this.index + 1) === "'") {
					text += this.readAnsiC();
					continue;
				}
				const expansion = this.readExpansion(draft);
				if (expansion === null) {
					text += "$";
					this.index += 1;
					continue;
				}
				text += expansion;
				dynamic = true;
				continue;
			}
			if (ch === "`") {
				this.readBacktick(draft);
				dynamic = true;
				text += "`…`";
				continue;
			}
			if ((ch === "<" || ch === ">") && this.source.charAt(this.index + 1) === "(") {
				this.index += 1;
				this.addSubstitution(draft, this.readParenthesized());
				dynamic = true;
				text += `${ch}(…)`;
				continue;
			}
			// An unquoted glob is not known until run time. A lone `[` is the test command.
			if (ch === "*" || ch === "?") dynamic = true;
			else if (ch === "[") bracket = true;
			else if (ch === "]" && bracket) dynamic = true;
			text += ch;
			this.index += 1;
		}
		return { text, raw: this.source.slice(start, this.index), dynamic };
	}

	/** A redirection: its operator and where it points. `<<` only queues the body, which follows the line. */
	private readRedirection(draft: Draft): void {
		const digits = /^\d*/.exec(this.source.slice(this.index, this.index + 4))?.[0] ?? "";
		this.index += digits.length;
		const operator = REDIRECTION_OPERATORS.find((candidate) => this.source.startsWith(candidate, this.index)) ?? "";
		this.index += operator.length;
		this.skipBlanks();
		if (operator === "<<" || operator === "<<-") {
			const delimiter = this.readWord(draft);
			const heredoc: Heredoc = {
				delimiter: delimiter.text || delimiter.raw,
				stripTabs: operator === "<<-",
				text: null,
			};
			if (heredoc.delimiter === "") this.flags.incomplete = true;
			draft.heredocs.push(heredoc);
			this.heredocsPending.push(heredoc);
			return;
		}
		if (operator === "<<<") {
			draft.hereWords.push(this.readWord(draft));
			return;
		}
		if (operator === "") {
			this.index += 1;
			return;
		}
		// `2>&1`, `>&2` and `<&-` name a file descriptor, not a file.
		const fdStart = this.index;
		const hasAmpersand = this.source.charAt(this.index) === "&";
		this.index += hasAmpersand ? 1 : 0;
		let digitsSeen = 0;
		while (/[0-9-]/.test(this.source.charAt(this.index))) {
			this.index += 1;
			digitsSeen += 1;
		}
		if ((hasAmpersand && digitsSeen > 0) || (operator.endsWith("&") && digitsSeen > 0)) {
			const raw = this.source.slice(fdStart, this.index);
			this.direct(draft, operator, { text: `&${raw.replace(/^&/, "")}`, raw, dynamic: false });
			return;
		}
		this.index = fdStart;
		this.direct(draft, operator, this.readWord(draft));
	}

	/** Record where a redirection points; `<>` opens its file both ways. */
	private direct(draft: Draft, operator: string, target: ShellWord): void {
		if (operator.includes(">")) draft.outputs.push(target);
		if (operator.includes("<")) draft.inputs.push(target);
	}

	/** The bodies of the heredocs queued so far; they start on the line after their `<<`. */
	private readHeredocBodies(): void {
		const pending = this.heredocsPending;
		this.heredocsPending = [];
		for (const heredoc of pending) {
			let body = "";
			let closed = false;
			while (this.index < this.source.length) {
				const end = this.source.indexOf("\n", this.index);
				const line = end === -1 ? this.source.slice(this.index) : this.source.slice(this.index, end);
				this.index = end === -1 ? this.source.length : end + 1;
				const candidate = heredoc.stripTabs ? line.replace(/^\t+/, "") : line;
				if (candidate === heredoc.delimiter) {
					closed = true;
					break;
				}
				body += `${line}\n`;
			}
			if (!closed) this.flags.incomplete = true;
			heredoc.text = body;
		}
	}

	/** `index` is at the opening quote. */
	private readSingleQuoted(): string {
		this.index += 1;
		const end = this.source.indexOf("'", this.index);
		if (end === -1) {
			const text = this.source.slice(this.index);
			this.index = this.source.length;
			this.flags.incomplete = true;
			return text;
		}
		const text = this.source.slice(this.index, end);
		this.index = end + 1;
		return text;
	}

	/** `index` is at the opening quote. Without a draft, what it holds is only skipped. */
	private readDoubleQuoted(draft: Draft | null): { text: string; dynamic: boolean } {
		this.index += 1;
		let text = "";
		let dynamic = false;
		for (;;) {
			const ch = this.source.charAt(this.index);
			if (ch === "") {
				this.flags.incomplete = true;
				return { text, dynamic };
			}
			if (ch === '"') {
				this.index += 1;
				return { text, dynamic };
			}
			if (ch === "\\") {
				const next = this.source.charAt(this.index + 1);
				if (next === "$" || next === "`" || next === '"' || next === "\\") {
					text += next;
					this.index += 2;
				} else if (next === "\n") {
					this.index += 2;
				} else {
					text += ch;
					this.index += 1;
				}
				continue;
			}
			if (ch === "$") {
				const expansion = this.readExpansion(draft);
				if (expansion === null) {
					text += "$";
					this.index += 1;
				} else {
					text += expansion;
					dynamic = true;
				}
				continue;
			}
			if (ch === "`") {
				this.readBacktick(draft);
				dynamic = true;
				text += "`…`";
				continue;
			}
			text += ch;
			this.index += 1;
		}
	}

	/** `$'…'` at `index`; the escapes are already text, so they are decoded. */
	private readAnsiC(): string {
		this.index += 2;
		let raw = "";
		for (;;) {
			const ch = this.source.charAt(this.index);
			if (ch === "") {
				this.flags.incomplete = true;
				break;
			}
			if (ch === "'") {
				this.index += 1;
				break;
			}
			if (ch === "\\" && this.source.charAt(this.index + 1) !== "") {
				raw += this.source.slice(this.index, this.index + 2);
				this.index += 2;
				continue;
			}
			raw += ch;
			this.index += 1;
		}
		return decodeEscapes(raw);
	}

	/**
	 * `index` is at `$`. Returns how the expansion should be written in the
	 * word, or null when the `$` is literal. A `$(…)` is read as commands.
	 */
	private readExpansion(draft: Draft | null): string | null {
		const next = this.source.charAt(this.index + 1);
		if (next === "(") {
			// `$((…))` is arithmetic: it runs nothing.
			if (this.source.charAt(this.index + 2) === "(") {
				const end = this.source.indexOf("))", this.index + 3);
				if (end === -1) {
					this.index = this.source.length;
					this.flags.incomplete = true;
				} else this.index = end + 2;
				return "$((…))";
			}
			this.index += 1;
			this.addSubstitution(draft, this.readParenthesized());
			return "$(…)";
		}
		if (next === "{") {
			const start = this.index;
			this.index += 1;
			this.readBraced();
			return this.source.slice(start, this.index);
		}
		const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(this.source.slice(this.index + 1, this.index + 64))?.[0];
		if (name !== undefined && name !== "") {
			this.index += name.length + 1;
			return `$${name}`;
		}
		if ("@#*?$!0123456789-".includes(next)) {
			this.index += 2;
			return `$${next}`;
		}
		return null;
	}

	/** `index` is at the opening `(`; returns what was inside. */
	private readParenthesized(): string | null {
		this.index += 1;
		const start = this.index;
		let depth = 1;
		while (this.index < this.source.length) {
			const ch = this.source.charAt(this.index);
			if (ch === "\\") {
				this.index += 2;
				continue;
			}
			if (ch === "'") {
				this.readSingleQuoted();
				continue;
			}
			if (ch === '"') {
				this.readDoubleQuoted(null);
				continue;
			}
			if (ch === "`") {
				this.readBacktick(null);
				continue;
			}
			this.index += 1;
			if (ch === "(") depth += 1;
			else if (ch === ")") {
				depth -= 1;
				if (depth === 0) return this.source.slice(start, this.index - 1);
			}
		}
		this.flags.incomplete = true;
		return this.source.slice(start, this.source.length);
	}

	/** `index` is at the opening backtick. */
	private readBacktick(draft: Draft | null): void {
		this.index += 1;
		const start = this.index;
		for (;;) {
			const ch = this.source.charAt(this.index);
			if (ch === "") {
				this.flags.incomplete = true;
				break;
			}
			if (ch === "\\") {
				this.index += 2;
				continue;
			}
			this.index += 1;
			if (ch === "`") break;
		}
		if (draft !== null) this.addSubstitution(draft, this.source.slice(start, this.index - 1));
	}

	/** `index` is at the `{` of a `${…}`. The parameter is not evaluated, only skipped. */
	private readBraced(): void {
		this.index += 1;
		let depth = 1;
		while (this.index < this.source.length) {
			const ch = this.source.charAt(this.index);
			if (ch === "\\") {
				this.index += 2;
				continue;
			}
			if (ch === "'") {
				this.readSingleQuoted();
				continue;
			}
			if (ch === '"') {
				this.readDoubleQuoted(null);
				continue;
			}
			if (ch === "`") {
				this.readBacktick(null);
				continue;
			}
			this.index += 1;
			if (ch === "{") depth += 1;
			else if (ch === "}") {
				depth -= 1;
				if (depth === 0) return;
			}
		}
		this.flags.incomplete = true;
	}

	private addSubstitution(draft: Draft | null, inner: string | null): void {
		if (draft === null || inner === null || inner.trim() === "") return;
		const nested = analyzeCommand(inner, this.depth + 1);
		this.flags.incomplete = this.flags.incomplete || nested.incomplete;
		this.flags.opaque = this.flags.opaque || nested.opaque;
		draft.substitutions.push(...nested.commands);
	}
}

/** Longest first, so `<<<` is not read as `<<` followed by `<`. */
const REDIRECTION_OPERATORS: readonly string[] = [
	"<<<",
	"&>>",
	"<<-",
	"<>",
	">&",
	"<&",
	">>",
	">|",
	"&>",
	"<<",
	">",
	"<",
];

/** bash's `$'…'` and `printf` escapes, as far as they turn into text. */
function decodeEscapes(text: string): string {
	const simple: Readonly<Record<string, string>> = {
		a: "\x07",
		b: "\b",
		e: "\x1b",
		E: "\x1b",
		f: "\f",
		n: "\n",
		r: "\r",
		t: "\t",
		v: "\v",
		"\\": "\\",
		"'": "'",
		'"': '"',
		"?": "?",
	};
	return text.replace(
		/\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|[0-7]{1,3}|[abefnrtvE\\'"?])/g,
		(match, body: string) => {
			if (body.startsWith("x") || body.startsWith("u") || body.startsWith("U")) {
				const point = Number.parseInt(body.slice(1), 16);
				return Number.isFinite(point) && point <= 0x10ffff ? String.fromCodePoint(point) : match;
			}
			if (/^[0-7]/.test(body)) return String.fromCharCode(Number.parseInt(body, 8));
			return simple[body] ?? match;
		},
	);
}

/** The command a wrapper runs, or null when it has none. */
function innerOfWrapper(command: ShellCommand): ShellCommand | null {
	const name = command.name;
	if (name === null) return null;
	let positional = 0;
	let index = 0;
	while (index < command.args.length) {
		const arg = command.args[index];
		if (arg === undefined) break;
		if (!arg.dynamic && arg.text === "--") {
			index += 1;
			break;
		}
		if (!arg.dynamic && arg.text.startsWith("-") && arg.text !== "-") {
			index += 1;
			const takesValue = arg.text.startsWith("--")
				? !arg.text.includes("=") && WRAPPER_LONG_OPTION_VALUES.has(arg.text)
				: (WRAPPER_OPTION_VALUES[name]?.includes(arg.text) ?? false);
			if (takesValue) index += 1;
			continue;
		}
		if (name === "env" && isAssignment(arg)) {
			index += 1;
			continue;
		}
		// `timeout 10 cmd` and `chroot /dir cmd`: the first word is the wrapper's own.
		if ((name === "timeout" || name === "chroot") && positional === 0) {
			positional += 1;
			index += 1;
			continue;
		}
		break;
	}
	const rest = command.args.slice(index);
	const word = rest[0];
	if (word === undefined) return null;
	return {
		name: nameOf(word),
		commandWord: word,
		args: rest.slice(1),
		assigns: [],
		fedBy: command.fedBy,
		outputs: command.outputs,
		inputs: command.inputs,
		stdinText: command.stdinText,
		stdinDynamic: command.stdinDynamic,
		inlineScript: null,
		dynamic: word.dynamic,
	};
}

/**
 * The script a command was handed as text, when it was handed as text: the
 * argument of `bash -c`, `python -c`, `perl -e`, the words of `eval`, the
 * argument of `su -c`, or a heredoc an interpreter reads.
 */
function inlineScriptOf(command: ShellCommand): ShellWord | null {
	const name = command.name;
	if (name === null) return null;
	if (name === "eval") {
		if (command.args.length === 0) return null;
		return {
			text: command.args.map((word) => word.text).join(" "),
			raw: command.args.map((word) => word.raw).join(" "),
			dynamic: command.args.some((word) => word.dynamic),
		};
	}
	// `su [-] [user] -c cmd`: the command is the argument of `-c`; without it `su` opens a shell.
	if (name === "su") {
		const at = command.args.findIndex((arg) => !arg.dynamic && arg.text === "-c");
		return at === -1 ? null : (command.args[at + 1] ?? null);
	}
	const flag = SCRIPT_FLAG[name];
	if (flag === undefined) return null;
	let index = 0;
	while (index < command.args.length) {
		const arg = command.args[index];
		if (arg === undefined) return null;
		if (arg.dynamic) {
			index += 1;
			continue;
		}
		if (arg.text === "--") return null;
		if (arg.text === flag) return command.args[index + 1] ?? null;
		if (arg.text.startsWith("-") && arg.text !== "-") {
			// `bash -lc "…"`: the script follows the bundle the flag is in.
			if (!arg.text.startsWith("--") && arg.text.slice(1).includes(flag.slice(1))) {
				return command.args[index + 1] ?? null;
			}
			const takesValue = arg.text.startsWith("--")
				? SCRIPT_LONG_OPTION_VALUES.has(arg.text)
				: arg.text.length === 2 && SCRIPT_OPTION_VALUES.has(arg.text);
			index += takesValue ? 2 : 1;
			continue;
		}
		// A script file, or an interpreter run without a script: not inline text.
		return null;
	}
	// Nothing on a pipe and no script file: a heredoc is the script.
	if (command.fedBy.length === 0 && command.stdinText !== null && command.stdinText.trim() !== "") {
		return { text: command.stdinText, raw: command.stdinText, dynamic: command.stdinDynamic };
	}
	return null;
}

/** Whether a command turns encoded text back into text: `base64 -d`, `xxd -r`, `printf '\x…'`. */
export function isDecoder(command: ShellCommand): boolean {
	const name = command.name;
	if (name === null) return false;
	if (name === "base64") return hasFlag(command, "d") || hasWord(command, "--decode", "-decode");
	if (name === "xxd" || name === "od") return hasFlag(command, "r");
	if (name === "openssl") return hasWord(command, "base64", "enc") && hasFlag(command, "d");
	if (name === "printf" || name === "echo") {
		if (name === "echo" && !hasFlag(command, "e")) return false;
		return command.args.some((arg) => !arg.dynamic && /\\(x[0-9a-fA-F]{2}|[0-7]{3})/.test(arg.text));
	}
	return false;
}

/** What `echo` would print, when all of it is written out. */
function echoText(command: ShellCommand): string | null {
	const parts: string[] = [];
	for (const arg of command.args) {
		if (!arg.dynamic && (arg.text === "-n" || arg.text === "-E" || arg.text === "-e")) continue;
		if (arg.dynamic) return null;
		parts.push(arg.text);
	}
	return parts.join(" ");
}

/** What `printf` would print, when all of it is written out. */
function printfText(command: ShellCommand): string | null {
	const format = command.args[0];
	if (format === undefined || format.dynamic) return null;
	const values = command.args.slice(1);
	if (values.some((arg) => arg.dynamic)) return null;
	if (values.length === 0) return decodeEscapes(format.text);
	return format.text.includes("%s") ? values.map((arg) => arg.text).join(" ") : decodeEscapes(format.text);
}

/**
 * The text a decoder would turn back into a command, when that text is
 * written out in full upstream. A downloaded or otherwise unknown input gives null.
 */
function decodedText(command: ShellCommand, distance = 0): string | null {
	const name = command.name;
	if (name === null || distance > MAX_CHAIN) return null;
	if (name === "base64" || name === "xxd") {
		const encoded = literalUpstream(command, distance + 1);
		if (encoded === null) return null;
		const clean = encoded.replace(/\s+/g, "");
		if (name === "base64") {
			if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean) || clean.length % 4 !== 0) return null;
			const buffer = Buffer.from(clean, "base64");
			// A wrong padding is read loosely by the decoder; only text that encodes back the same way is trusted.
			if (buffer.toString("base64").replace(/=+$/, "") !== clean.replace(/=+$/, "")) return null;
			return readable(buffer);
		}
		if (!hasFlag(command, "p") || !/^[0-9a-fA-F]+$/.test(clean)) return null;
		return readable(Buffer.from(clean, "hex"));
	}
	if (name === "printf") {
		const text = printfText(command);
		return text === null ? null : decodeEscapes(text);
	}
	if (name === "echo") {
		const text = echoText(command);
		return text === null ? null : decodeEscapes(text);
	}
	return null;
}

/** Decoded bytes as text, or null when they are not text. */
function readable(buffer: Buffer): string | null {
	if (buffer.length === 0 || buffer.length > MAX_DECODED_CHARS) return null;
	const text = buffer.toString("utf8");
	if (!/^[\x09\x0a\x0d\x20-\x7e\u0080-\uffff]*$/.test(text)) return null;
	return Buffer.from(text, "utf8").equals(buffer) ? text : null;
}

/** The text that reaches a command, followed back through decoders and printers. */
function literalUpstream(command: ShellCommand, distance: number): string | null {
	if (distance > MAX_CHAIN) return null;
	if (command.fedBy.length === 0) return command.stdinDynamic ? null : command.stdinText;
	const source = command.fedBy[0];
	if (source === undefined || command.fedBy.length > 1) return null;
	if (source.name === "echo" || source.name === "printf") return decodedText(source, distance + 1);
	if (isDecoder(source)) return decodedText(source, distance + 1);
	return null;
}

/** Open one command up: its wrapper, its literal inline script, the text it decodes. */
function expand(command: ShellCommand, depth: number, out: ShellCommand[], flags: AnalysisFlags): void {
	out.push(command);
	const name = command.name;
	if (name !== null && WRAPPERS.has(name)) {
		const inner = innerOfWrapper(command);
		if (inner !== null) expand(inner, depth, out, flags);
	}
	const script = inlineScriptOf(command);
	if (script !== null) {
		command.inlineScript = script;
		if (script.dynamic) command.dynamic = true;
		// `eval`, `su -c` and the shells run their script as shell; other interpreters only keep it for the rules.
		else if (name === "eval" || name === "su" || isShell(name))
			merge(analyzeCommand(script.text, depth + 1), out, flags);
	}
	if (isDecoder(command)) {
		const text = decodedText(command);
		if (text !== null) merge(analyzeCommand(text, depth + 1), out, flags);
	}
}

function merge(analysis: ShellAnalysis, out: ShellCommand[], flags: AnalysisFlags): void {
	out.push(...analysis.commands);
	flags.incomplete = flags.incomplete || analysis.incomplete;
	flags.opaque = flags.opaque || analysis.opaque;
}

/**
 * Read a command: every simple command it would run, with the commands that
 * feed each one. Reading never fails; what could not be read is reported in
 * `incomplete` and `opaque`.
 */
export function analyzeCommand(command: string, depth = 0): ShellAnalysis {
	if (depth > MAX_DEPTH || command.length > MAX_COMMAND_CHARS) {
		return { text: command, commands: [], incomplete: false, opaque: true };
	}
	const flags: AnalysisFlags = { incomplete: false, opaque: false };
	const { raw, ready } = new Scanner(command, depth, flags).scan();
	// A substitution runs before the command that holds it, so its commands come first.
	const commands: ShellCommand[] = [...ready];
	for (const scannedCommand of raw) expand(scannedCommand, depth, commands, flags);
	return { text: command, commands, incomplete: flags.incomplete, opaque: flags.opaque };
}

/** Every command whose output reaches this one, directly or through others in between. */
export function upstreamOf(command: ShellCommand): ShellCommand[] {
	const seen = new Set<ShellCommand>();
	const found: ShellCommand[] = [];
	const queue = [...command.fedBy];
	for (;;) {
		const next = queue.shift();
		if (next === undefined) return found;
		if (seen.has(next)) continue;
		seen.add(next);
		found.push(next);
		queue.push(...next.fedBy);
	}
}
