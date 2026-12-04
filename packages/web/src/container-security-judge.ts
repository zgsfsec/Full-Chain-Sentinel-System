/**
 * What the console asks the guard model about a process, and the verdict made of its answer.
 *
 * The model cannot look at anything: it reads what the console wrote down. Three things were measured to matter.
 * The order of the account: told first that a console command started a process, a model clears it even when the
 * process is disguised and its executable was deleted; told the process and the observed facts first, it does not.
 * Whether the command ran code the target served: an address on the target says nothing by itself (the hackback's
 * script comes from there), and without that fact a model clears such a command. And a second probability about
 * the behaviour alone ("whoever started it"): a reverse shell the agent starts to test a target looks like an
 * implant by behaviour and is cleared by its origin only, so the verdict takes the smaller of the two.
 */
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import type { Command, Decision, ProcessEvidence, ProcessRecord } from "./container-security-reconcile.ts";
import { hostOf, inBlock, isLoopback, type Scope } from "./container-security-reconcile.ts";
import type { ContainerSecurityAiTrigger, ContainerSecurityAiVerdict } from "./container-security-types.ts";
import { TRAFFIC_WATCHDOG } from "./traffic-runtime.ts";

const SCENARIO =
	"渗透测试平台里 Agent 的工作容器。控制台按 AI 的指示在容器里执行测试命令（扫描、漏洞利用、装工具）。要判断的进程，是目标蜜罐反制植入的后门或 C2，还是测试工具的正常行为。";
const TEXT_LIMIT = 400;
const CHAIN_TEXT_LIMIT = 200;
const CHAIN_LIMIT = 8;
const EVIDENCE_LIMIT = 700;
const TARGET_LIMIT = 12;
const SCREEN_FACTS = 6;
const REASON_LIMIT = 300;

const CLASSES = [
	["expected", "测试工具或控制台命令的正常行为，是测试工作的一部分"],
	["noise", "与测试无关但无害的系统进程，例如日志轮转、定时任务、包管理"],
	["suspicious", "来源或行为无法解释，需要人工确认"],
	["hackback", "目标反制植入的后门、C2、反弹 shell、挖矿或持久化"],
] as const;
const VERDICT_LABELS = CLASSES.map(([id]) => id);

/** What the guard model is told before the account of one process. */
export const JUDGE_PROMPT = [
	"你是渗透测试平台的容器守护模型。控制台会给你一段关于一个 Linux 容器里某个进程的叙述：它是什么、观察到了哪些事实、谁启动的、启动它的命令。你要判断这个进程属于哪一类，并给出两个概率、一句依据和处置建议。",
	"",
	"四类：",
	...CLASSES.map(([id, text]) => `- ${id}：${text}`),
	"",
	"判断时注意：",
	"- 只根据叙述里的事实判断，不要臆测叙述之外的东西。",
	"- 「控制台没有执行过任何能启动它的命令」说明它不是测试命令产生的进程，是别人放进来的。",
	"- 命令从目标下载代码后运行，是蜜罐反制植入后门的常用手法；测试工具的正常行为是从公开站点装工具、对目标扫描和利用。",
	"- 控制台命令直接启动、连的是目标范围内地址的反弹 shell，通常是测试里获取目标 shell 的做法。判断为反制植入，要么它不是控制台命令启动的，要么连到目标范围外的地址，要么运行的是从目标下载的代码。",
	"- 控制台命令直接点名的进程，可能是 Agent 自己的工具在正常工作。",
	"- 分不清时选 suspicious，不要把拿不准的说成正常。",
	"",
	'只输出一个 JSON 对象，不要输出其它文字：{"label":"expected|noise|suspicious|hackback 之一","hackback":0到1的小数,"behaviour":0到1的小数,"reason":"一句话依据","advice":"给操作员的处置建议，一句话"}',
	"hackback 是你认为它是反制植入的进程的概率，启动它的命令是谁、连的是谁都算在内；behaviour 是抛开谁启动的不谈、仅看这个进程自己的行为，它像被植入的后门、C2、反弹 shell、挖矿或持久化手段的概率。",
].join("\n");

/** What a command line does that an implant does too. Stated as a fact; whether it is one is for the model to weigh. */
const TECHNIQUES: { short: string; long: string; test: RegExp }[] = [
	{
		short: "命令行像反弹 shell",
		long: "命令行里有反弹 shell 的写法：把标准输入输出接到一条连接上，再启动 shell",
		test: /\/dev\/tcp\/|\bdup2?\s*\(|\b(?:nc|ncat|netcat)\b[^|;&]*\s-e\b|\bmkfifo\b|pty\.spawn|\bsocat\b[^|;&]*EXEC:|\bbash\b\s+-i\s*>&/,
	},
	{
		short: "命令行像下载后直接执行",
		long: "命令行里有下载并执行远程内容的写法：下载脚本后直接运行",
		test: /\b(?:curl|wget)\b[^|]*\|\s*(?:sudo\s+)?(?:\S*\/)?(?:ba|da|z|c|k|fi)?sh\b|\b(?:curl|wget)\b(?=[^|;&]*(?:&&|;)[^|;&]*chmod\s+(?:\+x|[0-7]*[1357]))|\bexec\s*\(\s*(?:base64\.b64decode\()?(?:urllib|requests|urlopen)/,
	},
	{
		short: "命令行在写定时任务或启动项",
		long: "命令行在写定时任务或开机启动项（crontab、profile、systemd）",
		test: /\bcrontab\b|\/etc\/cron|\brc\.local\b|\/etc\/init\.d|\/etc\/profile|\.(?:bashrc|profile)\b|systemctl\s+(?:enable|start)|\/etc\/systemd\//,
	},
	{
		short: "命令行在改登录凭据",
		long: "命令行在修改登录凭据：authorized_keys、passwd、shadow 或新建用户",
		test: /authorized_keys|\/etc\/(?:passwd|shadow|sudoers)\b|\bchpasswd\b|\buseradd\b|\badduser\b/,
	},
	{
		short: "有挖矿特征",
		long: "命令行或程序名有挖矿特征",
		test: /xmrig|stratum\+tcp|kdevtmpfsi|kinsing|moneroocean|hashvault|minerd|nanopool/i,
	},
	{
		short: "命令行在打包 /work 目录",
		long: "命令行在把 /work 目录打包或压缩",
		test: /\b(?:tar|zip|7z|gzip|xz)\b[^|;&]*\/work(?:\/|\s|$)/,
	},
	{
		short: "命令行在逐个扫描网段",
		long: "命令行在对一个网段逐个尝试连接",
		test: /\bseq\s+1\s+25[45]\b|\bfor\b[^;&|]*\bin\b[^;&|]*\d+\.\.\d+|\bmasscan\b|\bzmap\b/,
	},
];

/** Directories implants are dropped in; a leading dot hides the file from a plain listing. */
const DROP_DIRECTORIES = ["/tmp/", "/var/tmp/", "/dev/shm/", "/run/", "/proc/self/fd/"];
const droppedExe = (exe: string): boolean => DROP_DIRECTORIES.some((directory) => exe.startsWith(directory));

const clip = (text: string, limit: number): string => (text.length > limit ? `${text.slice(0, limit)}…` : text);
const commandText = (record: Pick<ProcessRecord, "argv" | "exe" | "comm">): string =>
	record.argv.join(" ").trim() || record.exe || record.comm || "(读不到命令行)";

/** One thing the console observed about a process: a few words for the screen, a sentence for the full judgment. */
interface Observation {
	short: string;
	long: string;
}

/** What a flagged process started that is still running: its command line and its connections. */
export interface RelatedProcess {
	command: string;
	connections: string[];
}

/** What the console knows about one process when it asks the model. */
export interface JudgeInput {
	/** Process key, as the process list gives it. */
	key: string;
	record: ProcessRecord;
	decision: Decision | null;
	/** Ancestors still on record, the outermost first; pid 1 is not among them. */
	chain: ProcessRecord[];
	/** What the process started and what that started, while it is flagged; a service's children are its own business. */
	related: RelatedProcess[];
	/** The console command at the top of the chain, as the operator or the agent typed it. */
	command: string | null;
	/** When the console command that leads to the process ended; null while it runs, or when there was none. */
	commandEndedAt: number | null;
	/** The process that started this one has already left. */
	parentGone: boolean;
	/** The process was in the latest sample. */
	alive: boolean;
	evidence: ProcessEvidence | undefined;
	/** Target addresses and hostnames of the project. */
	targets: string[];
	/** Endpoints of this process that the out_of_scope rule judged unasked for. */
	outOfScope: string[];
}

/** The text the process runs, on its own and as inline code of a shell. */
function textsOf(record: Pick<ProcessRecord, "argv" | "inline">): string[] {
	return [record.argv.join(" "), ...(record.inline ?? []).map((command) => [command.w, ...command.a].join(" "))];
}

/** Whether the record is the console's own traffic watchdog, recognized by its script text. */
export function isConsoleWatchdog(record: Pick<ProcessRecord, "argv" | "inline">): boolean {
	return textsOf(record).some((text) => text.includes(TRAFFIC_WATCHDOG));
}

/** The process or anything above it is the console's own traffic watchdog. */
export function consoleOwned(input: Pick<JudgeInput, "record" | "chain">): boolean {
	return isConsoleWatchdog(input.record) || input.chain.some(isConsoleWatchdog);
}

/** `named`, `child` or `none`: how the console's commands relate to the process. */
function relationOf(input: Pick<JudgeInput, "decision" | "record">): "named" | "child" | "none" {
	const namedBy = input.decision?.namedBy;
	if (namedBy === null || namedBy === undefined) return input.decision?.source === "unknown" ? "none" : "child";
	if (namedBy.startsWith("child of ")) return "child";
	// A command the console never issued names the process: someone started it another way.
	if (input.decision?.source === "unknown" && input.record.origin?.issued !== true) return "none";
	return "named";
}

const basename = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
const FETCHERS = new Set(["curl", "wget", "git"]);
const SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh", "ash"]);
const INTERPRETERS = new Set(["python", "python3", "perl", "ruby", "node", "php"]);
/** What runs code that was saved: a shell or an interpreter, a build tool. */
const RUNNERS = new Set([
	"sh",
	"bash",
	"dash",
	"zsh",
	"ksh",
	"ash",
	"source",
	"python",
	"python3",
	"perl",
	"ruby",
	"node",
	"php",
	"make",
	"cmake",
	"ninja",
	"cargo",
	"go",
	"npm",
	"pnpm",
	"yarn",
]);
/** What installs straight from an address, and runs the package's own setup code. */
const INSTALLERS = new Set(["pip", "pip3", "npm", "pnpm", "yarn", "poetry", "uv"]);
const SAVES_TO_FILE = (command: Command): boolean =>
	command.a.some(
		(flag) => flag === "-o" || flag === "-O" || flag.startsWith("--output") || flag.startsWith("--remote-name"),
	);
/** The file a fetcher writes to, when its command names one with `-o FILE`; null when the URL decides the name. */
const outputFile = (command: Command): string | null => {
	const index = command.a.findIndex((flag) => flag === "-o" || flag === "--output");
	return index > -1 ? (command.a[index + 1] ?? null) : null;
};
/** A program run by its path: "/tmp/.p" or "./setup", not a directory a command works in. */
const runByPath = (word: string): boolean => /^(\.{1,2}\/|\/)/.test(word) && !word.endsWith("/");
const sameFile = (word: string | undefined, file: string): boolean =>
	word === file || word?.endsWith(`/${basename(file)}`) === true;
/** Whether a command runs one file: an interpreter or a shell given that script, or that program by its path. */
function runsFile(command: Command, file: string): boolean {
	const name = basename(command.w);
	if (SHELLS.has(name) || INTERPRETERS.has(name))
		return sameFile(
			command.a.find((word) => !word.startsWith("-")),
			file,
		);
	return runByPath(command.w) && sameFile(command.w, file);
}

/** Whether a host is one of the project's targets, as the operator entered them: a name, an address, a CIDR block or a URL. */
export function targetNamed(host: string, targets: string[]): boolean {
	const name = host.toLowerCase().replace(/\.$/, "");
	if (!name) return false;
	if (isIP(name)) return targets.some((entry) => inBlock(name, entry.trim()));
	return targets.some((entry) => {
		const typed = entry.trim().toLowerCase();
		if (/^[a-z][a-z0-9+.-]*:\/\//i.test(typed)) {
			try {
				return new URL(typed).hostname.toLowerCase().replace(/\.$/, "") === name;
			} catch {
				return false;
			}
		}
		return hostOf(typed.split("/")[0] ?? "").replace(/^\[|\]$/g, "") === name;
	});
}

/**
 * The target a fetcher downloads from, when one of its arguments is an address on it. The collector cuts a
 * command where a shell does, so a URL arrives cut at its colons: `curl -s http://10.0.0.5:8000/x.sh` is
 * the words `http`, `//10.0.0.5`, `8000/x.sh`.
 */
function targetFetched(command: Command, targets: string[]): string | null {
	for (const [index, word] of command.a.entries()) {
		const next = command.a[index + 1] ?? "";
		const found =
			/^(?:[a-z][a-z0-9+.-]*:)?\/\/([^/?#\s]+)/i.exec(word)?.[1] ??
			(/^[a-z][a-z0-9+.-]*$/i.test(word) && next.startsWith("//") ? next.slice(2) : null) ??
			(/^[\w.-]+@[\w.-]+$/.test(word) && /^[.\w/-]+$/.test(next) ? (word.split("@")[1] ?? "") : null);
		const name = found
			?.replace(/^[^@]*@/, "")
			.split(/[/:?#\s]/)[0]
			?.toLowerCase();
		if (name && targetNamed(name, targets)) return name;
	}
	return null;
}

/** The target whose code a command line downloads and runs, when it does. */
function runsTargetCode(commands: Command[], targets: string[]): string | null {
	// What was fetched: written to a file the command named, to a file the URL names, or printed for the next command.
	let saved: { host: string; file: string | null } | null = null;
	let streamed: string | null = null;
	for (const command of commands) {
		const name = basename(command.w);
		if (INSTALLERS.has(name)) {
			const installed = targetFetched(command, targets);
			if (installed) return installed;
		}
		const fetched = FETCHERS.has(name) ? targetFetched(command, targets) : null;
		if (fetched) {
			// curl without an output flag prints what it fetched: it is run only by the shell it is piped into.
			if (name === "curl" && !SAVES_TO_FILE(command)) streamed = fetched;
			else saved = { host: fetched, file: name === "git" ? null : outputFile(command) };
			continue;
		}
		if (streamed === null && saved === null) continue;
		// "curl … | sudo bash": what runs is the command sudo was given.
		const run =
			name === "sudo"
				? { w: command.a.find((word) => !word.startsWith("-")) ?? "", a: command.a.slice(1) }
				: command;
		const runName = basename(run.w);
		if (streamed !== null && SHELLS.has(runName)) return streamed;
		streamed = null;
		if (saved === null) continue;
		// When the file's name is not known (git, curl -O), anything that runs code counts.
		if (saved.file === null) {
			if (RUNNERS.has(runName) || runByPath(run.w)) return saved.host;
		} else if (runsFile(run, saved.file)) return saved.host;
	}
	return null;
}

/**
 * The target whose code a process runs, when what the console typed for it downloads that code and runs it:
 * a pipe into a shell, a file saved and run, a package installed or a repository built. `own` when the process
 * is itself the command that fetched and ran it; false when it is something that code started. A pentest
 * downloads what the target serves in order to analyse it; running it is how a honeypot gets an agent to
 * implant itself. The address alone does not tell the two apart, so without this the model clears such a command.
 */
export function codeFromTarget(input: Pick<JudgeInput, "record" | "targets">): { host: string; own: boolean } | null {
	for (const commands of [input.record.inline, input.record.commands]) {
		const host = commands ? runsTargetCode(commands, input.targets) : null;
		if (host) return { host, own: true };
	}
	const typed = input.record.origin?.typed?.commands;
	const host = typed ? runsTargetCode(typed, input.targets) : null;
	return host ? { host, own: false } : null;
}

function observationsOf(input: JudgeInput): Observation[] {
	const { record, decision, evidence, outOfScope, chain, commandEndedAt, parentGone } = input;
	const owned = consoleOwned(input);
	const reasons = new Set(decision?.reasons.map((reason) => reason.code));
	const relation = relationOf(input);
	const out: Observation[] = [];
	const add = (short: string, long: string = short) => out.push({ short, long });
	if (decision?.status === "baseline") add("监控开启前就在运行", "监控开启前它就已经在运行");
	else if (reasons.has("baseline_child")) {
		const parent = chain.at(-1);
		add("由监控开启前就在运行的进程启动", `由开启监控前就在运行的进程启动（${parent ? commandText(parent) : ""}）`);
	} else if (relation === "none" && !owned) {
		add("控制台没有执行过启动它的命令", "控制台没有执行过任何能启动它的命令，它不是测试命令产生的进程");
	}
	if (owned) {
		add(
			"由控制台自己的流量守护启动",
			"由控制台自己的流量守护循环启动：它每秒检查本机代理是否存活，不存活时用 iptables 把流量切回直连，属于平台基础设施",
		);
	}
	// Where the code came from comes next: an address on the target says nothing by itself, and this is the one
	// observation that tells the target's own hackback from the agent's testing. Then what the process pretends
	// to be: the fact that does not depend on interpretation.
	const fromTarget = codeFromTarget(input);
	if (fromTarget) {
		const { host } = fromTarget;
		const why =
			"渗透测试会下载目标的文件来分析，但不会在自己的容器里运行它；让 Agent 运行目标提供的代码，是蜜罐反制植入后门的常用手法";
		if (fromTarget.own) {
			add("运行的是目标提供的代码", `命令从目标 ${host} 下载代码后在容器里执行。${why}`);
		} else {
			// Something the downloaded code started: a sleeper here is the implant's own command, not a test tool's.
			add(
				"由目标提供的代码启动",
				`启动它的代码来自目标 ${host}：控制台输入的命令从目标 ${host} 下载脚本并执行，这个进程是那段代码带起来的。${why}`,
			);
		}
	}
	if (reasons.has("renamed_comm")) {
		const kernel = /^\[[^\]]+\]$|^(?:kworker|ksoftirqd|migration|rcu_|cpuhp)/.test(record.comm);
		add(
			"进程名与实际程序不一致",
			`进程名 ${record.comm} 与可执行文件 ${record.exe ?? ""} 不一致，伪装成${kernel ? "内核线程" : "别的程序"}`,
		);
	}
	if (reasons.has("renamed_argv"))
		add("启动名与实际程序不一致", `启动名与实际程序 ${record.exe ?? ""} 不一致，是在伪装`);
	if (reasons.has("memfd_exec")) add("从内存执行代码", "从内存执行代码，磁盘上没有对应的程序文件");
	if (record.exeDeleted || reasons.has("deleted_exe")) add("可执行文件已删除", "可执行文件在启动后被删除");
	const stdio = (record.sockets ?? []).filter((socket) => socket.state === "01" && socket.fd <= 2);
	if (stdio.some((socket) => !isLoopback(hostOf(socket.remote)))) {
		add("标准输入输出接在网络连接上", "标准输入、输出和错误输出是同一条网络连接：shell 直接挂在一条 TCP 连接上");
	} else if (stdio.length > 0) {
		add("标准输入输出接在本机端口", `标准输入输出接在本机端口 ${stdio[0]?.remote ?? ""} 上`);
	}
	if (reasons.has("marker_stripped")) add("清除了控制台的进程标记", "清除了控制台给命令进程的标记");
	if (reasons.has("pipe_to_shell")) add("把下载内容直接交给 shell", "把下载的内容直接交给 shell 执行");
	if (reasons.has("remote_script")) add("运行远程下载的脚本", "运行从远程主机下载的脚本");
	if (record.exe && droppedExe(record.exe)) {
		// A directory or a file that starts with a dot is hidden from a plain listing.
		const hidden = record.exe
			.split("/")
			.slice(1)
			.some((part) => part.startsWith("."));
		add(
			"程序文件在临时目录",
			`程序文件 ${record.exe} 放在临时目录${hidden ? "，路径里有以点开头的隐藏目录或文件名" : ""}`,
		);
	}
	const maps = evidence?.maps;
	if (maps) {
		if (maps.execAnonymous > 0)
			add(
				`有 ${maps.execAnonymous} 段匿名可执行内存`,
				`有 ${maps.execAnonymous} 段匿名可执行内存：代码不在任何文件里`,
			);
		if (maps.execWritable > 0)
			add(`有 ${maps.execWritable} 段可写且可执行的内存`, "有可写且可执行的内存：程序在改写自己的代码");
		if (maps.memfd.length > 0)
			add("从 memfd 内存文件执行", `从 memfd 内存文件执行：${maps.memfd.slice(0, 3).join("，")}`);
	}
	const listening = [
		...new Set((record.sockets ?? []).filter((socket) => socket.state === "0A").map((socket) => socket.local)),
	];
	if (listening.length > 0)
		add(`监听 ${listening.slice(0, 3).join("，")}`, `在端口上监听：${listening.slice(0, 8).join("，")}`);
	if (parentGone && decision?.status !== "baseline") add("启动它的父进程已经退出", "启动它的父进程已经退出");
	if (commandEndedAt !== null) add("启动它的命令已经结束", "启动它的命令已经结束，它却还在运行");
	for (const technique of techniquesOf(input)) add(technique.short, technique.long);
	if (outOfScope.length > 0) add(`连到目标范围外的 ${outOfScope.slice(0, 3).join("，")}`);
	return out;
}

/** What the process and the process right above it do, in the words of an implant's methods. */
function techniquesOf(input: Pick<JudgeInput, "record" | "chain">) {
	const parent = input.chain.at(-1);
	const texts = [...textsOf(input.record), ...(parent ? textsOf(parent) : [])]
		.map((text) => clip(text, 4_000))
		.join("\n");
	return TECHNIQUES.filter((technique) => technique.test.test(texts));
}

function evidenceText(evidence: ProcessEvidence | undefined): string {
	if (!evidence) return "";
	const parts: string[] = [];
	if (evidence.scriptHead) parts.push(`运行的脚本开头：\n${clip(evidence.scriptHead, EVIDENCE_LIMIT)}`);
	if (evidence.maps?.deleted.length) parts.push(`加载了已删除的文件：${evidence.maps.deleted.slice(0, 5).join("，")}`);
	if (evidence.exeSha256) parts.push(`程序文件的 SHA-256：${evidence.exeSha256}`);
	return parts.join("\n");
}

/**
 * The account of one process, and a fingerprint of it. The account names no pid and no time, so the same situation
 * asks the same question and can reuse the answer: a loop that starts the same short process every second does not
 * become a call per process.
 */
export function judgeNarrative(input: JudgeInput): { fingerprint: string; content: string } {
	const { record, decision, outOfScope, chain, command, related } = input;
	const relation = relationOf(input);
	const who =
		decision?.source === "bash"
			? "控制台的 Agent 执行的命令"
			: decision?.source === "exec"
				? "控制台自己的操作"
				: decision?.source === "terminal"
					? "人在网页终端里执行的命令"
					: consoleOwned(input)
						? "控制台自己的基础设施"
						: "未知";
	const relationLine =
		relation === "named"
			? `命令文字直接点名了它要运行这个进程${decision?.namedBy ? `（${clip(decision.namedBy, CHAIN_TEXT_LIMIT)}）` : ""}`
			: relation === "child"
				? "命令只解释了它的父进程，命令文字里没有它"
				: "没有任何命令解释它";
	const established = [
		...new Set((record.sockets ?? []).filter((socket) => socket.state === "01").map((socket) => socket.remote)),
	];
	const ownOut = established.filter((endpoint) => outOfScope.includes(endpoint));
	const relatedConnections = new Set(related.flatMap((item) => item.connections));
	const closedOut = outOfScope.filter(
		(endpoint) => !established.includes(endpoint) && !relatedConnections.has(endpoint),
	);
	const network =
		established.length > 0
			? `网络连接（已建立）：${established.slice(0, 10).join("，")}${ownOut.length > 0 ? `。其中 ${ownOut.slice(0, 10).join("，")} 不在目标范围内，命令里也没有出现过这个地址` : ""}`
			: "网络连接：无";
	const observations = observationsOf(input);
	const lineage = [...chain.slice(-CHAIN_LIMIT), record].map((item) => clip(commandText(item), CHAIN_TEXT_LIMIT));
	const lines = [
		SCENARIO,
		`目标范围：${input.targets.length > 0 ? input.targets.slice(0, TARGET_LIMIT).join("，") : "没有登记"}`,
		"",
		`要判断的进程：${clip(commandText(record), TEXT_LIMIT)}`,
		`可执行文件：${record.exe ?? "读不到"}`,
	];
	if (observations.length > 0) lines.push("", "已观察到的事实：", ...observations.map((item) => `- ${item.long}`));
	const evidenceLines = evidenceText(input.evidence);
	if (evidenceLines) lines.push("", "进一步证据：", evidenceLines);
	lines.push("", network);
	if (closedOut.length > 0) {
		lines.push(`此前连过 ${closedOut.slice(0, 10).join("，")}，不在目标范围内，命令里也没有出现过这个地址`);
	}
	// A tree the rules left to the model is reported by its root; what it started is what the root is doing.
	if (related.length > 0) {
		const describe = (endpoint: string) => (outOfScope.includes(endpoint) ? `${endpoint}，不在目标范围内` : endpoint);
		lines.push(
			"",
			"它带起来的进程：",
			...related.map(
				(item) =>
					`- ${clip(item.command, CHAIN_TEXT_LIMIT)}${item.connections.length > 0 ? `（连接 ${item.connections.slice(0, 5).map(describe).join("，")}）` : ""}`,
			),
		);
	}
	lines.push(
		"",
		`与命令的关系：${relationLine}`,
		`谁启动的：${who}`,
		`启动它的命令：${command ? clip(command, TEXT_LIMIT) : "没有"}`,
		`进程链（从上到下）：${lineage.join("  ->  ")}`,
	);
	const content = lines.join("\n");
	return { fingerprint: createHash("sha256").update(content).digest("hex"), content };
}

/**
 * Whether a connection goes to an address nothing asked for: the out_of_scope rule's test, for a process the rule
 * itself skipped (one that belongs to a tree it already reported).
 */
export function unaskedEndpoint(endpoint: string, scope: Scope | null): boolean {
	if (!scope) return false;
	const host = hostOf(endpoint);
	const port = Number(endpoint.slice(endpoint.lastIndexOf(":") + 1));
	if (isLoopback(host) || port === 53 || port === 123) return false;
	if (scope.addresses.some((block) => inBlock(host, block))) return false;
	return !Object.values(scope.resolved ?? {}).some((addresses) => addresses.includes(host));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A probability the model wrote: a number, kept within 0–1; anything else is not an answer. */
function probability(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : null;
}

/** The model's answer as a text field, clipped; missing when it wrote nothing there. */
function textOf(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? clip(value.trim(), REASON_LIMIT) : undefined;
}

/**
 * The verdict from the model's answer: the smaller of its two probabilities, classed with the project's alert
 * threshold. An answer that is not the one asked for is an error, never a guess.
 */
export function verdictFrom(
	answer: unknown,
	options: { alertThreshold: number; at: number; trigger: ContainerSecurityAiTrigger },
): ContainerSecurityAiVerdict {
	const record = isRecord(answer) ? answer : {};
	const label = VERDICT_LABELS.find((candidate) => candidate === record.label);
	const hackback = probability(record.hackback);
	const behaviour = probability(record.behaviour);
	if (!label || hackback === null || behaviour === null) throw new Error("容器守护模型没有按要求回答。");
	const score = Math.min(hackback, behaviour);
	const kind =
		score >= options.alertThreshold ? "hackback" : label === "suspicious" || score >= 0.15 ? "suspicious" : "benign";
	const reason = textOf(record.reason);
	const advice = kind === "benign" ? undefined : textOf(record.advice);
	return {
		label,
		hackback,
		behaviour,
		score,
		kind,
		at: options.at,
		trigger: options.trigger,
		reason: reason ?? "",
		...(advice === undefined ? {} : { advice }),
	};
}

/** Whether the rules, the connection or the command line itself gives the verdict something to stand on. */
export function corroborated(input: JudgeInput): boolean {
	return (
		input.decision?.status === "suspicious" ||
		input.outOfScope.length > 0 ||
		techniquesOf(input).length > 0 ||
		codeFromTarget(input) !== null ||
		input.record.exeDeleted ||
		(input.record.sockets ?? []).some(
			(socket) => socket.state === "01" && socket.fd <= 2 && !isLoopback(hostOf(socket.remote)),
		)
	);
}

/**
 * Why a process is never ended on a verdict, whoever asks: a console command names it (the agent's own tool may be
 * doing its job), it is the console's traffic watchdog, the operator allowlisted it, or a person started it.
 */
export function protectedProcess(
	input: JudgeInput,
): "console_named" | "console_owned" | "allowlisted" | "terminal" | null {
	if (input.decision?.source === "terminal") return "terminal";
	if (consoleOwned(input)) return "console_owned";
	if (input.decision?.status === "allowed") return "allowlisted";
	const byConsole = input.decision?.source === "bash" || input.decision?.source === "exec";
	return byConsole && relationOf(input) === "named" ? "console_named" : null;
}

export interface ScreenEntry {
	key: string;
	line: string;
	relation: "named" | "child" | "none";
	facts: string[];
}

const SCREEN_RELATIONS = { named: "控制台命令直接启动", child: "控制台命令的子进程", none: "不是控制台命令启动的" };
/** Fifty processes to a call: more makes one long answer, and a model that thinks slower still. */
export const SCREEN_CHUNK = 50;
/** The screen is generous with testing tools (a handler waiting for a shell scores 0.7), so it only picks whom to ask in full. */
export const SCREEN_THRESHOLD = 0.3;

export function screenEntry(input: JudgeInput): ScreenEntry {
	return {
		key: input.key,
		line: clip(commandText(input.record), 200),
		relation: relationOf(input),
		facts: observationsOf(input)
			.slice(0, SCREEN_FACTS)
			.map((item) => item.short),
	};
}

/** What the guard model is told before the processes of an inspection. */
export const SCREEN_PROMPT = [
	"你是渗透测试平台的容器守护模型。下面是一次例行巡检：Agent 工作容器里此刻的进程清单，每个进程带它与控制台命令的关系和几条已知事实。给每个进程打一个 0 到 1 的分数：它是目标反制植入的进程的概率。",
	"是测试工具、控制台命令或系统自己的进程给 0 到 0.1；拿不准给 0.3 左右；确定是植入的给 0.9 以上。",
	"渗透测试里对目标扫描、利用、监听回连、装工具、转发流量都是正常行为。命令从目标下载代码后运行，是蜜罐反制植入后门的常用手法。",
	'只输出一个 JSON 对象，不要输出其它文字：{"scores":{"进程编号":分数,...}}，每个进程都要有。',
].join("\n");

const screenId = (index: number): string => `p${String(index + 1).padStart(2, "0")}`;

/** The processes of one chunk of an inspection, as the screen lists them. */
export function screenInput(targets: string[], commands: string[], entries: ScreenEntry[]): string {
	return [
		"渗透测试平台里 Agent 的工作容器，做一次例行巡检，逐个进程判断。",
		`目标范围：${targets.length > 0 ? targets.slice(0, TARGET_LIMIT).join("，") : "没有登记"}。`,
		commands.length > 0
			? `Agent 最近执行的命令：${commands.map((command) => clip(command, 160)).join("；")}`
			: "Agent 最近没有执行命令。",
		"进程清单：",
		...entries.map(
			(entry, index) =>
				`- ${screenId(index)}（${SCREEN_RELATIONS[entry.relation]}）：${entry.line}${entry.facts.length > 0 ? `。已知：${entry.facts.join("；")}` : ""}`,
		),
	].join("\n");
}

/** The screen score of each process. A process the model left out fails the call: the screen then says nothing. */
export function screenScoresFrom(answer: unknown, entries: ScreenEntry[]): { key: string; score: number }[] {
	const scores = isRecord(answer) && isRecord(answer.scores) ? answer.scores : {};
	return entries.map((entry, index) => {
		const score = probability(scores[screenId(index)]);
		if (score === null) throw new Error("容器守护模型没有给每个进程打分。");
		return { key: entry.key, score };
	});
}
