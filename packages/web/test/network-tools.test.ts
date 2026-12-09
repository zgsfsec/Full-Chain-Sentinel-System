/**
 * 网络工具：输入先被拒绝还是被执行，命令怎么拼，容器没装工具时怎么说。
 */

import { describe, expect, test } from "vitest";
import { isNetworkHost, planNetworkTool, runNetworkTool } from "../src/network-tools.ts";
import type { NetworkToolRunInput } from "../src/network-tools-types.ts";

function input(overrides: Partial<NetworkToolRunInput> = {}): NetworkToolRunInput {
	return { projectId: "project-1", tool: "ping", target: "example.com", ...overrides };
}

/** A container that has every tool and answers with `stdout`. */
function container(stdout: string, code = 0) {
	const calls: { script: string; args: string[] }[] = [];
	const exec = async (_container: string, script: string, args: string[]) => {
		calls.push({ script, args });
		if (script.includes("command -v")) return { code: 0, stdout: "/usr/bin/tool", stderr: "" };
		return { code, stdout, stderr: "" };
	};
	return { calls, exec };
}

describe("what a request is allowed to mean", () => {
	test("a host name or an IP address is a target, nothing else is", () => {
		expect(isNetworkHost("example.com")).toBe(true);
		expect(isNetworkHost("a.b-1.example.com.")).toBe(true);
		expect(isNetworkHost("10.0.0.1")).toBe(true);
		expect(isNetworkHost("::1")).toBe(true);
		expect(isNetworkHost("-c")).toBe(false);
		expect(isNetworkHost("a b")).toBe(false);
		expect(isNetworkHost("example.com; id")).toBe(false);
		expect(isNetworkHost("")).toBe(false);
	});

	test("an unknown tool, an empty target and a target with a space are refused", () => {
		expect(planNetworkTool(input({ tool: "nmap" }))).toEqual({ error: "未知的网络工具：nmap" });
		expect(planNetworkTool(input({ target: "   " }))).toEqual({ error: "目标不能为空" });
		expect(planNetworkTool(input({ target: "example.com; id" }))).toEqual({ error: "目标里不能有空格或控制字符" });
		expect(planNetworkTool(input({ target: "example.com\nid" }))).toEqual({ error: "目标里不能有空格或控制字符" });
	});

	test("each tool refuses what it cannot use", () => {
		expect(planNetworkTool(input({ target: "http://example.com" }))).toEqual({
			error: "ping 的目标必须是主机名或 IP 地址",
		});
		expect(planNetworkTool(input({ tool: "traceroute", target: "-m" }))).toEqual({
			error: "traceroute 的目标必须是主机名或 IP 地址",
		});
		expect(planNetworkTool(input({ tool: "curl", target: "example.com" }))).toEqual({
			error: "curl 的目标必须是 http:// 或 https:// 开头的地址",
		});
		expect(planNetworkTool(input({ tool: "curl", target: "file:///etc/passwd" }))).toEqual({
			error: "curl 的目标必须是 http:// 或 https:// 开头的地址",
		});
		expect(planNetworkTool(input({ tool: "dig", recordType: "HACK" }))).toEqual({
			error: "不支持的记录类型：HACK",
		});
		expect(planNetworkTool(input({ tool: "dig", server: "not a server" }))).toEqual({
			error: "DNS 服务器必须是主机名或 IP 地址",
		});
	});

	test("the target is always an argument, never part of the script", () => {
		const plans = [
			planNetworkTool(input({ target: "example.com" })),
			planNetworkTool(input({ tool: "traceroute", target: "example.com" })),
			planNetworkTool(input({ tool: "curl", target: "https://example.com/a?b=c" })),
			planNetworkTool(input({ tool: "dig", target: "example.com", server: "8.8.8.8" })),
		];
		for (const plan of plans) {
			expect("error" in plan).toBe(false);
			if ("error" in plan) continue;
			expect(plan.script).not.toContain("example.com");
			expect(plan.script).not.toContain("8.8.8.8");
			expect(plan.args.some((arg) => arg.includes("example.com"))).toBe(true);
		}
	});

	test("ping count is a whole number between 1 and 10", () => {
		const of = (count: unknown) => {
			const plan = planNetworkTool(input({ count: count as number }));
			return "error" in plan ? plan.error : plan.args[0];
		};
		expect(of(undefined)).toBe("4");
		expect(of(1)).toBe("1");
		expect(of(99)).toBe("10");
		expect(of(0)).toBe("1");
		expect(of(2.5)).toBe("4");
	});

	test("curl takes GET or HEAD, and dig takes an optional server", () => {
		const head = planNetworkTool(input({ tool: "curl", target: "https://example.com", method: "head" }));
		expect("error" in head).toBe(false);
		if (!("error" in head)) {
			expect(head.args[1]).toBe("HEAD");
			expect(head.display).toContain("-X HEAD");
		}
		const plain = planNetworkTool(input({ tool: "curl", target: "https://example.com", method: "DELETE" }));
		expect("error" in plain).toBe(false);
		if (!("error" in plain)) expect(plain.args[1]).toBe("GET");

		const without = planNetworkTool(input({ tool: "dig", target: "example.com", recordType: "mx" }));
		expect("error" in without).toBe(false);
		if (!("error" in without)) {
			expect(without.args).toEqual(["example.com", "MX", ""]);
			expect(without.display).toBe("dig +time=3 +tries=1 example.com MX");
		}
		const withServer = planNetworkTool(input({ tool: "dig", target: "example.com", server: "8.8.8.8" }));
		if (!("error" in withServer)) expect(withServer.display).toBe("dig +time=3 +tries=1 @8.8.8.8 example.com A");
	});
});

describe("running a tool in the container", () => {
	test("a missing tool is named, instead of looking like a broken network", async () => {
		const exec = async () => ({ code: 1, stdout: "", stderr: "" });
		const result = await runNetworkTool("sentinel-1", input(), { exec });
		expect(result.ok).toBe(false);
		expect(result.error).toBe("容器里没有安装 ping");
		expect(result.command).toBe("ping -n -c 4 -W 2 example.com");
	});

	test("what the container printed comes back with the command and the exit code", async () => {
		const { calls, exec } = container("64 bytes from 93.184.216.34\n");
		const result = await runNetworkTool("sentinel-1", input(), { exec });
		expect(result.ok).toBe(true);
		expect(result.exitCode).toBe(0);
		expect(result.error).toBeNull();
		expect(result.output).toContain("64 bytes from");
		expect(result.command).toBe("ping -n -c 4 -W 2 example.com");
		// The tool is looked up first, then run once.
		expect(calls).toHaveLength(2);
		expect(calls[0].script).toContain("command -v");
		expect(calls[1].args).toEqual(["4", "2", "example.com"]);
	});

	test("stderr is kept next to stdout, and a failed command is not ok", async () => {
		const exec = async (_c: string, script: string) =>
			script.includes("command -v")
				? { code: 0, stdout: "/usr/bin/curl", stderr: "" }
				: { code: 6, stdout: "", stderr: "curl: (6) Could not resolve host" };
		const result = await runNetworkTool("sentinel-1", input({ tool: "curl", target: "https://nope.invalid" }), {
			exec,
		});
		expect(result.ok).toBe(false);
		expect(result.exitCode).toBe(6);
		expect(result.output).toContain("Could not resolve host");
	});

	test("an output too long for a browser is cut and says so", async () => {
		const { exec } = container("x".repeat(70 * 1024));
		const result = await runNetworkTool("sentinel-1", input(), { exec });
		expect(result.truncated).toBe(true);
		expect(result.output.length).toBeLessThan(70 * 1024);
		expect(result.output).toContain("已截断");
	});

	test("a refused input never reaches the container", async () => {
		const { calls, exec } = container("");
		const result = await runNetworkTool("sentinel-1", input({ target: "example.com; id" }), { exec });
		expect(result.ok).toBe(false);
		expect(result.error).toBe("目标里不能有空格或控制字符");
		expect(result.output).toBe("");
		expect(calls).toHaveLength(0);
	});

	test("an unknown tool throws rather than answering with a made-up one", async () => {
		const { exec } = container("");
		await expect(runNetworkTool("sentinel-1", input({ tool: "nmap" }), { exec })).rejects.toThrow("未知的网络工具");
	});
});
