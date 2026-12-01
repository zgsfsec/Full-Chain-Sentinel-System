import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { runDocker } from "../src/docker.ts";
import { MitmCenter } from "../src/mitm.ts";
import { handleMitmApi } from "../src/mitm-api.ts";

let root: string;
const missingDocker: typeof runDocker = async () => ({ code: 1, stdout: "", stderr: "No such object" });
const projects = [
	{ id: "a", name: "A" },
	{ id: "b", name: "B" },
];
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "mitm-downstream-"));
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

test.each([
	["http://proxy.test:8080", "http://proxy.test:8080"],
	["https://proxy.test", "https://proxy.test"],
	["socks5://proxy.test", "socks5://proxy.test:1080"],
	["socks5://[::1]:1081", "socks5://[::1]:1081"],
])("downstream %s persists per project and redacts passwords", async (url, normalized) => {
	const center = new MitmCenter(root, () => projects, missingDocker);
	const downstream = { enabled: true, url, username: "operator", password: "p@ss:word中文" };
	const result = await center.save("a", { downstream });
	expect(result.config.downstream).toEqual({
		enabled: true,
		url: normalized,
		username: "operator",
		hasPassword: true,
	});
	expect(JSON.stringify(result)).not.toContain(downstream.password);
	expect(JSON.stringify(result)).not.toContain('"password"');
	const path = join(root, "mitm", "a", "config.json");
	expect(statSync(path).mode & 0o777).toBe(0o600);
	expect(JSON.parse(readFileSync(path, "utf8")).downstream.password).toBe(downstream.password);
	const restarted = new MitmCenter(root, () => projects, missingDocker);
	expect((await restarted.status("a")).config.downstream).toEqual(result.config.downstream);
	expect((await restarted.status("b")).config.downstream.enabled).toBe(false);
	await restarted.save("a", { downstream: { password: "", enabled: false } });
	expect(JSON.parse(readFileSync(path, "utf8")).downstream.password).toBe(downstream.password);
	await restarted.save("a", { downstream: { enabled: true, password: "replacement" } });
	expect(JSON.parse(readFileSync(path, "utf8")).downstream.password).toBe("replacement");
	await restarted.save("a", { downstream: { username: "" } });
	expect((await restarted.status("a")).config.downstream.hasPassword).toBe(false);
	expect(JSON.parse(readFileSync(path, "utf8")).downstream.password).toBe("");
});

test.each([
	{ url: "" },
	{ url: "ftp://proxy.test" },
	{ url: "http://secret:password@proxy.test" },
	{ url: "http://proxy.test:0" },
	{ url: "http://proxy.test:65536" },
	{ url: "http://proxy.test/path" },
	{ url: "http://proxy.test?token=secret" },
	{ url: "http://proxy.test#fragment" },
	{ enabled: "yes" },
	{ username: "a:b" },
	{ username: "a\nb" },
	{ username: "a".repeat(256) },
	{ username: "user", password: "p\nass" },
	{ username: "user", password: "中".repeat(86) },
	{ password: 123 },
])("invalid downstream config is rejected without replacing saved settings: %j", async (invalid) => {
	const center = new MitmCenter(root, () => projects, missingDocker);
	const saved = await center.save("a", { downstream: { enabled: true, url: "http://proxy.test:8080" } });
	await expect(
		center.save("a", { downstream: { enabled: true, url: "http://proxy.test:8080", ...invalid } }),
	).rejects.toThrow();
	expect((await center.status("a")).config).toEqual(saved.config);
});

test("HTTP configuration and status never return downstream passwords", async () => {
	const center = new MitmCenter(root, () => projects, missingDocker);
	const server = createServer((req, res) => {
		void handleMitmApi(req, res, center, { project: () => projects[0], authorized: () => true });
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No address");
	const origin = `http://127.0.0.1:${address.port}`;
	try {
		const response = await fetch(`${origin}/api/mitm/config`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				projectId: "a",
				downstream: {
					enabled: true,
					url: "https://proxy.test:8443",
					username: "user",
					password: "private-password",
				},
			}),
		});
		expect(response.status).toBe(200);
		expect(await response.text()).not.toContain("private-password");
		const status = await fetch(`${origin}/api/mitm?projectId=a`);
		expect(await status.text()).not.toContain("private-password");
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("a running worker restarts for downstream changes, mounts secrets read-only and rolls back failed startup", async () => {
	const owner = createHash("sha256")
		.update(`${join(root, "mitm")}/a`)
		.digest("hex");
	let running = true;
	let failRun = false;
	const launches: string[][] = [];
	const docker: typeof runDocker = async (args) => {
		if (args[0] === "inspect")
			return {
				code: 0,
				stderr: "",
				stdout: JSON.stringify([
					{
						Config: { Labels: { "sentinel.mitm.owner": owner } },
						State: { Running: running },
						NetworkSettings: { Ports: { "8080/tcp": [{ HostPort: "18080" }] } },
					},
				]),
			};
		if (args[0] === "stop") running = false;
		if (args[0] === "image") return { code: 0, stderr: "", stdout: "arm64" };
		if (args[0] === "run") {
			launches.push(args);
			if (failRun) {
				failRun = false;
				return { code: 1, stdout: "", stderr: "fixture startup failed" };
			}
			running = true;
		}
		return { code: 0, stderr: "", stdout: "" };
	};
	const center = new MitmCenter(root, () => projects, docker);
	const status = center.status.bind(center);
	vi.spyOn(center, "status").mockImplementation(async (id) => ({
		...(await status(id)),
		ca: { fingerprint: "fixture", subject: "fixture", expires: "2099" },
	}));
	const bin = join(root, "bin");
	mkdirSync(bin);
	writeFileSync(join(bin, "replayd_linux_arm64"), "fixture");
	vi.stubEnv("SENTINEL_REPLAYD_DIR", bin);
	await center.save("a", {
		downstream: { enabled: true, url: "http://proxy.test:8080", username: "user", password: "private-password" },
	});
	expect(launches).toHaveLength(1);
	expect(launches[0]).toContain("-proxy-downstream-file");
	expect(launches[0]).toContain(`${join(root, "mitm", "a", "config.json")}:/opt/mitm/proxy-auth.json:ro`);
	expect(launches[0].join(" ")).not.toContain("private-password");
	await center.save("a", { downstream: { enabled: true } });
	expect(launches).toHaveLength(1);
	failRun = true;
	await expect(center.save("a", { downstream: { url: "http://other.test:8888" } })).rejects.toThrow(
		"已恢复原配置和代理",
	);
	expect(running).toBe(true);
	expect(JSON.parse(readFileSync(join(root, "mitm", "a", "config.json"), "utf8")).downstream.url).toBe(
		"http://proxy.test:8080",
	);
});
