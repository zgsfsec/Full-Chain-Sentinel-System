import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import WebSocket from "ws";
import type { SentinelServerMessage } from "../src/protocol.ts";
import { startSentinelServer } from "../src/server.ts";
import { readTrafficConfig } from "../src/traffic-runtime.ts";
import { installFakeDocker } from "./fake-docker.ts";

test("project audit switches broadcast shared settings without starting stopped projects or switching context", async () => {
	const root = mkdtempSync(join(tmpdir(), "sentinel-traffic-project-server-"));
	const workDir = join(root, "projects", "demo");
	mkdirSync(workDir, { recursive: true });
	writeFileSync(
		join(root, "projects.json"),
		JSON.stringify({
			projects: [
				{ id: "audit", name: "audit", workDir, container: "sentinel-audit", gateway: true, manualStop: true },
			],
		}),
	);
	const fake = installFakeDocker(root, workDir);
	const server = await startSentinelServer({
		cwd: root,
		agentDir: root,
		host: "127.0.0.1",
		port: 0,
		auth: false,
		gate: false,
	});
	const ws = new WebSocket(`${server.url.replace("http://", "ws://")}/ws`);
	const messages: SentinelServerMessage[] = [];
	ws.on("message", (data) => messages.push(JSON.parse(String(data)) as SentinelServerMessage));
	try {
		await vi.waitFor(() =>
			expect(
				messages.some((message) => message.type === "projects" && message.projects[0]?.trafficAudit === false),
			).toBe(true),
		);
		for (const enabled of [true, false]) {
			messages.length = 0;
			const response = await fetch(`${server.url}/api/projects/traffic-audit`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ projectId: "audit", enabled }),
			});
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({
				state: enabled ? "stopped" : "disabled",
				config: { enabled, recordOtherProtocols: false },
			});
			await vi.waitFor(() =>
				expect(
					messages.some(
						(message) =>
							message.type === "projects" &&
							message.projects[0]?.trafficAudit === enabled &&
							message.activeProjectId === null,
					),
				).toBe(true),
			);
			expect(readTrafficConfig(root, "audit").enabled).toBe(enabled);
		}
		messages.length = 0;
		ws.send(JSON.stringify({ type: "add_project", name: "local-audit", executorId: "local" }));
		await vi.waitFor(() => expect(messages.some((message) => message.type === "projects")).toBe(true));
		const projects = messages.find((message) => message.type === "projects");
		const local =
			projects?.type === "projects"
				? projects.projects.find((project) => project.name === "local-audit")
				: undefined;
		if (!local) throw new Error("本机项目未创建");
		const refused = await fetch(`${server.url}/api/projects/traffic-audit`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ projectId: local.id, enabled: true }),
		});
		expect(refused.status).toBe(400);
		expect(await refused.json()).toEqual({ error: "本机执行器不支持流量审计。" });
	} finally {
		ws.close();
		server.close();
		fake.restore();
		rmSync(root, { recursive: true, force: true });
	}
});
