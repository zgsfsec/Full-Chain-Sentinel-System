/**
 * 网络工具：在项目的工作容器里跑 ping、curl、traceroute 和 dig。
 *
 * 每个命令都以 `docker exec … sh -c <脚本> zg <参数…>` 的形式执行，参数只落在
 * $1、$2、$3 上，从不拼进脚本，所以操作员填的目标不可能变成另一条命令。目标本身
 * 还会先过一遍白名单：只能是主机名、IP 地址或 http(s) 地址，不含空格和控制字符，
 * 也不以 `-` 开头（否则会被命令当成自己的选项）。
 *
 * 容器里没装的工具要直说「没装」，而不是把 shell 的 127 当成网络不通。
 */

import { isIP } from "node:net";
import { execInContainer } from "./docker.ts";
import { t } from "./i18n.ts";
import {
	NETWORK_TOOLS,
	type NetworkTool,
	type NetworkToolRunInput,
	type NetworkToolRunResult,
} from "./network-tools-types.ts";

/** How a container command is run, so tests can answer without Docker. */
export type ContainerExec = (
	container: string,
	script: string,
	args: string[],
	options: { timeoutMs?: number },
) => Promise<{ code: number; stdout: string; stderr: string }>;

const defaultExec: ContainerExec = (container, script, args, options) =>
	execInContainer(container, script, args, options);

/** Enough for a traceroute or a curl body; past this a browser only gets slower. */
const MAX_OUTPUT = 64 * 1024;

/** One label of a host name, and a whole name with its labels. */
const HOSTNAME = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.?$/;

const DIG_RECORD_TYPES = ["A", "AAAA", "MX", "TXT", "NS", "CNAME", "SOA", "PTR", "SRV", "CAA", "ANY"] as const;

/** A name a network tool may be pointed at: an IP address or a host name. */
export function isNetworkHost(value: string): boolean {
	return value.length <= 253 && (isIP(value) !== 0 || HOSTNAME.test(value));
}

/** What one run will do, decided before anything is executed. */
export interface NetworkToolPlan {
	tool: NetworkTool;
	/** The shell script handed to `sh -c`; every operator value arrives as `$1`, `$2`, … */
	script: string;
	args: string[];
	/** The same command as a person would type it, shown on the page. */
	display: string;
	timeoutMs: number;
}

function clampCount(value: unknown, fallback: number): number {
	if (typeof value !== "number" || !Number.isInteger(value)) return fallback;
	return Math.min(10, Math.max(1, value));
}

/**
 * Decide what a request means: which command, which arguments, how long it may run.
 *
 * Everything that can be refused is refused here, so a refused request never reaches
 * the container at all.
 */
export function planNetworkTool(input: NetworkToolRunInput): NetworkToolPlan | { error: string } {
	const tool = NETWORK_TOOLS.find((name) => name === input.tool);
	if (!tool) return { error: t("未知的网络工具：{tool}", { tool: input.tool }) };
	const target = input.target.trim();
	if (!target) return { error: t("目标不能为空") };
	// Whitespace and control characters never belong in a target; rejecting them here
	// also keeps a newline out of the output and out of anything that reads it later.
	if (/[\s\u0000-\u001f\u007f]/.test(target)) return { error: t("目标里不能有空格或控制字符") };

	if (tool === "ping") {
		if (!isNetworkHost(target)) return { error: t("ping 的目标必须是主机名或 IP 地址") };
		const count = clampCount(input.count, 4);
		return {
			tool,
			script: 'exec ping -n -c "$1" -W "$2" "$3"',
			args: [String(count), "2", target],
			display: `ping -n -c ${count} -W 2 ${target}`,
			timeoutMs: 30_000,
		};
	}

	if (tool === "traceroute") {
		if (!isNetworkHost(target)) return { error: t("traceroute 的目标必须是主机名或 IP 地址") };
		return {
			tool,
			script: 'exec traceroute -n -m "$1" -w "$2" "$3"',
			args: ["20", "2", target],
			display: `traceroute -n -m 20 -w 2 ${target}`,
			timeoutMs: 90_000,
		};
	}

	if (tool === "dig") {
		if (!isNetworkHost(target)) return { error: t("dig 的查询名必须是域名或 IP 地址") };
		const recordType = (input.recordType?.trim() || "A").toUpperCase();
		if (!DIG_RECORD_TYPES.includes(recordType as (typeof DIG_RECORD_TYPES)[number])) {
			return { error: t("不支持的记录类型：{type}", { type: recordType }) };
		}
		const server = input.server?.trim() ?? "";
		if (server && !isNetworkHost(server)) return { error: t("DNS 服务器必须是主机名或 IP 地址") };
		return {
			tool,
			// The server is optional, and `@` has to be attached to it, so the script
			// picks the form instead of the caller passing an empty `@`.
			script:
				'if [ -n "$3" ]; then exec dig +time=3 +tries=1 "@$3" "$1" "$2"; else exec dig +time=3 +tries=1 "$1" "$2"; fi',
			args: [target, recordType, server],
			display: `dig +time=3 +tries=1 ${server ? `@${server} ` : ""}${target} ${recordType}`,
			timeoutMs: 20_000,
		};
	}

	// curl. The URL is handed over with `--url` so a value that starts with `-`
	// can never become an option, and only http(s) is allowed: every other scheme
	// would let the operator read a local file or a container-internal socket.
	let url: URL;
	try {
		url = new URL(target);
	} catch {
		return { error: t("curl 的目标必须是 http:// 或 https:// 开头的地址") };
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		return { error: t("curl 的目标必须是 http:// 或 https:// 开头的地址") };
	}
	const method = input.method?.trim().toUpperCase() === "HEAD" ? "HEAD" : "GET";
	return {
		tool,
		script: 'exec curl -sS -i --max-time "$1" -X "$2" --url "$3"',
		args: ["30", method, target],
		display: `curl -sS -i --max-time 30 -X ${method} --url ${target}`,
		timeoutMs: 40_000,
	};
}

/**
 * Run one tool in `container` and report what happened.
 *
 * An unknown tool throws: the route refuses it before this is called, and a
 * caller that skips that check gets a loud failure rather than a fake result.
 */
export async function runNetworkTool(
	container: string,
	input: NetworkToolRunInput,
	options: { exec?: ContainerExec } = {},
): Promise<NetworkToolRunResult> {
	const exec = options.exec ?? defaultExec;
	const plan = planNetworkTool(input);
	if ("error" in plan) {
		const tool = NETWORK_TOOLS.find((name) => name === input.tool);
		if (!tool) throw new Error(plan.error);
		return {
			tool,
			command: "",
			ok: false,
			exitCode: -1,
			durationMs: 0,
			output: "",
			truncated: false,
			error: plan.error,
		};
	}
	const started = Date.now();
	// A shell reports a missing command as 127, which would read as "the network is
	// broken". Ask first, so a missing tool is named as what it is.
	const present = await exec(container, 'command -v "$1" >/dev/null 2>&1', [plan.tool], { timeoutMs: 10_000 });
	if (present.code !== 0) {
		return {
			tool: plan.tool,
			command: plan.display,
			ok: false,
			exitCode: -1,
			durationMs: Date.now() - started,
			output: "",
			truncated: false,
			error: t("容器里没有安装 {tool}", { tool: plan.tool }),
		};
	}
	const result = await exec(container, plan.script, plan.args, { timeoutMs: plan.timeoutMs });
	const durationMs = Date.now() - started;
	const combined = [result.stdout, result.stderr].filter((part) => part.length > 0).join("\n");
	const truncated = combined.length > MAX_OUTPUT;
	const output = truncated ? `${combined.slice(0, MAX_OUTPUT)}\n${t("（输出过长，已截断）")}` : combined;
	// A command killed by the timeout exits non-zero after the whole budget, which
	// otherwise looks like the target answered with an error.
	const timedOut = result.code !== 0 && durationMs >= plan.timeoutMs;
	return {
		tool: plan.tool,
		command: plan.display,
		ok: result.code === 0,
		exitCode: result.code,
		durationMs,
		output,
		truncated,
		error: timedOut ? t("命令超过 {seconds} 秒被中止", { seconds: Math.round(plan.timeoutMs / 1000) }) : null,
	};
}
