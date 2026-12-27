/**
 * The Android Frida tools use the console-wide Frida port for their tunnel,
 * for the frida-server listen address setup starts it with, and for the port
 * injected into builtin scripts.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { DroidDevice } from "../src/droid.ts";
import type { DroidGateway } from "../src/droid-gateway.ts";
import type { DroidToolContext } from "../src/droid-tool.ts";
import { createFridaTools } from "../src/frida-tool.ts";

const { dockerExec } = vi.hoisted(() => ({
	dockerExec: vi.fn(async () => ({
		code: 0,
		stdout: "",
		stdoutBytes: Buffer.alloc(0),
		stderr: "",
	})),
}));
vi.mock("../src/docker.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/docker.ts")>();
	return { ...actual, execInContainer: dockerExec };
});

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	dockerExec.mockClear();
});

function workDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "droid-frida-"));
	dirs.push(dir);
	return dir;
}

function deviceOf(): DroidDevice {
	return {
		id: "dev-1",
		name: "测试机",
		model: "Pixel 7",
		androidVersion: "14",
		sdkInt: 34,
		rooted: true,
		online: true,
		tokenId: "tok-1",
		firstSeen: "2026-10-22T00:00:00.000Z",
		lastSeen: "2026-10-22T00:00:00.000Z",
	};
}

interface Harness {
	ctx: DroidToolContext;
	requests: Array<Record<string, unknown>>;
	tunnels: Array<{ deviceId: string; host: string; port: number }>;
	withPort(port: number): DroidToolContext;
}

function harness(options: { tunnelOk?: boolean } = {}): Harness {
	const requests: Harness["requests"] = [];
	const tunnels: Harness["tunnels"] = [];
	const gateway = {
		onlineDevices: () => [deviceOf()],
		request: async (_deviceId: string, req: Record<string, unknown>) => {
			requests.push(req);
			return { ok: true, code: 0, stdout: "ran" };
		},
		pushFile: async () => ({ ok: true, code: 0, stdout: "written" }),
		openTunnel: async (deviceId: string, host: string, port: number) => {
			tunnels.push({ deviceId, host, port });
			return options.tunnelOk === true
				? { ok: true, port: 41000, tunnelId: "t1" }
				: { ok: false, error: "设备不在线" };
		},
	} as unknown as DroidGateway;
	const dir = workDir();
	const ctx: DroidToolContext = {
		gateway: () => gateway,
		enabled: () => true,
		container: () => "test-container",
		workDir: () => dir,
		guard: async (_name, command) => command,
	};
	return { ctx, requests, tunnels, withPort: (port) => ({ ...ctx, fridaPort: () => port }) };
}

async function run(
	ctx: DroidToolContext,
	name: string,
	params: Record<string, unknown>,
): Promise<{ isError?: boolean; content: Array<{ type: string; text?: string }> }> {
	const tool = createFridaTools(ctx).find((candidate) => candidate.name === name);
	if (!tool) throw new Error(`tool ${name} not registered`);
	return (await tool.execute("call-1", params as never, undefined, undefined, undefined as never)) as {
		isError?: boolean;
		content: Array<{ type: string; text?: string }>;
	};
}

function textOf(result: { content: Array<{ text?: string }> }): string {
	return result.content.map((part) => part.text ?? "").join("\n");
}

// Regression test for #15
test("droid_frida_setup starts frida-server on the configured port and tunnels to it", async () => {
	const dir = workDir();
	writeFileSync(join(dir, "frida-server"), "fake");
	const { ctx, requests, tunnels } = harness();
	const configured: DroidToolContext = { ...ctx, workDir: () => dir, fridaPort: () => 47042 };
	const result = await run(configured, "droid_frida_setup", {});
	expect(result.isError).toBe(true);
	expect(textOf(result)).toContain("隧道建立失败");
	const start = requests.find((req) => String(req.cmd ?? "").includes("nohup"));
	expect(String(start?.cmd)).toContain("-l 127.0.0.1:47042");
	expect(String(start?.cmd)).toContain("grep 47042");
	expect(tunnels).toEqual([{ deviceId: "dev-1", host: "127.0.0.1", port: 47042 }]);
});

test("droid_frida_setup keeps the default 27042 when no port is configured", async () => {
	const dir = workDir();
	writeFileSync(join(dir, "frida-server"), "fake");
	const { ctx, requests, tunnels } = harness();
	const rooted: DroidToolContext = { ...ctx, workDir: () => dir };
	await run(rooted, "droid_frida_setup", {});
	const start = requests.find((req) => String(req.cmd ?? "").includes("nohup"));
	expect(String(start?.cmd)).toContain("-l 127.0.0.1:27042");
	expect(tunnels).toEqual([{ deviceId: "dev-1", host: "127.0.0.1", port: 27042 }]);
});

// Regression test for #15
test("droid_frida_ps, droid_frida and droid_unpack tunnel to the configured port", async () => {
	const { ctx, tunnels } = harness();
	const configured = { ...ctx, fridaPort: () => 47042 };
	await run(configured, "droid_frida_ps", {});
	await run(configured, "droid_frida", { app: "com.example.demo", scripts: ["ssl_pinning_bypass"] });
	await run(configured, "droid_unpack", { app: "com.example.demo" });
	expect(tunnels.map((tunnel) => tunnel.port)).toEqual([47042, 47042, 47042]);
});

// Regression test for #15
test("droid_frida injects the configured port into anti_frida_bypass by default", async () => {
	const { ctx } = harness({ tunnelOk: true });
	const configured = { ...ctx, fridaPort: () => 47042 };
	const result = await run(configured, "droid_frida", {
		app: "com.example.demo",
		scripts: ["anti_frida_bypass"],
	});
	expect(result.isError).toBeFalsy();
	const script = readFileSync(join(ctx.workDir(), "frida", "anti_frida_bypass-0.js"), "utf-8");
	expect(script).toContain('{"port":"47042"}');
	expect(script).toContain("ports.indexOf(port) >= 0");
	expect(dockerExec).toHaveBeenCalled();
});

// Regression test for #15
test("droid_frida still honors an explicit anti_frida_bypass?port= parameter", async () => {
	const { ctx } = harness({ tunnelOk: true });
	const configured = { ...ctx, fridaPort: () => 47042 };
	await run(configured, "droid_frida", {
		app: "com.example.demo",
		scripts: ["anti_frida_bypass?port=48000"],
	});
	const script = readFileSync(join(ctx.workDir(), "frida", "anti_frida_bypass-0.js"), "utf-8");
	expect(script).toContain('{"port":"48000"}');
	expect(script).not.toContain('{"port":"47042"}');
});
