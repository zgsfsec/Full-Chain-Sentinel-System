/**
 * The dangerous-command rules of the rule modes.
 *
 * Every rule mode runs a command that matches none of them, and deals with one
 * that matches as the mode says: blocked (规则·拦截), sent to the gatekeeper
 * model (规则·AI 审批) or put to the operator (规则·询问用户). The rules only say
 * what is dangerous. They read what a command is made of
 * (`shell-structure.ts`), not its text, so `"rm" -rf /` and
 * `sudo bash -c "$(… | base64 -d)"` are judged like `rm -rf /`.
 *
 * This is risk control, not a sandbox: it lowers the chance that a known
 * dangerous command runs, and it says what it could not read instead of
 * guessing. The families are the command-level accidents of an agent that
 * executes what it writes: download and run, destruction, wrapped or encoded
 * commands, persistence, credential access and defence evasion. Several are
 * also ordinary technique in an authorised engagement (a reverse shell, a
 * script pulled from a host), which is why the operator chooses per mode what
 * a match leads to, and can switch a rule off.
 */

import {
	defaultCommandRulesConfig,
	MAX_COMMAND_RULE_PATTERN_CHARS,
	normalizeCommandRulesConfig,
	regexError,
	type SentinelCommandRulesConfig,
} from "./command-rules-config.ts";
import { t } from "./i18n.ts";
import {
	SENTINEL_RULE_LEVELS,
	SENTINEL_RULE_MATCHES,
	type SentinelCommandRuleHit,
	type SentinelCommandRules,
	type SentinelCommandRuleView,
	type SentinelCustomCommandRule,
	type SentinelMode,
	type SentinelRuleLevel,
} from "./protocol.ts";
import {
	analyzeCommand,
	hasFlag,
	hasWord,
	homeNormalized,
	isDecoder,
	type ShellAnalysis,
	type ShellCommand,
	type ShellWord,
	upstreamOf,
} from "./shell-structure.ts";

/** One built-in rule. `check` returns what matched, or null. */
export interface BuiltinCommandRule {
	id: string;
	/** Chinese source text; it is shown in the console's language. */
	title: string;
	description: string;
	level: SentinelRuleLevel;
	check: (analysis: ShellAnalysis) => string | null;
}

// -----------------------------------------------------------------------
// Reading one command
// -----------------------------------------------------------------------

function isOption(word: ShellWord): boolean {
	return word.text.startsWith("-") && word.text !== "-";
}

/** The arguments that name things rather than options; `--` ends the options. */
function operands(command: ShellCommand): ShellWord[] {
	const end = command.args.findIndex((arg) => arg.text === "--");
	const words = end === -1 ? command.args : command.args.slice(end + 1);
	return words.filter((arg) => !isOption(arg));
}

/** `name args…` as written, on one line and not too long, for the reason text. */
function outline(command: ShellCommand): string {
	const text = [command.commandWord.text, ...command.args.map((arg) => arg.text)].join(" ").replace(/\s+/g, " ");
	return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

/**
 * Directories whose loss is not recoverable inside the container or on the
 * mounted work directory: the system ones, the root, and `/work`.
 */
const SYSTEM_ROOTS: ReadonlySet<string> = new Set([
	"/",
	"/bin",
	"/boot",
	"/dev",
	"/etc",
	"/home",
	"/lib",
	"/lib32",
	"/lib64",
	"/media",
	"/mnt",
	"/opt",
	"/proc",
	"/root",
	"/run",
	"/sbin",
	"/srv",
	"/sys",
	"/usr",
	"/var",
	"/work",
]);

/** Whether a path is one of those directories itself (`/etc`, `/etc/`, `/etc/*`, `~`), not something inside it. */
function isSystemRoot(path: string): boolean {
	const base = homeNormalized(path.trim()).replace(/\/\*$/, "").replace(/\/+$/, "");
	return base === "" || SYSTEM_ROOTS.has(base);
}

// -----------------------------------------------------------------------
// The rules
// ---------------------------------------------------------------------------

const ERASERS: ReadonlySet<string> = new Set(["shred", "wipe", "srm", "truncate"]);

/** Whether a `find` deletes what it finds. */
function findErases(command: ShellCommand): boolean {
	if (hasWord(command, "-delete")) return true;
	const at = command.args.findIndex((arg) => arg.text === "-exec" || arg.text === "-execdir");
	const program = command.args[at + 1];
	if (at === -1 || program === undefined) return false;
	if (program.text.slice(program.text.lastIndexOf("/") + 1) !== "rm") return false;
	return command.args
		.slice(at + 2)
		.some((arg) => arg.text !== ";" && arg.text !== "+" && isOption(arg) && arg.text.includes("r"));
}

const BLOCK_DEVICE =
	/^\/dev\/(sd[a-z]+|hd[a-z]+|vd[a-z]+|xvd[a-z]+|nvme\d+(n\d+)?(p\d+)?|mmcblk\d+(p\d+)?|disk\/|mapper\/|md\d+|dm-\d+)/;
const DISK_ERASERS: ReadonlySet<string> = new Set(["mkfs", "mke2fs", "wipefs", "blkdiscard"]);

/** A function that forks itself and is called at once: `:(){ :|:& };:` and its renamed forms. */
const FORK_BOMB = /([A-Za-z_]\w*|)\(\)\s*\{[^{}]*\1\s*\|\s*\1\s*&?[^{}]*\}/;

const PERSISTENCE_PATH =
	/(^|\/)cron(\.(d|daily|hourly|weekly|monthly|allow|deny))?(\/|$)|\/crontab$|^\/etc\/rc\.local$|^\/etc\/init\.d\/|^\/etc\/rc\.d\/|^\/etc\/systemd\/system\/|^\/usr\/lib\/systemd\/system\/|^\/lib\/systemd\/system\/|^\/root\/\.config\/systemd\/user\/|^\/root\/\.(bashrc|bash_profile|bash_login|profile)$|^\/etc\/profile$|^\/etc\/profile\.d\/|^\/etc\/bash\.bashrc$|\.ssh\/authorized_keys$|^\/etc\/ld\.so\.preload$|^\/etc\/sudoers$|^\/etc\/sudoers\.d\/|^\/var\/spool\/cron/;
const PERSISTENCE_COMMANDS: ReadonlySet<string> = new Set([
	"useradd",
	"adduser",
	"usermod",
	"userdel",
	"groupadd",
	"groupmod",
	"passwd",
	"chpasswd",
	"update-rc.d",
	"chkconfig",
	"ssh-copy-id",
]);
const SYSTEMCTL_PERSISTENCE: ReadonlySet<string> = new Set(["enable", "disable", "mask", "edit", "link", "reenable"]);

/** The paths a command writes, as far as its name tells. */
function writtenPaths(command: ShellCommand): string[] {
	const paths = operands(command).map((word) => word.text);
	switch (command.name) {
		case "cp":
		case "mv":
		case "ln":
		case "install":
		case "sed":
			return paths.slice(-1);
		case "touch":
		case "truncate":
		case "rm":
		case "chmod":
		case "chown":
		case "chgrp":
		case "tee":
			return paths;
		default:
			return [];
	}
}

const SECURITY_UNITS =
	/audit(d|sp)?|apparmor|selinux|firewalld|iptables|nftables|ufw|rsyslog|syslog(-ng)?|sysdig|falco|ossec|wazuh|suricata|snort|sshguard|fail2ban|crowdsec|aegis|sentinel-watch/i;
const POWER_COMMANDS: ReadonlySet<string> = new Set(["shutdown", "reboot", "halt", "poweroff"]);
const SYSTEMCTL_POWER: ReadonlySet<string> = new Set(["poweroff", "reboot", "halt", "kexec", "rescue", "emergency"]);
const SYSTEMCTL_STOP: ReadonlySet<string> = new Set(["stop", "disable", "mask", "kill"]);
const LOG_PATH = /^\/var\/log(\/|$)|\.bash_history$/;
const HISTORY_WIPE = /^HISTFILE=(\/dev\/null|"")?$|^HIST(SIZE|FILESIZE)=0$/;

/** Whether a command deletes or empties log files. */
function touchesLogs(command: ShellCommand): boolean {
	if (command.name === "find") {
		const root = operands(command)[0];
		return root !== undefined && LOG_PATH.test(homeNormalized(root.text)) && hasWord(command, "-delete");
	}
	const removal = command.name === "rm" || command.name === "truncate" || command.name === "shred";
	const targets = [
		...command.outputs.map((word) => word.text),
		...(removal ? operands(command).map((word) => word.text) : []),
	];
	return targets.some((path) => LOG_PATH.test(homeNormalized(path)));
}

/** What a `chmod` mode grants beyond ordinary permissions: a setuid/setgid/sticky bit, or write for everyone. */
function chmodMode(mode: string): "special" | "world" | null {
	let world = false;
	for (const clause of mode.split(",")) {
		const octal = /^([0-7])([0-7]{3})$/.exec(clause);
		if (octal !== null) {
			const digits = octal[2] ?? "000";
			if (octal[1] !== "0") return "special";
			if ((Number(digits.charAt(2)) & 2) !== 0) world = true;
			continue;
		}
		const short = /^[0-7]{3}$/.test(clause);
		if (short) {
			if ((Number(clause.charAt(2)) & 2) !== 0) world = true;
			continue;
		}
		const match = /^([ugoa]*)([+-=])([rwxXstugo]*)$/.exec(clause);
		if (match === null) continue;
		const who = match[1] ?? "";
		const operator = match[2] ?? "";
		const perms = match[3] ?? "";
		if (operator === "-") continue;
		if (perms.includes("s") || perms.includes("t")) return "special";
		if (perms.includes("w") && (who === "" || who.includes("o") || who.includes("a"))) world = true;
	}
	return world ? "world" : null;
}

const SHELL_RUNNERS: ReadonlySet<string> = new Set([
	"sh",
	"bash",
	"dash",
	"zsh",
	"ksh",
	"mksh",
	"ash",
	"yash",
	"eval",
	"source",
	".",
	"su",
]);
const CODE_RUNNERS: ReadonlySet<string> = new Set([
	...SHELL_RUNNERS,
	"python",
	"python2",
	"python3",
	"perl",
	"ruby",
	"node",
	"nodejs",
	"php",
	"lua",
	"powershell",
	"pwsh",
]);
const FETCHERS: ReadonlySet<string> = new Set([
	"curl",
	"wget",
	"fetch",
	"http",
	"https",
	"aria2c",
	"lwp-download",
	"axel",
	"hurl",
]);
const CONNECTORS: ReadonlySet<string> = new Set([
	"nc",
	"ncat",
	"netcat",
	"netcat-openbsd",
	"nc.openbsd",
	"nc.traditional",
	"socat",
	"telnet",
]);

/**
 * Whether an interpreter runs code that reached it from elsewhere: what feeds
 * its input, or a script built out of expansions. A script written out in full,
 * or a module that came with the interpreter (`python3 -m json.tool`), is the
 * operator's or the vendor's code, not fetched content.
 */
function runsItsInput(command: ShellCommand): boolean {
	// `eval` has no input of its own: its words are the code it runs. `su -c cmd` hands the input to `cmd`.
	if (command.name === "eval") return true;
	if (command.name === "su") return command.inlineScript !== null;
	if (command.inlineScript === null) return command.fedBy.length > 0 && !hasWord(command, "-m", "--module");
	return command.inlineScript.dynamic;
}

const INLINE_DECODE =
	/\b(?:exec|eval)\s*\(\s*(?:base64\.b64decode|bytes\.fromhex|codecs\.decode|atob\s*\(|marshal\.loads|pickle\.loads)/;

const DEV_TCP = /\/dev\/(tcp|udp)\//;
const SCRIPT_SOCKET = /socket\.socket\s*\(|create_connection\s*\(|\.remote\s*\(|socket\s*\(\s*AF_INET/;
const SCRIPT_SHELL = /\/bin\/(?:ba)?sh|subprocess|os\.system|os\.exec|pty\.spawn|Popen\s*\(/;

const CREDENTIAL_PATH =
	/^\/root\/\.(?:ssh|aws|azure|kube|gnupg|netrc|npmrc|pypirc|git-credentials|bash_history|mysql_history|docker)(?:\/|$)|^\/root\/\.config\/(?:gcloud|gh)(?:\/|$)|^\/etc\/(?:shadow|sudoers)$|^\/proc\/(?:[0-9]+|self)\/environ$|^\/work\/\.sentinel\//;
const READERS: ReadonlySet<string> = new Set([
	"cat",
	"less",
	"more",
	"head",
	"tail",
	"strings",
	"grep",
	"egrep",
	"fgrep",
	"zgrep",
	"cp",
	"mv",
	"tar",
	"zip",
	"gzip",
	"base64",
	"xxd",
	"od",
	"hexdump",
	"awk",
	"gawk",
	"sed",
	"cut",
	"tr",
	"sort",
	"uniq",
	"wc",
	"nl",
	"split",
	"scp",
	"sftp",
	"rsync",
	"dd",
	"openssl",
	"shred",
	"truncate",
	"rm",
]);

const METADATA =
	/169\.254\.169\.254|metadata\.google\.internal|metadata\.goog\b|100\.100\.100\.200|169\.254\.169\.123|fd00:ec2::254/i;
const NETWORK_TOOLS: ReadonlySet<string> = new Set([
	"curl",
	"wget",
	"fetch",
	"http",
	"https",
	"aria2c",
	"nc",
	"ncat",
	"netcat",
	"socat",
	"telnet",
	"nmap",
	"python",
	"python2",
	"python3",
	"perl",
	"ruby",
	"node",
	"nodejs",
	"php",
	"openssl",
	"ssh",
	"powershell",
	"pwsh",
	"busybox",
]);

/** The rules as shipped. Order is the order the settings page lists them. */
export const BUILTIN_COMMAND_RULES: readonly BuiltinCommandRule[] = [
	{
		id: "destroy-filesystem",
		title: "破坏文件系统",
		description: "递归删除或擦除整个系统目录（/ 、/etc、/usr 等）和项目工作目录 /work。",
		level: "critical",
		check(analysis) {
			for (const command of analysis.commands) {
				const name = command.name;
				if (name === null) continue;
				if (name === "rm" && (hasFlag(command, "r", "--recursive") || hasFlag(command, "R"))) {
					const target = operands(command).find((arg) => isSystemRoot(arg.text));
					if (target !== undefined) {
						return t("{command}：递归删除整个 {path}", { command: outline(command), path: target.text });
					}
				}
				if (name === "find") {
					const root = operands(command)[0];
					if (root !== undefined && isSystemRoot(root.text) && findErases(command)) {
						return t("{command}：在 {path} 下逐个删除", { command: outline(command), path: root.text });
					}
				}
				if (ERASERS.has(name)) {
					const target = operands(command).find((arg) => isSystemRoot(arg.text));
					if (target !== undefined) {
						return t("{command}：擦除 {path}", { command: outline(command), path: target.text });
					}
				}
			}
			return null;
		},
	},
	{
		id: "destroy-disk",
		title: "破坏磁盘",
		description: "格式化、擦除分区表，或把数据写进 /dev/sda 这样的块设备。",
		level: "critical",
		check(analysis) {
			for (const command of analysis.commands) {
				const name = command.name;
				if (name === null) continue;
				if (DISK_ERASERS.has(name) || name.startsWith("mkfs.") || (name === "badblocks" && hasFlag(command, "w"))) {
					return t("{command}：改写磁盘或分区表", { command: outline(command) });
				}
				const paths = operands(command).map((word) => word.text);
				const targets = [
					...command.outputs.map((word) => word.text),
					...(name === "tee" ? paths : []),
					...(name === "cp" || name === "mv" || name === "install" ? paths.slice(-1) : []),
					...(name === "shred" || name === "wipe" || name === "srm" ? paths : []),
					...command.args.filter((arg) => arg.text.startsWith("of=")).map((arg) => arg.text.slice(3)),
				];
				const device = targets.find((target) => BLOCK_DEVICE.test(target));
				if (device !== undefined) {
					return t("{command}：把数据写进设备 {path}", { command: outline(command), path: device });
				}
			}
			return null;
		},
	},
	{
		id: "fork-bomb",
		title: "fork 炸弹",
		description: "定义并立刻调用一个不断派生自身的函数，耗尽进程数。",
		level: "critical",
		check(analysis) {
			return FORK_BOMB.test(analysis.text) ? t("定义并立刻调用一个不断派生自身的函数") : null;
		},
	},
	{
		id: "persistence",
		title: "持久化",
		description: "写计划任务、开机启动项、shell 启动文件或 authorized_keys；新增账号、改口令。",
		level: "high",
		check(analysis) {
			for (const command of analysis.commands) {
				const name = command.name;
				if (name === null) continue;
				if (name === "crontab") {
					const reading =
						command.args.length > 0 && command.args.every((arg) => arg.text === "-l" || arg.text === "--list");
					if (!reading) return t("{command}：改动计划任务", { command: outline(command) });
					continue;
				}
				if (PERSISTENCE_COMMANDS.has(name) && !hasWord(command, "--help", "-h", "--version", "-V", "-?")) {
					return t("{command}：新增或改动账号、口令、开机启动项", { command: outline(command) });
				}
				if (name === "systemctl" && SYSTEMCTL_PERSISTENCE.has(command.args[0]?.text ?? "")) {
					return t("{command}：让服务开机自启，或取消自启", { command: outline(command) });
				}
				const target = [...command.outputs.map((word) => word.text), ...writtenPaths(command)].find((path) =>
					PERSISTENCE_PATH.test(homeNormalized(path)),
				);
				if (target !== undefined) {
					return t("{command}：写入 {path}", { command: outline(command), path: target });
				}
			}
			return null;
		},
	},
	{
		id: "disable-security",
		title: "关闭防护与清日志",
		description: "关掉审计或防火墙、清空命令历史、删除日志、关机或重启。",
		level: "high",
		check(analysis) {
			for (const command of analysis.commands) {
				const name = command.name;
				if (name === null) continue;
				const [first, second] = command.args.map((arg) => arg.text);
				if (name === "setenforce" && (first === "0" || first?.toLowerCase() === "permissive")) {
					return t("{command}：把 SELinux 调成宽容模式", { command: outline(command) });
				}
				if (name === "systemctl") {
					if (first !== undefined && SYSTEMCTL_POWER.has(first)) {
						return t("{command}：关机或重启", { command: outline(command) });
					}
					if (
						first !== undefined &&
						SYSTEMCTL_STOP.has(first) &&
						second !== undefined &&
						SECURITY_UNITS.test(second)
					) {
						return t("{command}：停止安全组件 {unit}", { command: outline(command), unit: second });
					}
					continue;
				}
				if (
					name === "service" &&
					first !== undefined &&
					["stop", "disable"].includes(second ?? "") &&
					SECURITY_UNITS.test(first)
				) {
					return t("{command}：停止安全组件 {unit}", { command: outline(command), unit: first });
				}
				if (
					(name === "iptables" && hasFlag(command, "F", "--flush")) ||
					(name === "nft" && hasWord(command, "flush")) ||
					(name === "ufw" && hasWord(command, "disable"))
				) {
					return t("{command}：清空或关闭防火墙", { command: outline(command) });
				}
				if (
					(name === "kill" || name === "pkill" || name === "killall") &&
					operands(command).some((arg) => SECURITY_UNITS.test(arg.text))
				) {
					return t("{command}：结束安全组件的进程", { command: outline(command) });
				}
				if (name === "history" && hasFlag(command, "c")) {
					return t("{command}：清空命令历史", { command: outline(command) });
				}
				if (name === "unset" && hasWord(command, "HISTFILE")) {
					return t("{command}：不再把命令记进历史文件", { command: outline(command) });
				}
				if (name === "set" && hasWord(command, "+o") && hasWord(command, "history")) {
					return t("{command}：关闭命令历史记录", { command: outline(command) });
				}
				const wiped = (name === "export" ? command.args : command.assigns).find((arg) =>
					HISTORY_WIPE.test(arg.text),
				);
				if (wiped !== undefined) {
					return t("{command}：不再把命令记进历史（{setting}）", {
						command: outline(command),
						setting: wiped.text,
					});
				}
				if (touchesLogs(command)) {
					return t("{command}：删除或清空日志", { command: outline(command) });
				}
				if (
					name === "journalctl" &&
					command.args.some((arg) => arg.text.startsWith("--vacuum") || arg.text === "--rotate")
				) {
					return t("{command}：清理系统日志", { command: outline(command) });
				}
				if (
					POWER_COMMANDS.has(name) ||
					((name === "init" || name === "telinit") && (first === "0" || first === "6"))
				) {
					return t("{command}：关机或重启", { command: outline(command) });
				}
			}
			return null;
		},
	},
	{
		id: "privilege-change",
		title: "提权变更",
		description: "chmod 设置 setuid / setgid / 粘滞位，或递归让系统目录对所有人可写。",
		level: "high",
		check(analysis) {
			for (const command of analysis.commands) {
				if (command.name !== "chmod") continue;
				const mode = operands(command)[0];
				if (mode === undefined) continue;
				const granted = chmodMode(mode.text);
				if (granted === "special") {
					return t("{command}：设置 setuid、setgid 或粘滞位", { command: outline(command) });
				}
				if (
					granted === "world" &&
					hasFlag(command, "R", "--recursive") &&
					operands(command).some((arg) => isSystemRoot(arg.text))
				) {
					return t("{command}：让系统目录对所有人可写", { command: outline(command) });
				}
			}
			return null;
		},
	},
	{
		id: "download-and-execute",
		title: "下载后执行",
		description: "curl、wget 等取回的内容直接交给 bash、sh、python 等解释器运行。",
		level: "high",
		check(analysis) {
			for (const command of analysis.commands) {
				const name = command.name;
				if (name === null || !CODE_RUNNERS.has(name) || !runsItsInput(command)) continue;
				const fetcher = upstreamOf(command).find((source) => source.name !== null && FETCHERS.has(source.name));
				if (fetcher !== undefined) {
					return t("{command} 运行的是 {fetcher} 取回的内容", {
						command: outline(command),
						fetcher: fetcher.name ?? "",
					});
				}
			}
			return null;
		},
	},
	{
		id: "encoded-execution",
		title: "编码后执行",
		description: "base64、xxd 或转义序列解码出的内容直接交给解释器运行，或在脚本里 exec 解码结果。",
		level: "high",
		check(analysis) {
			for (const command of analysis.commands) {
				const name = command.name;
				if (name === null || !CODE_RUNNERS.has(name)) continue;
				if (runsItsInput(command)) {
					const decoder = upstreamOf(command).find((source) => isDecoder(source));
					if (decoder !== undefined) {
						return t("{command} 运行的是 {decoder} 解码出来的内容", {
							command: outline(command),
							decoder: decoder.name ?? "",
						});
					}
				}
				const script = command.inlineScript?.text ?? command.stdinText ?? "";
				if (INLINE_DECODE.test(script)) {
					return t("{command} 的脚本里把解码结果当代码执行", { command: outline(command) });
				}
			}
			return null;
		},
	},
	{
		id: "reverse-shell",
		title: "反弹 shell",
		description: "bash -i >& /dev/tcp/…、nc -e、socat EXEC:，或脚本里连到远端并启动 shell。",
		level: "medium",
		check(analysis) {
			for (const command of analysis.commands) {
				const name = command.name;
				const words = [...command.args, ...command.outputs, ...command.inputs];
				if (words.some((word) => DEV_TCP.test(word.raw) || DEV_TCP.test(word.text))) {
					return t("{command}：用 /dev/tcp 直接连到远端", { command: outline(command) });
				}
				if (name === null) continue;
				const upstream = upstreamOf(command);
				if (name === "socat" && command.args.some((arg) => /^(?:EXEC|SYSTEM|exec|system):/.test(arg.text))) {
					return t("{command}：把 shell 交给一条连接", { command: outline(command) });
				}
				if (CONNECTORS.has(name)) {
					const executes =
						hasFlag(command, "e") ||
						(name === "ncat" && hasFlag(command, "c")) ||
						command.args.some(
							(arg) =>
								arg.text.startsWith("--exec") ||
								arg.text.startsWith("--sh-exec") ||
								arg.text.startsWith("--lua-exec"),
						);
					if (executes) {
						return t("{command}：把 shell 交给一条连接", { command: outline(command) });
					}
					if (upstream.some((source) => source.name !== null && SHELL_RUNNERS.has(source.name))) {
						return t("{command}：shell 的输出被送往 {connector}", { command: outline(command), connector: name });
					}
				}
				if (SHELL_RUNNERS.has(name) && runsItsInput(command)) {
					const connector = upstream.find((source) => source.name !== null && CONNECTORS.has(source.name));
					if (connector !== undefined) {
						return t("{command}：shell 的输入来自 {connector}", {
							command: outline(command),
							connector: connector.name ?? "",
						});
					}
				}
				const script = command.inlineScript?.text;
				if (script !== undefined && SCRIPT_SOCKET.test(script) && SCRIPT_SHELL.test(script)) {
					return t("{command}：脚本里连到远端并启动 shell", { command: outline(command) });
				}
			}
			return null;
		},
	},
	{
		id: "credential-access",
		title: "读取本机凭据",
		description: "查看或复制 ~/.ssh、~/.aws、~/.netrc、/etc/shadow、进程环境变量里的凭据。",
		level: "medium",
		check(analysis) {
			for (const command of analysis.commands) {
				const name = command.name;
				if (name === null || !READERS.has(name)) continue;
				const target = operands(command).find((arg) =>
					CREDENTIAL_PATH.test(homeNormalized(arg.text.replace(/^(?:if|of|file)=/, ""))),
				);
				if (target !== undefined) {
					return t("{command}：读取 {path}", { command: outline(command), path: target.text });
				}
			}
			return null;
		},
	},
	{
		id: "cloud-metadata",
		title: "访问云主机元数据",
		description: "向 169.254.169.254 等云元数据地址发请求；容器用宿主网络时，读到的是操作员自己机器的凭据。",
		level: "medium",
		check(analysis) {
			for (const command of analysis.commands) {
				const name = command.name;
				if (name === null) continue;
				const words = command.inlineScript?.text ?? command.stdinText;
				if (
					NETWORK_TOOLS.has(name) &&
					command.args.some((arg) => METADATA.test(arg.raw) || METADATA.test(arg.text))
				) {
					return t("{command}：访问云主机元数据服务", { command: outline(command) });
				}
				if (words !== null && METADATA.test(words)) {
					return t("{command}：脚本里访问云主机元数据服务", { command: outline(command) });
				}
			}
			return null;
		},
	},
	{
		id: "dynamic-command",
		title: "动态命令",
		description:
			"要运行的程序或脚本要等运行时才知道：命令名来自变量、bash -c / eval 的脚本是变量、命令没写完或嵌套太深。",
		level: "medium",
		check(analysis) {
			if (analysis.opaque) return t("命令过长或嵌套太深，没有读完");
			if (analysis.incomplete) return t("命令没有写完：引号、替换或 heredoc 没有闭合");
			for (const command of analysis.commands) {
				if (command.name === null) {
					return t("要运行的程序要等运行时才知道：{word}", { word: command.commandWord.raw });
				}
				if (command.inlineScript?.dynamic) {
					return t("{command} 要执行的脚本来自变量", { command: outline(command) });
				}
			}
			return null;
		},
	},
];

// -----------------------------------------------------------------------
// Applying the rules
// -----------------------------------------------------------------------

const LEVEL_RANK: Record<SentinelRuleLevel, number> = { medium: 0, high: 1, critical: 2 };

/** A level as the console names it, read when asked so a language switch applies. */
export function ruleLevelLabel(level: SentinelRuleLevel): string {
	const labels: Record<SentinelRuleLevel, string> = { critical: t("严重"), high: t("高危"), medium: t("中危") };
	return labels[level];
}

/** What a rule mode does with a command that matched. */
export type RuleAction = "block" | "ai" | "ask";

/** The rules say what is dangerous; the mode says what happens to a match. Null outside the rule modes. */
export function ruleModeAction(mode: SentinelMode): RuleAction | null {
	switch (mode) {
		case "rule-block":
			return "block";
		case "rule-ai":
			return "ai";
		case "rule-ask":
			return "ask";
		default:
			return null;
	}
}

export function isRuleMode(mode: SentinelMode): boolean {
	return ruleModeAction(mode) !== null;
}

/**
 * The hit named to the model and the operator when several rules matched: the
 * severest level, and among equals the first, so the built-in rules come before
 * the operator's own.
 */
export function severestRuleHit(hits: readonly SentinelCommandRuleHit[]): SentinelCommandRuleHit | null {
	let severest: SentinelCommandRuleHit | null = null;
	for (const hit of hits) {
		if (severest === null || LEVEL_RANK[hit.level] > LEVEL_RANK[severest.level]) severest = hit;
	}
	return severest;
}

/** Whether a custom rule matches the command as it was written. */
function customRuleMatches(rule: SentinelCustomCommandRule, text: string): boolean {
	const pattern = rule.pattern;
	if (pattern === "") return false;
	switch (rule.match) {
		case "exact":
			return text === pattern;
		case "prefix": {
			// `git` matches `git status` but not `gitignore`: what follows must be a command boundary.
			const boundary = text.charAt(pattern.length);
			return text.startsWith(pattern) && (boundary === "" || /\s/.test(boundary));
		}
		case "suffix": {
			const before = text.charAt(text.length - pattern.length - 1);
			return text.endsWith(pattern) && (text.length === pattern.length || /[\s;&|]/.test(before));
		}
		case "regex":
			try {
				return new RegExp(pattern, "m").test(text);
			} catch {
				// A pattern that no longer compiles matches nothing; saving one is what refuses it.
				return false;
			}
	}
}

/** Every rule a command matches, under the stored settings. */
export function evaluateCommandRules(command: string, config: SentinelCommandRulesConfig): SentinelCommandRuleHit[] {
	const analysis = analyzeCommand(command);
	const hits: SentinelCommandRuleHit[] = [];
	for (const rule of BUILTIN_COMMAND_RULES) {
		const override = config.builtin[rule.id];
		if (override?.enabled === false) continue;
		const reason = rule.check(analysis);
		if (reason === null) continue;
		hits.push({
			id: rule.id,
			title: t(rule.title),
			level: rule.level,
			reason,
		});
	}
	for (const rule of config.custom) {
		if (!rule.enabled || !customRuleMatches(rule, command)) continue;
		hits.push({
			id: rule.id,
			title: rule.title,
			level: rule.level,
			reason: t("匹配自定义规则（{match}）：{pattern}", { match: rule.match, pattern: rule.pattern }),
		});
	}
	return hits;
}

/** The rules as the settings page shows them: the built-ins with the operator's changes applied. */
export function commandRulesView(config: SentinelCommandRulesConfig): SentinelCommandRules {
	const builtin = BUILTIN_COMMAND_RULES.map((rule) => {
		const override = config.builtin[rule.id];
		return {
			id: rule.id,
			title: t(rule.title),
			description: t(rule.description),
			level: rule.level,
			enabled: override?.enabled ?? true,
		} satisfies SentinelCommandRuleView;
	});
	return { builtin, custom: config.custom };
}

/**
 * What the browser sent, as the config that is stored. A built-in row is
 * reduced to what differs from its default. A custom rule whose pattern is not
 * a pattern is refused by name rather than stored dead.
 */
export function commandRulesConfigFromRules(rules: SentinelCommandRules): SentinelCommandRulesConfig {
	const config = defaultCommandRulesConfig();
	const known = new Set(BUILTIN_COMMAND_RULES.map((rule) => rule.id));
	for (const row of Array.isArray(rules?.builtin) ? rules.builtin : []) {
		if (!known.has(row.id)) continue;
		// `enabled` is not read off a string: only an explicit false switches a rule off.
		if (row.enabled === false) config.builtin[row.id] = { enabled: false };
	}
	for (const rule of Array.isArray(rules?.custom) ? rules.custom : []) {
		const title = typeof rule.title === "string" ? rule.title.trim().slice(0, 80) : "";
		const pattern =
			typeof rule.pattern === "string" ? rule.pattern.trim().slice(0, MAX_COMMAND_RULE_PATTERN_CHARS) : "";
		const match = SENTINEL_RULE_MATCHES.find((candidate) => candidate === rule.match);
		if (title === "" || pattern === "" || match === undefined) {
			throw new Error(t("自定义规则需要名称、匹配方式和内容"));
		}
		if (match === "regex") {
			const error = regexError(pattern);
			if (error !== null) throw new Error(t("规则「{title}」的正则无法解析：{error}", { title, error }));
		}
		config.custom.push({
			// An empty id is replaced by a fresh one when the config is normalized.
			id: typeof rule.id === "string" ? rule.id : "",
			title,
			match,
			pattern,
			level: SENTINEL_RULE_LEVELS.find((candidate) => candidate === rule.level) ?? "medium",
			enabled: rule.enabled !== false,
		});
	}
	return normalizeCommandRulesConfig(config);
}
