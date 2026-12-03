import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import * as docker from "../src/docker.ts";
import { readNetworkSecurity, writeNetworkSecurity } from "../src/network-security.ts";
import { handleNetworkSecurityApi } from "../src/network-security-api.ts";
import { requestNetworkRule } from "../src/network-security-tool.ts";

const directories: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
	for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setup() {
	const dir = mkdtempSync(join(tmpdir(), "sentinel-security-api-"));
	directories.push(dir);
	writeFileSync(
		join(dir, "projects.json"),
		JSON.stringify({ projects: [{ id: "p1", container: "work-p1", gateway: true }] }),
	);
	const context = { id: "p1", authorized: true, changed: vi.fn<() => Promise<void>>().mockResolvedValue() };
	const server = createServer(
		(request, response) =>
			void handleNetworkSecurityApi(request, response, dir, {
				project: () => ({ id: context.id }),
				authorized: () => context.authorized,
				changed: context.changed,
			}),
	);
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing test address");
	return { dir, context, url: `http://127.0.0.1:${address.port}/api/projects/network-security` };
}

test("HTTP configuration defaults off and rejects stale projects and expired authorization", async () => {
	const { url, context } = await setup();
	const response = await fetch(`${url}?projectId=p1`);
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(await response.json()).toMatchObject({
		projectId: "p1",
		state: "disabled",
		config: { enabled: false, allow: [] },
	});
	expect((await fetch(`${url}?projectId=other`)).status).toBe(409);
	context.authorized = false;
	expect((await fetch(`${url}?projectId=p1`)).status).toBe(401);
});

test("invalid HTTP writes never modify policy", async () => {
	const { dir, url } = await setup();
	expect((await fetch(url, { method: "DELETE" })).status).toBe(405);
	expect((await fetch(url, { method: "POST", body: "{}" })).status).toBe(415);
	for (const body of [
		"{",
		"null",
		JSON.stringify({
			projectId: "p1",
			enabled: true,
			allow: [{ cidr: "example.com", protocol: "tcp", ports: "443" }],
		}),
	]) {
		expect((await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body })).status).toBe(
			400,
		);
	}
	expect(
		(
			await fetch(url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ padding: "a".repeat(17000) }),
			})
		).status,
	).toBe(413);
	expect(readNetworkSecurity(dir, "p1").enabled).toBe(false);
});

test("HTTP save persists stopped-project intent and rejects authorization lost during inspection", async () => {
	const { dir, url, context } = await setup();
	const run = vi.spyOn(docker, "runDocker").mockResolvedValue({ code: 1, stdout: "", stderr: "No such container" });
	const post = (enabled: boolean) =>
		fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ projectId: "p1", enabled, allow: [] }),
		});
	expect(await (await post(true)).json()).toMatchObject({ state: "stopped", config: { enabled: true } });
	expect(context.changed).toHaveBeenCalledTimes(1);
	run.mockImplementation(async () => {
		context.authorized = false;
		return { code: 1, stdout: "", stderr: "No such container" };
	});
	expect((await post(false)).status).toBe(401);
	expect(readNetworkSecurity(dir, "p1").enabled).toBe(true);
	expect(context.changed).toHaveBeenCalledTimes(1);
});

test("changes polling avoids Docker and approval grants only the selected project's pending rule", async () => {
	const { dir, url } = await setup();
	writeNetworkSecurity(dir, "p1", { enabled: true, mode: "allowlist", agentAdditions: "approval", allow: [] });
	const run = vi.spyOn(docker, "runDocker").mockResolvedValue({ code: 1, stdout: "", stderr: "No such container" });
	const pending = await requestNetworkRule(
		dir,
		"p1",
		{ cidr: "*.baidu.com", protocol: "any", ports: "" },
		"当前目标",
		"s1",
	);
	const response = await fetch(`${url}?projectId=p1&changesOnly=1`);
	expect(await response.json()).toMatchObject({ projectId: "p1", requests: [{ id: pending.id, state: "pending" }] });
	expect(run).not.toHaveBeenCalled();
	const post = (projectId: string, action: string, requestId: string) =>
		fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ projectId, action, requestId }),
		});
	expect((await post("other", "approve", pending.id)).status).toBe(409);
	expect((await post("p1", "unknown", pending.id)).status).toBe(400);
	expect((await post("p1", "approve", "missing")).status).toBe(400);
	const approved = await post("p1", "approve", pending.id);
	expect(approved.status).toBe(200);
	expect(await approved.json()).toMatchObject({
		state: "stopped",
		requests: [{ state: "approved" }],
		config: { allow: [{ cidr: "*.baidu.com" }] },
	});
	expect((await post("p1", "approve", pending.id)).status).toBe(400);
});

test("a stale settings form cannot overwrite an Agent addition", async () => {
	const { dir, url } = await setup();
	const previous = { enabled: true, mode: "allowlist" as const, allow: [] };
	writeNetworkSecurity(dir, "p1", { ...previous, allow: [{ cidr: "example.com", protocol: "tcp", ports: "443" }] });
	const run = vi.spyOn(docker, "runDocker");
	const response = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ projectId: "p1", ...previous, expectedConfig: previous }),
	});
	expect(response.status).toBe(409);
	expect(await response.json()).toEqual({ error: "白名单已变更，请刷新后重试" });
	expect(readNetworkSecurity(dir, "p1").allow).toHaveLength(1);
	expect(run).not.toHaveBeenCalled();
});
