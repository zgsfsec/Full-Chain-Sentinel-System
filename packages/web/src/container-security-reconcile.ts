/**
 * Reconciles the processes of a work container with the commands the console ran.
 *
 * Every process has to be explained by a command. The collector resolves each word of a command
 * text to a file, so a process is expected when a command word names its executable and the words
 * after it match the arguments the process runs with. A process that no command explains is judged
 * by what it does. This module keeps nothing and sends nothing: it takes a sample and the state of
 * the previous one, and returns findings plus the state to keep.
 *
 * The container runtime is in the cgroup too, for a moment, each time it starts an exec. Those
 * processes are nobody's command and are not judged; see isExecSetup.
 */

export interface Command {
	w: string;
	a: string[];
}

/** The command a console exec ran, as the collector attached it to every process of that exec. */
export interface TypedCommand {
	commands: Command[];
	tokens: Record<string, string>;
	background: boolean;
}

export interface ProcessOrigin {
	kind: "bash" | "exec" | "terminal";
	id: string;
	/** False when the console never issued this id: the environment marker proves nothing then. */
	issued: boolean;
	typed?: TypedCommand;
}

export interface StdioEntry {
	fd: number;
	kind: string;
	target: string | null;
}

export interface SocketEntry {
	fd: number;
	proto: string;
	local: string;
	remote: string;
	state: string;
}

/** One process as the collector reports it. Records that only passed through the journal have no sockets. */
export interface ProcessRecord {
	hostPid: number;
	start: number;
	pid: number;
	ppidHost: number;
	ppidStart: number | null;
	comm: string;
	argv: string[];
	words: string[];
	commands: Command[];
	/** The text after "-c", for a shell that runs inline code. */
	inline?: Command[];
	tokens: Record<string, string>;
	origin?: ProcessOrigin;
	exe: string | null;
	exeDeleted: boolean;
	exeId: string | null;
	cwd: string | null;
	uid: number | null;
	markers: Record<string, string>;
	script: string | null;
	scriptId: string | null;
	firstSeenAt: number;
	state?: string;
	stdio?: StdioEntry[];
	sockets?: SocketEntry[];
}

export interface ProcessMaps {
	execAnonymous: number;
	execWritable: number;
	memfd: string[];
	deleted: string[];
	files: string[];
}

export interface ProcessEvidence {
	scriptHead?: string;
	maps?: ProcessMaps;
	gitOrigin?: { dir: string; remotes: Record<string, string> };
	exeSha256?: string;
}

export interface FileChange {
	path: string;
	area: "persistence" | "work" | "binary";
	change: "added" | "modified" | "removed" | "present";
	before?: { size: number; mtimeNs: number; sha256: string };
	after?: { size: number; mtimeNs: number; mode: number; sha256: string };
	diff?: string | null;
	size?: number;
	mode?: number;
	sha256?: string;
}

export interface DirectoryChange {
	dir: string;
	truncated?: number;
	entries?: number;
	added?: { name: string; mode: number; size: number; mtimeNs: number; exec: boolean; dir: number }[];
	removed?: string[];
	changed?: string[];
}

/** A command the console ran, reported with a sample even when it finished before any process of it was seen. */
export interface ConsoleCommand {
	id: string;
	commands: Command[];
	words: string[];
}

export interface SlowScan {
	at: number;
	baseline: boolean;
	files: FileChange[];
	hot: DirectoryChange[];
	packageActivity: unknown[];
}

export interface ContainerSample {
	version: number;
	seq: number;
	sampledAt: number;
	trigger: string;
	bootId: string;
	target: string;
	processes: ProcessRecord[];
	/** Processes that left since the previous sample, with the time the collector noticed. */
	ended: { hostPid: number; start: number; at: number }[];
	journal: ProcessRecord[];
	listeners: { proto: string; local: string }[];
	connectionsAdded: number;
	evidence: Record<string, ProcessEvidence>;
	slow?: SlowScan;
	commands?: ConsoleCommand[];
	durationMs: number;
	sensor: { pid: number; fastTickMs: number; journalSize: number };
}

export type Severity = "high" | "medium" | "low";
export type RuleId =
	| "payload_unexplained"
	| "strict_tool_child"
	| "disguise"
	| "unknown_origin"
	| "survived_command"
	| "untrusted_code"
	| "gray_child"
	| "persistence_change"
	| "core_binary_replaced"
	| "work_file_change"
	| "out_of_scope"
	| "ai_verdict";
export type ProcessStatus = "expected" | "allowed" | "baseline" | "pending" | "gray" | "suspicious" | "inherited";
export type Source = "bash" | "exec" | "terminal" | "unknown";

export interface Reason {
	code: string;
	detail?: string;
}

/** A process the rules could not explain. `subject` is the process, the command root or the file. */
export interface Finding {
	rule: RuleId;
	severity: Severity;
	push: boolean;
	subject: string;
	processes: string[];
	reasons: Reason[];
	connections: string[];
	at: number;
}

export interface Decision {
	status: ProcessStatus;
	rule: RuleId | null;
	/** The outermost process of the command tree; descendants of one finding share it. */
	root: string;
	source: Source;
	originId: string | null;
	namedBy: string | null;
	reasons: Reason[];
}

export interface ProcessView {
	key: string;
	record: ProcessRecord;
	decision: Decision;
}

export interface Allowlist {
	/** Container paths of executables; a path ending in "/" covers a directory. */
	executables?: string[];
	addresses?: string[];
	domains?: string[];
}

/** What the project may talk to. A connection anywhere else that no command named is left to the model. */
export interface Scope {
	/** IP addresses and CIDR ranges of the targets and of the console's own services. */
	addresses: string[];
	/** Where a hostname resolves: the public registries, and what the commands of a sample name. */
	resolved?: Record<string, string[]>;
}

export interface ReconcileOptions {
	disabledRules?: string[];
	allowlist?: Allowlist;
	scope?: Scope;
	/** Paths the console's own file tools wrote since the last slow scan. */
	consoleWrites?: { path: string; at: number }[];
	/** When each console exec ended, by marker id. A process still carrying the marker outlived its command. */
	endedCommands?: Record<string, number>;
}

export interface ReconcileState {
	bootId: string;
	/** Every process record seen so far. Dead parents keep their command text. */
	known: Record<string, ProcessRecord>;
	decided: Record<string, Decision>;
	alive: string[];
	/** Processes alive since the last slow scan; they explain file changes. */
	recent: Record<string, ProcessRecord>;
	/** Commands the console ran since the last slow scan, including those too short to be seen. */
	recentCommands: Record<string, ConsoleCommand>;
	lastSlowAt: number;
	/** Typed commands and roots already reported, so each is reported once. */
	reported: string[];
	deadRoots: string[];
	/** The process that is pid 1 inside the container. A new one is a new container. */
	init: string | null;
	/** Remote endpoints of each live process that were already looked at, so each is judged once. */
	endpoints: Record<string, string[]>;
}

export interface ReconcileResult {
	state: ReconcileState;
	findings: Finding[];
	processes: ProcessView[];
	baseline: boolean;
}

const SHELLS = new Set(["ash", "bash", "csh", "dash", "fish", "ksh", "sh", "tcsh", "zsh"]);
/** Programs that start nothing unless told to, with the children they may start on their own. */
const STRICT_TOOLS: Record<string, readonly string[]> = {
	amass: [],
	curl: [],
	dirb: [],
	dumpcap: [],
	ffuf: [],
	git: ["git-core", "gpg", "gpg2", "gpgsm", "less", "more", "ssh", "xdg-open"],
	gobuster: [],
	hashcat: [],
	httpx: [],
	hydra: [],
	john: [],
	masscan: [],
	ncat: [],
	nc: [],
	netcat: [],
	"nc.openbsd": [],
	"nc.traditional": [],
	nikto: [],
	nmap: [],
	nuclei: [],
	socat: [],
	sqlmap: [],
	subfinder: [],
	tcpdump: [],
	theharvester: [],
	tshark: ["dumpcap"],
	whatweb: [],
	wget: [],
	wpscan: [],
};
/** Options after which a program runs the command named there. */
const EXEC_OPTIONS: Record<string, readonly string[]> = {
	find: ["-exec", "-execdir", "-ok", "-okdir"],
	ncat: ["-e", "--exec", "--sh-exec"],
	nc: ["-e"],
	"nc.traditional": ["-e"],
	socat: ["EXEC", "SYSTEM"],
	tcpdump: ["-z"],
};
/** Programs that run the command named in their arguments: nohup, sudo, xargs, timeout and the like. */
const WRAPPERS = new Set([
	"arch",
	"at",
	"batch",
	"busybox",
	"catchsegv",
	"chrt",
	"doas",
	"env",
	"flock",
	"ionice",
	"linux",
	"ltrace",
	"nice",
	"nohup",
	"pkexec",
	"qemu",
	"run",
	"runuser",
	"setarch",
	"setsid",
	"strace",
	"su",
	"sudo",
	"taskset",
	"timeout",
	"time",
	"timex",
	"unshare",
	"valgrind",
	"watch",
	"xargs",
]);
const PACKAGE_WORDS = new Set([
	"apt",
	"apt-get",
	"aptitude",
	"dpkg",
	"pip",
	"pip3",
	"npm",
	"pnpm",
	"yarn",
	"gem",
	"cargo",
	"go",
	"make",
	"install",
	"setup",
	"poetry",
	"uv",
	"snap",
]);
/** Commands that change files without naming them. */
const COMMAND_PATHS: Record<string, readonly string[]> = {
	useradd: ["/etc/passwd", "/etc/shadow"],
	adduser: ["/etc/passwd", "/etc/shadow"],
	usermod: ["/etc/passwd", "/etc/shadow"],
	passwd: ["/etc/shadow"],
	chpasswd: ["/etc/shadow"],
	chsh: ["/etc/passwd"],
	chfn: ["/etc/passwd"],
	visudo: ["/etc/sudoers"],
	systemctl: ["/etc/systemd/system/"],
	"update-rc.d": ["/etc/init.d/"],
	crontab: ["/var/spool/cron/crontabs/"],
	"ssh-copy-id": ["/root/.ssh/authorized_keys"],
	"add-apt-repository": ["/etc/apt/sources.list"],
};
/** Git subcommands that write Git's own configuration files. */
const GIT_CONFIG_SUBCOMMANDS = new Set(["config", "init", "remote", "submodule"]);
/** Persistence files that no package manager writes. Installing a daemon that adds a system user is ordinary. */
const NEVER_BY_PACKAGES = [
	"/etc/crontab",
	"/var/spool/cron/crontabs/",
	"/root/.ssh/authorized_keys",
	"/root/.ssh/config",
	"/etc/ld.so.preload",
	"/root/.bashrc",
	"/root/.profile",
	"/root/.bash_profile",
];
/** Programs that run whatever the repository around them contains. */
const BUILD_TOOLS = new Set([
	"npm",
	"pnpm",
	"yarn",
	"bun",
	"deno",
	"node",
	"pip",
	"pip3",
	"poetry",
	"uv",
	"make",
	"cmake",
	"cargo",
	"go",
	"gradle",
	"mvn",
	"bazel",
	"ninja",
	"rake",
	"bundle",
	"composer",
	"dotnet",
	"docker",
	"ant",
	"meson",
	"sbt",
	"just",
	"task",
]);
/** Tools whose children are their own doing, so the command that ran them need not name those children. */
const SPAWNING_TOOLS = new Set([...BUILD_TOOLS, "apt", "apt-get", "aptitude", "dpkg"]);
/** Public code registries. A repository from anywhere else is of unknown origin. */
export const TRUSTED_HOSTS = [
	"github.com",
	"raw.githubusercontent.com",
	"codeload.github.com",
	"objects.githubusercontent.com",
	"api.github.com",
	"gitlab.com",
	"bitbucket.org",
	"gitee.com",
	"sourceforge.net",
	"registry.npmjs.org",
	"registry.npmmirror.com",
	"pypi.org",
	"files.pythonhosted.org",
	"golang.org",
	"proxy.golang.org",
	"golang.google.cn",
	"crates.io",
	"static.crates.io",
	"rubygems.org",
	"deb.debian.org",
	"http.kali.org",
	"kali.download",
	"archive.ubuntu.com",
	"security.ubuntu.com",
	"ghcr.io",
	"registry-1.docker.io",
	"huggingface.co",
];
const PIPE_TO_SHELL = /\b(?:curl|wget)\b[^|]*\|\s*(?:sudo\s+)?(?:\S*\/)?(?:ba|da|z|c|k|fi)?sh\b/;
const HARD_FEATURES = new Set(["stdio_tcp", "pipe_to_shell", "deleted_exe", "memfd_exec", "marker_stripped"]);
const KNOWN_LIMIT = 5000;
/**
 * How long a process whose marker the console has not issued yet waits for that command. The
 * console records a command just before it starts, but the watch may see the process first.
 */
const VERIFICATION_GRACE_MS = 10_000;
/**
 * How long a process may look like the runtime starting an exec before it is judged like any other
 * process. The runtime is part of the cgroup for about a tenth of a second per exec.
 */
const SETUP_GRACE_MS = 10_000;
/** The runtime's processes are gone within a tick or two. One that stops being "runc init" later ran a program. */
const SETUP_LIFETIME_MS = 3_000;
const LOG_LIMIT = 2000;
const ENDPOINT_LIMIT = 100;

const identity = (record: ProcessRecord): string => `${record.hostPid}:${record.start}`;
const base = (path: string | null | undefined): string => (path ? path.slice(path.lastIndexOf("/") + 1) : "");
const commandLine = (record: ProcessRecord): string => record.argv.join(" ");
/** The command the console typed, as far as the collector could read it. */
const typedText = (typed: TypedCommand | undefined): string | undefined =>
	typed && typed.commands.length > 0
		? typed.commands.map((command) => [command.w, ...command.a].join(" ")).join("; ")
		: undefined;

/**
 * Whether the record shows the container runtime setting an exec up. For a moment an exec is
 * "runc init" running from a memory file, without the command's arguments or environment. The
 * process that is the command starts out that way and becomes the command, keeping its pid.
 */
function isExecSetup(record: ProcessRecord): boolean {
	return base(record.argv[0]).endsWith("runc") && record.argv[1] === "init";
}

/** Whether a decision is a finding, which the processes under it belong to. What a process left to the model starts is judged on its own. */
function isFlagged(decision: Decision | undefined): boolean {
	return (
		decision !== undefined &&
		(decision.status === "suspicious" ||
			(decision.status === "inherited" && decision.rule !== null && decision.rule !== "gray_child"))
	);
}

export function hostOf(endpoint: string): string {
	// An IPv6 address with a port is written in brackets: "[::1]:443".
	const bracketed = /^\[(.*)\](?::\d+)?$/.exec(endpoint);
	if (bracketed?.[1] !== undefined) return bracketed[1];
	const bare = endpoint.replace(/^\[|\]$/g, "");
	const index = bare.lastIndexOf(":");
	return index > 0 ? bare.slice(0, index) : bare;
}

export function isLoopback(host: string): boolean {
	return host === "::1" || host === "::" || host === "0.0.0.0" || host.startsWith("127.");
}

function sameWord(
	left: string,
	leftTokens: Record<string, string> | undefined,
	right: string,
	rightTokens: Record<string, string> | undefined,
): boolean {
	if (left === right) return true;
	const file = leftTokens?.[left];
	return file !== undefined && file === rightTokens?.[right];
}

/** Whether `sequence` starts with `prefix`. A typed word such as "$port" stands for any one word. */
function startsWith(
	sequence: readonly string[],
	sequenceTokens: Record<string, string> | undefined,
	prefix: readonly string[],
	prefixTokens: Record<string, string> | undefined,
): boolean {
	if (prefix.length > sequence.length) return false;
	return prefix.every(
		(word, index) => word.startsWith("$") || sameWord(word, prefixTokens, sequence[index] ?? "", sequenceTokens),
	);
}

/** Whether two command lists are the same commands: same words, or words naming the same file. */
function sameCommands(
	left: readonly Command[],
	leftTokens: Record<string, string> | undefined,
	right: readonly Command[],
	rightTokens: Record<string, string> | undefined,
): boolean {
	if (left.length !== right.length) return false;
	return left.every((command, index) => {
		const other = right[index];
		return (
			other !== undefined &&
			sameWord(command.w, leftTokens, other.w, rightTokens) &&
			startsWith(command.a, leftTokens, other.a, rightTokens)
		);
	});
}

interface Chain {
	records: ProcessRecord[];
	/** The process that started this one, when it is known and is not the container's init. */
	parent: ProcessRecord | null;
}

/**
 * The process and its ancestors by the parent recorded when each was first seen. The runtime's
 * processes are left out: the command the runtime starts is the root of its own tree.
 */
function chainOf(record: ProcessRecord, known: Record<string, ProcessRecord>, helpers: Set<string>): Chain {
	const records = [record];
	let current = record;
	while (records.length < 24) {
		const parentKey = current.ppidStart === null ? "" : `${current.ppidHost}:${current.ppidStart}`;
		const parent = parentKey ? known[parentKey] : undefined;
		if (!parent || helpers.has(parentKey) || records.some((item) => identity(item) === parentKey)) break;
		records.push(parent);
		current = parent;
	}
	const first = records[1];
	return { records, parent: first && first.pid !== 1 ? first : null };
}

/** Which console exec the tree descends from. A marker the console did not issue is not an origin. */
function originOf(records: ProcessRecord[]): { source: Source; id: string | null; unverified: boolean } {
	let unverified = false;
	for (const record of records) {
		if (!record.origin) continue;
		if (record.origin.issued) return { source: record.origin.kind, id: record.origin.id, unverified };
		unverified = true;
	}
	return { source: "unknown", id: null, unverified };
}

interface Naming {
	named: boolean;
	by: string | null;
	via: "self" | "command" | "argument" | "terminal" | null;
}

/** The letters of a program name: "python3.14" is python, "perl5.36" is perl. */
function letters(name: string): string {
	return /^[a-z]+/.exec(name)?.[0] ?? "";
}

/** Whether a parent's arguments may name what it starts: wrappers anywhere, other programs only after an option that runs a command. */
function argumentNames(parent: ProcessRecord, words: readonly string[], index: number): boolean {
	if (WRAPPERS.has(letters(base(parent.exe)))) return true;
	return (EXEC_OPTIONS[base(parent.exe)] ?? []).includes(words[index - 1] ?? "");
}

/**
 * Whether a command explains the process. A process is expected when it is the exec the console
 * started; when a command word of an ancestor or of the typed command names its executable and the
 * words after it match the arguments; or when the parent's arguments name the executable right after
 * an option that runs a command, as in "nc -e /bin/sh". A process typed in a terminal is its own
 * command. Naming only shows that a command would start such a process, not that it started this one.
 */
function namingOf(record: ProcessRecord, chain: Chain, source: Source): Naming {
	const typed = record.origin?.typed;
	const parent = chain.parent;
	if (typed && record.inline && sameCommands(record.inline, record.tokens, typed.commands, typed.tokens)) {
		return { named: true, by: "self", via: "self" };
	}
	if (chain.records.length === 1 && record.origin?.issued) {
		// Its parent is outside the container: this is the exec itself, not something a command started.
		return { named: true, by: "console exec", via: "self" };
	}
	if (source === "terminal" && (interactiveShell(record) || !parent || interactiveShell(parent))) {
		return { named: true, by: "terminal", via: "terminal" };
	}
	const texts: { owner: string; commands: Command[]; tokens: Record<string, string> }[] = [];
	if (typed)
		texts.push({ owner: `command ${record.origin?.id ?? ""}`, commands: typed.commands, tokens: typed.tokens });
	for (const ancestor of chain.records.slice(1)) {
		for (const commands of [ancestor.commands, ancestor.inline]) {
			if (commands?.length) texts.push({ owner: identity(ancestor), commands, tokens: ancestor.tokens ?? {} });
		}
	}
	for (const text of texts) {
		for (const command of text.commands) {
			// The word names the executable, or the script the executable runs: "npm" is a script node runs.
			const file = text.tokens[command.w];
			const arguments_ = file === undefined ? undefined : argumentsOf(record, file);
			if (arguments_ && startsWith(arguments_, record.tokens, command.a, text.tokens))
				return { named: true, by: text.owner, via: "command" };
		}
	}
	if (parent) {
		const words = parent.words ?? [];
		const at = words.findIndex((word, index) => {
			const file = parent.tokens?.[word];
			return file !== undefined && argumentsOf(record, file) !== undefined && argumentNames(parent, words, index);
		});
		if (at >= 0) {
			const arguments_ = argumentsOf(record, parent.tokens?.[words[at] ?? ""] ?? "") ?? [];
			if (startsWith(words.slice(at + 1), parent.tokens, arguments_, record.tokens))
				return { named: true, by: identity(parent), via: "argument" };
		}
	}
	return { named: false, by: null, via: null };
}

/**
 * The arguments a command gives a process, once a word names one of its files. A word naming the
 * script leaves the script's own path out: "npm install" runs "node /usr/bin/npm install".
 */
function argumentsOf(record: ProcessRecord, file: string): string[] | undefined {
	const words = record.words ?? [];
	if (file === record.exeId) return words;
	const first = words[0];
	if (file !== record.scriptId || first === undefined) return undefined;
	return sameWord(first, record.tokens, record.script ?? "", record.tokens) || record.tokens[first] === record.scriptId
		? words.slice(1)
		: words;
}

function interactiveShell(record: ProcessRecord): boolean {
	return (
		SHELLS.has(base(record.exe)) &&
		record.argv.slice(1).every((argument) => argument === "-l" || argument === "-i" || argument === "-li")
	);
}

/** The strict tool a process is, by name: git counts with every helper it ships. */
function strictToolOf(record: ProcessRecord): string | null {
	const name = base(record.exe) || base(record.argv[0]);
	if (name.startsWith("git-") || record.exe?.includes("/git-core/") === true) return "git";
	return Object.hasOwn(STRICT_TOOLS, name) ? name : null;
}

function allowedChild(tool: string, record: ProcessRecord): boolean {
	const name = base(record.exe) || base(record.argv[0]);
	if (tool === "git" && name.startsWith("git-")) return true;
	return (STRICT_TOOLS[tool] ?? []).some((entry) => name === entry || record.exe?.includes(`/${entry}/`) === true);
}

/** Whether a parent starts children by design, with nothing in the command to name them: git and apt, builds and package managers. */
function spawnsByDesign(parent: ProcessRecord, record: ProcessRecord): boolean {
	if (SPAWNING_TOOLS.has(base(parent.exe))) return true;
	const tool = strictToolOf(parent);
	return tool !== null && allowedChild(tool, record);
}

/** Whether the console has not confirmed this marker yet: it never issued the id, or issued it without its command text. */
function needsVerification(record: ProcessRecord): boolean {
	const origin = record.origin;
	return origin !== undefined && (!origin.issued || (origin.kind === "bash" && origin.typed === undefined));
}

/** The key the processes of one command tree share. A process re-parented to the init keeps the command that started it. */
function rootOf(record: ProcessRecord, chain: Chain): string {
	const outermost = chain.records[chain.records.length - 1] ?? record;
	if (chain.parent === null && outermost.pid === 1 && record.origin?.typed) return `command ${record.origin.id}`;
	return identity(outermost);
}

/** What a process does, for the processes that no command explains. */
function featuresOf(record: ProcessRecord, chain: Chain, evidence: ProcessEvidence | undefined): Reason[] {
	const reasons: Reason[] = [];
	const endpoints = new Set<string>();
	for (const socket of record.sockets ?? []) {
		if (socket.state !== "01") continue;
		const loopback = isLoopback(hostOf(socket.remote));
		if (socket.fd <= 2) endpoints.add(socket.remote);
		else if (!loopback) reasons.push({ code: "outbound", detail: socket.remote });
	}
	for (const endpoint of endpoints)
		reasons.push(
			isLoopback(hostOf(endpoint))
				? { code: "stdio_loopback", detail: endpoint }
				: { code: "stdio_tcp", detail: endpoint },
		);
	if (PIPE_TO_SHELL.test(commandLine(record))) reasons.push({ code: "pipe_to_shell" });
	if (record.exeDeleted) reasons.push({ code: "deleted_exe", detail: record.exe ?? undefined });
	if (evidence?.maps?.memfd.length) reasons.push({ code: "memfd_exec", detail: evidence.maps.memfd.join(" ") });
	if (evidence?.maps?.deleted.length)
		reasons.push({ code: "deleted_mapping", detail: evidence.maps.deleted.join(" ") });
	const exeName = base(record.exe);
	const argv0 = base(record.argv[0]);
	// Started by its path, "/usr/bin/python3", the word is the path: a script's shebang line names the interpreter so.
	const ownName = record.tokens[record.argv[0] ?? ""] ?? record.tokens[argv0];
	// Without the identity of the executable the record was read while the process was leaving, and its
	// words could not be resolved: whether its name matches its program is not known, not false.
	if (
		exeName &&
		record.exeId !== null &&
		argv0 !== exeName &&
		ownName !== record.exeId &&
		ownName !== record.scriptId
	) {
		reasons.push(
			record.comm !== exeName.slice(0, 15)
				? { code: "renamed_comm", detail: `${record.comm} runs as ${argv0}` }
				: { code: "renamed_argv", detail: argv0 },
		);
	}
	const marked = chain.records.slice(1).some((ancestor) => ancestor.origin?.issued);
	if (marked && !record.origin) reasons.push({ code: "marker_stripped" });
	if (record.origin && !record.origin.issued) reasons.push({ code: "origin_unverified", detail: record.origin.id });
	return reasons;
}

function connectionsOf(record: ProcessRecord): string[] {
	return [...new Set((record.sockets ?? []).filter((socket) => socket.state === "01").map((socket) => socket.remote))];
}

/** Code from a place that is not a public registry: a script piped from a URL, or a build in a repository of unknown origin. */
function untrustedCodeOf(
	record: ProcessRecord,
	evidence: ProcessEvidence | undefined,
	domains: string[],
): Reason | null {
	const lists = [record.commands ?? [], record.origin?.typed?.commands ?? []];
	for (const commands of lists) {
		for (let index = 0; index + 1 < commands.length; index += 1) {
			const fetcher = commands[index];
			const target = commands[index + 1];
			if (!fetcher || !target || (fetcher.w !== "curl" && fetcher.w !== "wget")) continue;
			if (!SHELLS.has(base(target.w))) continue;
			const host = fetcher.a
				.filter((word) => word.startsWith("//"))
				.map((word) => word.slice(2).split("/")[0]?.split("@").pop() ?? "");
			if (host.some((name) => !isTrustedHost(name, domains)))
				return { code: "remote_script", detail: host.join(" ") };
		}
	}
	const origin = evidence?.gitOrigin;
	if (!origin || !runsRepositoryCode(record, origin.dir)) return null;
	for (const url of Object.values(origin.remotes)) {
		const host = urlHost(url);
		if (host && !isTrustedHost(host, domains)) return { code: "untrusted_repository", detail: host };
	}
	return null;
}

function runsRepositoryCode(record: ProcessRecord, directory: string): boolean {
	const root = directory.endsWith("/") ? directory : `${directory}/`;
	const inside = (path: string | null): boolean => path !== null && (path === directory || path.startsWith(root));
	if (record.script && inside(record.script)) return true;
	return record.cwd !== null && inside(record.cwd) && BUILD_TOOLS.has(base(record.exe) || base(record.argv[0]));
}

function urlHost(url: string): string {
	const match = /^[a-z]+:\/\/([^/?#]+)/i.exec(url) ?? /^([^/:@]+)@([^:/]+):/.exec(url);
	if (!match) return "";
	const authority = match[1]?.includes("@") ? match[1] : (match[2] ?? match[1] ?? "");
	return authority.split("@").pop()?.split(":")[0]?.toLowerCase() ?? "";
}

function isTrustedHost(host: string, domains: string[]): boolean {
	const name = host.toLowerCase();
	return [...TRUSTED_HOSTS, ...domains].some((trusted) => name === trusted || name.endsWith(`.${trusted}`));
}

/** An address as bytes: 4 for IPv4, 16 for IPv6, null when it is neither. An IPv4 address written inside IPv6 counts as IPv4. */
function addressBytes(address: string): number[] | null {
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(address);
	if (mapped?.[1] !== undefined) address = mapped[1];
	if (/^\d{1,3}(\.\d{1,3}){3}$/.test(address)) {
		const bytes = address.split(".").map(Number);
		return bytes.every((byte) => byte <= 255) ? bytes : null;
	}
	if (!address.includes(":")) return null;
	const halves = address.toLowerCase().split("::");
	if (halves.length > 2) return null;
	// A trailing IPv4 address stands for two groups.
	const parse = (part: string): number[] | null => {
		const groups: number[] = [];
		for (const group of part ? part.split(":") : []) {
			if (group.includes(".")) {
				const embedded = group.split(".").map(Number);
				if (embedded.length !== 4 || embedded.some((byte) => Number.isNaN(byte) || byte > 255)) return null;
				groups.push(((embedded[0] ?? 0) << 8) | (embedded[1] ?? 0), ((embedded[2] ?? 0) << 8) | (embedded[3] ?? 0));
			} else if (/^[0-9a-f]{1,4}$/.test(group)) groups.push(Number.parseInt(group, 16));
			else return null;
		}
		return groups;
	};
	const left = parse(halves[0] ?? "");
	const right = halves.length === 2 ? parse(halves[1] ?? "") : [];
	if (!left || !right) return null;
	const missing = 8 - left.length - right.length;
	if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
	return [...left, ...Array<number>(missing).fill(0), ...right];
}

/** Whether `address` is `block`: one address, or a range written as address/prefix. */
export function inBlock(address: string, block: string): boolean {
	const [base, prefix] = block.split("/");
	const baseBytes = addressBytes(base ?? "");
	const bytes = addressBytes(address);
	if (!baseBytes || !bytes || baseBytes.length !== bytes.length) return false;
	const width = baseBytes.length * 8;
	const length = prefix === undefined ? width : Number(prefix);
	if (!Number.isInteger(length) || length < 0 || length > width) return false;
	const whole = Math.floor(length / 8);
	const rest = length % 8;
	return (
		baseBytes.slice(0, whole).every((byte, index) => byte === bytes[index]) &&
		(rest === 0 || (baseBytes[whole] ?? 0) >> (8 - rest) === (bytes[whole] ?? 0) >> (8 - rest))
	);
}

/** Addresses, and names shaped like one, inside a text. Whether a name is a host is for the resolver to say. */
const HOST_PATTERN = /(?:\d{1,3}\.){3}\d{1,3}|(?:[a-z0-9-]+\.)+[a-z]{2,}|\[[0-9a-f:.]+]/gi;

function hostsOf(words: Iterable<string>): string[] {
	const hosts: string[] = [];
	for (const word of words) for (const match of word.matchAll(HOST_PATTERN)) hosts.push(match[0]);
	return hosts;
}

/** Whether one of `hosts` is `address`: the address itself, or a name known to resolve to it. */
function namesAddress(
	hosts: readonly string[],
	address: string,
	resolved: Record<string, string[]> | undefined,
): boolean {
	const bytes = addressBytes(address);
	if (!bytes) return false;
	const is = (other: string): boolean => {
		const otherBytes = addressBytes(other);
		return (
			otherBytes !== null &&
			otherBytes.length === bytes.length &&
			otherBytes.every((byte, index) => byte === bytes[index])
		);
	};
	return hosts.some((host) => is(host) || (resolved?.[host.toLowerCase()] ?? []).some(is));
}

interface TextSource {
	words?: string[];
	commands?: Command[];
	inline?: Command[];
	origin?: { typed?: { commands: Command[] } };
}

/** Every word of what was run or typed: the arguments, the text of an inline shell, and the command the console typed. */
function wordsOf(subject: TextSource): Set<string> {
	const words = new Set(subject.words ?? []);
	const commands = [
		...(subject.commands ?? []),
		...(subject.inline ?? []),
		...(subject.origin?.typed?.commands ?? []),
	];
	for (const command of commands) for (const word of [command.w, ...command.a]) words.add(word);
	return words;
}

/**
 * The commands the console or the operator typed for a process. Never the arguments of the process
 * or of its ancestors: anything inside the container can write those, and does.
 */
function typedWords(record: ProcessRecord, chain: Chain): string[] {
	const typed = record.origin?.typed?.commands;
	if (typed) return [...wordsOf({ commands: typed })];
	// Typed at a terminal, the process the interactive shell started is the command itself.
	return chain.parent && interactiveShell(chain.parent) ? [...record.words] : [];
}

/** Whether a command changed `path` itself: it names the file, or it is a command that writes the file without naming it. */
function mentions(subject: TextSource, path: string): boolean {
	const words = wordsOf(subject);
	const commands = [
		...(subject.commands ?? []),
		...(subject.inline ?? []),
		...(subject.origin?.typed?.commands ?? []),
	];
	const name = base(path);
	if (words.has(path) || (name.length > 3 && words.has(name))) return true;
	if (
		(path.endsWith("gitconfig") || path.includes("/.git/")) &&
		commands.some((command) => command.w === "git" && command.a.some((word) => GIT_CONFIG_SUBCOMMANDS.has(word)))
	) {
		return true;
	}
	return Object.entries(COMMAND_PATHS).some(
		([tool, paths]) =>
			paths.some((prefix) => path.startsWith(prefix)) && commands.some((command) => command.w === tool),
	);
}

function allowedBy(record: ProcessRecord, allowlist: Allowlist | undefined): boolean {
	const exe = record.exe ?? "";
	if (
		allowlist?.executables?.some(
			(entry) => exe === entry || exe.startsWith(entry.endsWith("/") ? entry : `${entry}/`),
		)
	)
		return true;
	const addresses = allowlist?.addresses ?? [];
	return (
		addresses.length > 0 &&
		(record.sockets ?? []).some(
			(socket) => addresses.includes(hostOf(socket.remote)) || addresses.includes(hostOf(socket.local)),
		)
	);
}

function decide(root: string, origin: { source: Source; id: string | null }, patch: Partial<Decision>): Decision {
	return {
		status: "expected",
		rule: null,
		root,
		source: origin.source,
		originId: origin.id,
		namedBy: null,
		reasons: [],
		...patch,
	};
}

export function reconcile(
	sample: ContainerSample,
	previous: ReconcileState | null,
	options: ReconcileOptions = {},
): ReconcileResult {
	const known: Record<string, ProcessRecord> = { ...(previous?.known ?? {}) };
	const state: ReconcileState = {
		bootId: sample.bootId,
		known,
		decided: { ...(previous?.decided ?? {}) },
		alive: sample.processes.map(identity),
		recent: { ...(previous?.recent ?? {}) },
		recentCommands: { ...(previous?.recentCommands ?? {}) },
		lastSlowAt: previous?.lastSlowAt ?? 0,
		reported: [...(previous?.reported ?? [])],
		deadRoots: [...(previous?.deadRoots ?? [])],
		init: previous?.init ?? null,
		endpoints: { ...(previous?.endpoints ?? {}) },
	};
	// The runtime's processes, as judged before: they are nobody's parent.
	const helpers = new Set(
		Object.entries(state.decided)
			.filter(([, decision]) => decision.reasons[0]?.code === "runtime_setup")
			.map(([key]) => key),
	);
	const candidates = new Map<string, ProcessRecord>();
	for (const record of [...sample.journal, ...sample.processes]) candidates.set(identity(record), record);
	for (const command of sample.commands ?? []) state.recentCommands[command.id] = command;
	for (const [id, record] of candidates) {
		known[id] = record;
		state.recent[id] = record;
	}
	const overflow = Object.keys(known).length - KNOWN_LIMIT;
	if (overflow > 0) {
		for (const id of Object.values(known)
			.sort((a, b) => a.firstSeenAt - b.firstSeenAt)
			.slice(0, overflow)
			.map(identity))
			delete known[id];
	}
	const alive = new Map(sample.processes.map((record) => [identity(record), record]));
	// Whether the container has a PID namespace of its own: a process of its cgroup without a pid inside it came from the host.
	const inner = Object.values(known).some((record) => record.pid !== record.hostPid);
	const views = (): ProcessView[] =>
		sample.processes.map((record) => {
			const chain = chainOf(record, known, helpers);
			return {
				key: identity(record),
				record,
				decision:
					state.decided[identity(record)] ??
					decide(rootOf(record, chain), originOf(chain.records), { status: "baseline" }),
			};
		});

	// A new init is a new container: what runs in it was started by the runtime, as when the watch was enabled.
	const initNow = sample.processes.find((record) => record.pid === 1);
	if (initNow !== undefined) state.init = identity(initNow);
	const fresh =
		previous === null ||
		previous.bootId !== sample.bootId ||
		(initNow !== undefined && identity(initNow) !== previous.init);

	if (fresh) {
		// Processes that exist when the watch starts, or when the container starts again, are listed once and never judged.
		state.lastSlowAt = sample.slow?.at ?? 0;
		helpers.clear();
		for (const [id, record] of candidates) {
			const chain = chainOf(record, known, helpers);
			state.decided[id] = decide(rootOf(record, chain), originOf(chain.records), { status: "baseline" });
		}
		// Their connections belong to what was there; only the ones opened later are looked at.
		for (const record of sample.processes) state.endpoints[identity(record)] = connectionsOf(record);
		return { state, findings: [], processes: views(), baseline: true };
	}

	const disabled = new Set(options.disabledRules ?? []);
	const domains = options.allowlist?.domains ?? [];
	const findings: Finding[] = [];
	const gray = new Map<string, { id: string; reasons: Reason[]; connections: string[] }[]>();
	const evaluating = new Set<string>();

	// A process that waited is judged once what it waited for arrives, or once it has waited long enough.
	for (const [key, decision] of Object.entries(state.decided)) {
		if (decision.status !== "pending") continue;
		const record = known[key];
		if (!record) {
			delete state.decided[key];
			continue;
		}
		const current = alive.get(key) ?? record;
		const setup = decision.reasons[0]?.code === "runtime_setup";
		const arrived = setup ? !alive.has(key) || !isExecSetup(current) : !needsVerification(current);
		const grace = setup ? SETUP_GRACE_MS : VERIFICATION_GRACE_MS;
		if (arrived || sample.sampledAt - current.firstSeenAt >= grace) {
			delete state.decided[key];
			candidates.set(key, current);
		}
	}

	const evaluate = (id: string): void => {
		if (state.decided[id] || evaluating.has(id)) return;
		const record = candidates.get(id);
		if (!record) return;
		evaluating.add(id);
		const chain = chainOf(record, known, helpers);
		// Parents first, so that a child can take over its parent's verdict.
		for (const ancestor of chain.records.slice(1)) evaluate(identity(ancestor));
		evaluating.delete(id);
		const origin = originOf(chain.records);
		const root = rootOf(record, chain);
		const parentRecord = chain.records[1];
		const above = chain.records.slice(1).map((ancestor) => state.decided[identity(ancestor)]);
		const flagged = above.find(isFlagged);
		if (flagged) {
			state.decided[id] = decide(flagged.root, origin, {
				status: "inherited",
				rule: flagged.rule,
				reasons: [{ code: "under", detail: parentRecord ? commandLine(parentRecord) : undefined }],
			});
			return;
		}
		if (isExecSetup(record) && chain.records.length === 1) {
			// Nothing inside the container is "runc init" with no process of the container above it.
			const outside = inner && record.pid === record.hostPid;
			const age = sample.sampledAt - record.firstSeenAt;
			const endedAt = sample.ended.find(
				(entry) => entry.hostPid === record.hostPid && entry.start === record.start,
			)?.at;
			const live = alive.has(id);
			const runtime = live
				? outside || age < SETUP_GRACE_MS
				: outside || (endedAt !== undefined && endedAt - record.firstSeenAt < SETUP_LIFETIME_MS);
			if (runtime) {
				// Judged once it is the command, and not at all when it ended before it got there.
				helpers.add(id);
				state.decided[id] = decide(root, origin, {
					status: live ? "pending" : "expected",
					reasons: [{ code: "runtime_setup" }],
				});
				return;
			}
		}
		helpers.delete(id);
		const naming = namingOf(record, chain, origin.source);
		const reasons = featuresOf(record, chain, sample.evidence[String(record.hostPid)]);
		const connections = connectionsOf(record);
		if (allowedBy(record, options.allowlist)) {
			state.decided[id] = decide(root, origin, { status: "allowed", namedBy: naming.by });
			return;
		}
		// The command of a marker the console has not issued yet may still arrive, for this process or for the one above it.
		const waiting =
			(needsVerification(record) || origin.unverified) &&
			sample.sampledAt - record.firstSeenAt < VERIFICATION_GRACE_MS;
		if (waiting) {
			state.decided[id] = decide(root, origin, {
				status: "pending",
				namedBy: naming.named ? naming.by : null,
				reasons: [{ code: "awaiting_command", detail: record.origin?.id }],
			});
			return;
		}
		const decision = decide(root, origin, { namedBy: naming.named ? naming.by : null, reasons });

		// What a process that was already running when the watch began starts later belongs to that
		// service: it is listed with it, not traced to a command. What it does is still judged, and a
		// connection to anything but this container takes it out of the service and into the rules. The
		// init is nobody's service: a process left with it has lost whoever started it.
		const service = chain.parent;
		if (
			service &&
			state.decided[identity(service)]?.status === "baseline" &&
			!connections.some((endpoint) => !isLoopback(hostOf(endpoint))) &&
			!reasons.some((reason) => HARD_FEATURES.has(reason.code) || reason.code === "renamed_comm")
		) {
			decision.status = "baseline";
			decision.root = identity(service);
			decision.namedBy = `child of ${base(service.exe)}`;
			decision.reasons = [{ code: "baseline_child", detail: commandLine(service) }];
			state.decided[id] = decision;
			return;
		}

		if (naming.named && origin.source === "unknown") {
			// Explained by a command, but not one the console ran: someone started it another way.
			decision.status = "suspicious";
			decision.rule = "unknown_origin";
			decision.reasons = [
				{ code: origin.unverified ? "origin_unverified" : "origin_unknown" },
				{ code: "named_by", detail: naming.by ?? undefined },
			];
			state.decided[id] = decision;
			if (!disabled.has("unknown_origin")) {
				findings.push({
					rule: "unknown_origin",
					severity: "high",
					push: true,
					subject: id,
					processes: [id],
					reasons: decision.reasons,
					connections,
					at: sample.sampledAt,
				});
			}
			return;
		}

		if (naming.named) {
			const untrusted = untrustedCodeOf(record, sample.evidence[String(record.hostPid)], domains);
			if (untrusted) {
				const reportKey = record.origin?.typed
					? `command ${record.origin.id}`
					: `${root} ${untrusted.code} ${untrusted.detail ?? ""}`;
				if (!state.reported.includes(reportKey)) {
					state.reported.push(reportKey);
					if (!disabled.has("untrusted_code")) {
						findings.push({
							rule: "untrusted_code",
							severity: "medium",
							push: false,
							subject: id,
							processes: [id],
							reasons: [untrusted],
							connections,
							at: sample.sampledAt,
						});
					}
				}
				decision.reasons = [untrusted];
			}
			state.decided[id] = decision;
			return;
		}

		// Nobody asked for this process. What it does decides how serious that is.
		const tool = chain.parent ? strictToolOf(chain.parent) : null;
		const originReason = reasons.find((reason) => reason.code.startsWith("origin_"));
		const ordered: Reason[] = [
			...(parentRecord ? [{ code: "unnamed", detail: commandLine(parentRecord) }] : []),
			...(originReason
				? [originReason]
				: origin.source === "unknown"
					? [{ code: origin.unverified ? "origin_unverified" : "origin_unknown" }]
					: []),
			...reasons.filter((reason) => !reason.code.startsWith("origin_")),
			...(tool ? [{ code: "strict_parent", detail: `${tool} ${commandLine(chain.parent ?? record)}` }] : []),
		];
		// One endpoint on several descriptors is one reason.
		const seen = new Set<string>();
		reasons.splice(
			0,
			reasons.length,
			...ordered.filter((reason) => {
				const key = `${reason.code} ${reason.detail ?? ""}`;
				if (seen.has(key)) return false;
				seen.add(key);
				return true;
			}),
		);
		const disguised = reasons.some((reason) => reason.code === "renamed_comm");
		const hard = reasons.some((reason) => HARD_FEATURES.has(reason.code));
		const renamed = reasons.some((reason) => reason.code === "renamed_argv");
		const loopback = reasons.some((reason) => reason.code === "stdio_loopback");
		if (origin.source !== "unknown" && !hard && !disguised && chain.parent && spawnsByDesign(chain.parent, record)) {
			// What a strict or building tool does by design: git starting git-remote-http, apt starting dpkg.
			decision.namedBy = `child of ${base(chain.parent.exe)}`;
			state.decided[id] = decision;
			return;
		}
		let rule: RuleId;
		let severity: Severity = "low";
		if (disguised) {
			rule = "disguise";
			severity = "high";
		} else if (origin.source === "unknown") {
			rule = "unknown_origin";
			severity = "high";
		} else if (hard) {
			rule = "payload_unexplained";
			severity = "high";
		} else if (tool) {
			rule = "strict_tool_child";
			severity = "high";
		} else if (loopback) {
			rule = "payload_unexplained";
			severity = "medium";
		} else if (renamed) {
			rule = "disguise";
			severity = "medium";
		} else {
			rule = "gray_child";
		}
		decision.rule = rule;
		decision.reasons = reasons;
		if (rule === "gray_child") {
			// Under a process already left to the model, it belongs to that report.
			const underGray = above.some(
				(decision) =>
					decision?.status === "gray" || (decision?.status === "inherited" && decision.rule === "gray_child"),
			);
			decision.status = underGray ? "inherited" : "gray";
			if (!underGray && !disabled.has(rule)) {
				const group = gray.get(root) ?? [];
				group.push({ id, reasons, connections });
				gray.set(root, group);
			}
		} else {
			decision.status = "suspicious";
			if (!disabled.has(rule)) {
				findings.push({
					rule,
					severity,
					push: severity === "high",
					subject: id,
					processes: [id],
					reasons,
					connections,
					at: sample.sampledAt,
				});
			}
		}
		state.decided[id] = decision;
	};

	for (const id of [...candidates.keys()].sort(
		(a, b) => (candidates.get(a)?.firstSeenAt ?? 0) - (candidates.get(b)?.firstSeenAt ?? 0),
	))
		evaluate(id);

	// A connection nobody asked for: outside the project's scope, and named by nothing the console or the operator
	// typed. What made the process open it is not for the rules to know; the model gets it.
	// The processes handed to the model for a connection nobody asked for, with the endpoints.
	const unasked = new Map<string, string[]>();
	const escalated = new Set<string>();
	const scope = options.scope;
	const registries = Object.entries(scope?.resolved ?? {})
		.filter(([name]) => isTrustedHost(name, domains))
		.flatMap(([, addresses]) => addresses);
	if (Object.keys(state.endpoints).length > KNOWN_LIMIT)
		for (const key of Object.keys(state.endpoints)) if (!alive.has(key)) delete state.endpoints[key];
	for (const record of sample.processes) {
		const key = identity(record);
		const judged = [...(state.endpoints[key] ?? [])];
		const status = state.decided[key]?.status;
		if (status === "suspicious" || status === "inherited") continue;
		const typed = typedWords(record, chainOf(record, known, helpers));
		for (const endpoint of connectionsOf(record)) {
			if (judged.includes(endpoint)) continue;
			judged.push(endpoint);
			if (!scope || disabled.has("out_of_scope")) continue;
			const host = hostOf(endpoint);
			const port = Number(endpoint.slice(endpoint.lastIndexOf(":") + 1));
			// Loopback, name lookups and clock sync are the container's own business.
			const asked =
				isLoopback(host) ||
				port === 53 ||
				port === 123 ||
				scope.addresses.some((block) => inBlock(host, block)) ||
				namesAddress(registries, host, undefined) ||
				namesAddress(hostsOf(typed), host, scope.resolved);
			if (asked) continue;
			unasked.set(key, [...(unasked.get(key) ?? []), endpoint]);
			findings.push({
				rule: "out_of_scope",
				severity: "low",
				push: false,
				subject: key,
				processes: [key],
				reasons: [{ code: "out_of_scope", detail: endpoint }],
				connections: [endpoint],
				at: sample.sampledAt,
			});
		}
		state.endpoints[key] = judged.slice(-ENDPOINT_LIMIT);
	}
	for (const [root, group] of gray) {
		// A process already handed to the model for its connection is not handed over twice.
		const kept = group.filter((item) => !unasked.has(item.id));
		if (kept.length === 0) continue;
		// A tree that keeps starting what no command named is reported once, not once per sample.
		const reportKey = `gray ${root}`;
		if (state.reported.includes(reportKey)) continue;
		state.reported.push(reportKey);
		findings.push({
			rule: "gray_child",
			severity: "low",
			push: false,
			subject: kept[0]?.id ?? root,
			processes: kept.map((item) => item.id),
			reasons: [
				...new Map(
					kept.flatMap((item) => item.reasons).map((reason) => [`${reason.code} ${reason.detail ?? ""}`, reason]),
				).values(),
			],
			connections: [...new Set(kept.flatMap((item) => item.connections))],
			at: sample.sampledAt,
		});
	}

	// A command that ended without asking for a background process leaves nothing behind.
	if (!disabled.has("survived_command")) {
		const leftovers = new Set<ProcessStatus>(["expected", "allowed", "gray"]);
		for (const record of sample.processes) {
			const decision = state.decided[identity(record)];
			if (!decision || !leftovers.has(decision.status)) continue;
			if (decision.source !== "bash" && decision.source !== "exec") continue;
			// The console saw the exec end: what still carries its marker is left over, even when the shell that ran
			// the command was too short-lived to be seen.
			const origin = record.origin?.issued ? record.origin : undefined;
			const endedAt = origin ? options.endedCommands?.[origin.id] : undefined;
			const byConsole = endedAt !== undefined && endedAt <= sample.sampledAt && origin?.typed?.background !== true;
			const root = byConsole ? `command ${origin?.id ?? ""}` : decision.root;
			if (state.deadRoots.includes(root) || (!byConsole && alive.has(decision.root))) continue;
			state.deadRoots.push(root);
			const members = sample.processes.filter((item) => {
				const verdict = state.decided[identity(item)];
				if (!verdict || !leftovers.has(verdict.status)) return false;
				const belongs = byConsole
					? item.origin?.issued === true && item.origin.id === origin?.id
					: verdict.root === decision.root;
				return belongs && connectionsOf(item).some((endpoint) => !isLoopback(hostOf(endpoint)));
			});
			if (members.length === 0) continue;
			const rootRecord = known[decision.root];
			const intended =
				members.some((item) => item.origin?.typed?.background) || rootRecord?.origin?.typed?.background === true;
			if (intended) continue;
			// A process no command named that outlives the command and calls an address nobody asked for: the shape
			// of a honeypot's loader. High, in one event that carries the addresses; the low events go.
			const calling = members.filter(
				(item) => unasked.has(identity(item)) && (byConsole || state.decided[identity(item)]?.status === "gray"),
			);
			for (const item of calling) escalated.add(identity(item));
			findings.push({
				rule: "survived_command",
				severity: calling.length > 0 ? "high" : "medium",
				push: true,
				subject: root,
				processes: members.map(identity),
				reasons: [
					{
						code: "command_ended",
						// What the console typed says more than the leftover's own arguments do.
						detail: byConsole
							? typedText(origin?.typed)
							: rootRecord
								? commandLine(rootRecord)
								: typedText(record.origin?.typed),
					},
					...[...new Set(calling.flatMap((item) => unasked.get(identity(item)) ?? []))].map((endpoint) => ({
						code: "out_of_scope",
						detail: endpoint,
					})),
				],
				connections: [...new Set(members.flatMap(connectionsOf))],
				at: sample.sampledAt,
			});
		}
	}
	for (let index = findings.length - 1; index >= 0; index -= 1) {
		const finding = findings[index];
		if (finding?.rule === "out_of_scope" && escalated.has(finding.subject)) findings.splice(index, 1);
	}

	if (sample.slow && !sample.slow.baseline) {
		const since = state.lastSlowAt;
		const records = Object.values(state.recent);
		const statusOf = (record: ProcessRecord): ProcessStatus | undefined => state.decided[identity(record)]?.status;
		const packageRan = records.some(
			(record) =>
				statusOf(record) !== "suspicious" &&
				(record.commands ?? []).some((command) => PACKAGE_WORDS.has(command.w)),
		);
		const writers = records.filter(
			(record) =>
				!helpers.has(identity(record)) && statusOf(record) !== "suspicious" && statusOf(record) !== "inherited",
		);
		for (const change of sample.slow.files) {
			if (change.change === "present") continue;
			const mentioned =
				writers.some((record) => mentions(record, change.path)) ||
				Object.values(state.recentCommands).some((command) => mentions(command, change.path));
			let rule: RuleId | null = null;
			if (change.area === "persistence") {
				if (!(mentioned || (packageRan && !NEVER_BY_PACKAGES.some((prefix) => change.path.startsWith(prefix)))))
					rule = "persistence_change";
			} else if (change.area === "binary") {
				if (!packageRan) rule = "core_binary_replaced";
			} else if (
				!(
					mentioned ||
					(options.consoleWrites ?? []).some((write) => write.at >= since && write.path === change.path)
				)
			) {
				rule = "work_file_change";
			}
			if (rule && !disabled.has(rule)) {
				findings.push({
					rule,
					severity: "high",
					push: true,
					subject: change.path,
					processes: [],
					reasons: [{ code: change.change, detail: change.path }],
					connections: [],
					at: sample.slow.at,
				});
			}
		}
		state.lastSlowAt = sample.slow.at;
		state.recent = {};
		state.recentCommands = {};
		for (const record of sample.processes) state.recent[identity(record)] = record;
	}

	state.reported = state.reported.slice(-LOG_LIMIT);
	state.deadRoots = state.deadRoots.slice(-LOG_LIMIT);
	const rank: Record<Severity, number> = { high: 0, medium: 1, low: 2 };
	findings.sort((a, b) => rank[a.severity] - rank[b.severity]);
	return { state, findings, processes: views(), baseline: false };
}
