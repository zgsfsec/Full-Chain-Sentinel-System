/**
 * Switching a project's executor over the console protocol: rebinding it to the
 * executor it already uses is a no-op that keeps the active project attached,
 * and moving it detaches the session while keeping its work directory.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import WebSocket from "ws";
import { writeExecutorRecords } from "../src/executors.ts";
import type { SentinelExecutorInfo, SentinelProjectInfo, SentinelServerMessage } from "../src/protocol.ts";
import { startSentinelServer } from "../src/server.ts";
import { type FakeDocker, installFakeDocker } from "./fake-docker.ts";

let tempRoot = "";
let fake: FakeDocker | undefined;
let closeServer: (() => void) | undefined;
let ws: WebSocket | undefined;
const sharedExecutorId = "shared-exec-1";

const incoming: SentinelServerMessage[] = [];
const waiters: Array<{
	predicate: (message: SentinelServerMessage) => boolean;
	resolve: (message: SentinelServerMessage) => void;
}> = [];

function dispatch(message: SentinelServerMessage): void {
	const index = waiters.findIndex((waiter) => waiter.predicate(message));
	if (index >= 0) {
		const [waiter] = waiters.splice(index, 1);
		waiter.resolve(message);
		return;
	}
	incoming.push(message);
}

function waitFor(
	predicate: (message: SentinelServerMessage) => boolean,
	timeoutMs = 20000,
): Promise<SentinelServerMessage> {
	const buffered = incoming.findIndex(predicate);
	if (buffered >= 0) {
		const [message] = incoming.splice(buffered, 1);
		return Promise.resolve(message);
	}
	return new Promise((resolve, reject) => {
		const waiter = { predicate, resolve: () => {} } as (typeof waiters)[number];
		const timer = setTimeout(() => {
			const position = waiters.indexOf(waiter);
			if (position >= 0) waiters.splice(position, 1);
			reject(new Error(`超时。已收到：${incoming.map((message) => message.type).join(", ")}`));
		}, timeoutMs);
		waiter.resolve = (message) => {
			clearTimeout(timer);
			resolve(message);
		};
		waiters.push(waiter);
	});
}

beforeAll(async () => {
	tempRoot = mkdtempSync(join(tmpdir(), "sentinel-executor-server-"));
	const agentDir = join(tempRoot, "agent");
	mkdirSync(agentDir, { recursive: true });
	fake = installFakeDocker(tempRoot, join(tempRoot, "work"));
	writeExecutorRecords(agentDir, {
		executors: [
			{
				id: sharedExecutorId,
				name: "共享执行器",
				gateway: false,
				createdAt: new Date().toISOString(),
			},
		],
	});
	const started = await startSentinelServer({
		cwd: join(tempRoot, "workspace"),
		agentDir,
		host: "127.0.0.1",
		port: 0,
		auth: false,
	});
	closeServer = started.close;
	ws = new WebSocket(started.url.replace("http://", "ws://").concat("/ws"));
	ws.on("message", (data) => dispatch(JSON.parse(String(data)) as SentinelServerMessage));
	await new Promise<void>((resolve, reject) => {
		ws?.once("open", () => resolve());
		ws?.once("error", (error) => reject(error));
	});
	incoming.length = 0;
}, 40000);

afterAll(() => {
	ws?.close();
	closeServer?.();
	fake?.restore();
	rmSync(tempRoot, { recursive: true, force: true });
});

test("rebinding to the current executor keeps the project active and moving removes the old auto executor", async () => {
	ws?.send(JSON.stringify({ type: "add_project", name: "switch-demo" }));
	const created = (await waitFor(
		(message) => message.type === "projects" && message.projects.some((row) => row.name === "switch-demo"),
	)) as { projects: SentinelProjectInfo[] };
	const project = created.projects.find((row) => row.name === "switch-demo");
	if (!project) throw new Error("项目未创建");
	const projectId = project.id;
	expect(project.executorId).toBe(projectId);

	ws?.send(JSON.stringify({ type: "switch_project", id: projectId }));
	await waitFor((message) => message.type === "projects" && message.activeProjectId === projectId);
	incoming.length = 0;

	ws?.send(JSON.stringify({ type: "set_project_executor", projectId, executorId: projectId }));
	await waitFor((message) => message.type === "projects" && message.projects.some((row) => row.id === projectId));
	incoming.length = 0;
	ws?.send(JSON.stringify({ type: "list_files", path: "." }));
	const stillActive = await waitFor((message) => message.type === "files" || message.type === "error");
	expect(stillActive.type).toBe("files");
	const still = await (async () => {
		incoming.length = 0;
		ws?.send(JSON.stringify({ type: "list_projects" }));
		return (await waitFor((message) => message.type === "projects")) as {
			projects: SentinelProjectInfo[];
			activeProjectId: string | null;
		};
	})();
	expect(still.activeProjectId).toBe(projectId);
	expect(still.projects.find((row) => row.id === projectId)?.executorId).toBe(projectId);

	incoming.length = 0;
	ws?.send(JSON.stringify({ type: "set_project_executor", projectId, executorId: sharedExecutorId }));
	const movedMessage = (await waitFor(
		(message) =>
			message.type === "projects" &&
			message.projects.some((row) => row.id === projectId && row.executorId === sharedExecutorId),
	)) as { projects: SentinelProjectInfo[] };
	const moved = movedMessage.projects.find((row) => row.id === projectId);
	expect(moved?.cwd).toBe(project.cwd);
	// The projects broadcast can happen before the detach completes; wait for the
	// snapshot that proves the active project is gone before using the session.
	await waitFor((message) => message.type === "snapshot" && message.snapshot.project === null, 5000);
	incoming.length = 0;
	ws?.send(JSON.stringify({ type: "list_files", path: "." }));
	const detached = await waitFor((message) => message.type === "files" || message.type === "error");
	expect(detached.type).toBe("error");
	expect(JSON.stringify(detached)).toContain("没有可用的项目容器");

	incoming.length = 0;
	ws?.send(JSON.stringify({ type: "list_executors" }));
	const listed = (await waitFor(
		(message) => message.type === "executors" && message.executors.some((entry) => entry.id === sharedExecutorId),
	)) as { executors: SentinelExecutorInfo[] };
	expect(listed.executors.map((entry) => entry.id)).toEqual(["local", sharedExecutorId]);
	expect(listed.executors[0]).toMatchObject({ kind: "local", container: "", state: "running" });
});

test("a local project lists host files, checks the host environment and refuses container-only actions", async () => {
	incoming.length = 0;
	ws?.send(JSON.stringify({ type: "add_project", name: "local-demo", executorId: "local" }));
	const created = (await waitFor(
		(message) => message.type === "projects" && message.projects.some((row) => row.name === "local-demo"),
	)) as { projects: SentinelProjectInfo[] };
	const project = created.projects.find((row) => row.name === "local-demo");
	if (!project) throw new Error("本机项目未创建");
	expect(project).toMatchObject({ executorId: "local", executorKind: "local", executorName: "本机", container: "" });

	ws?.send(JSON.stringify({ type: "switch_project", id: project.id }));
	await waitFor((message) => message.type === "projects" && message.activeProjectId === project.id);
	const environment = await waitFor(
		(message) => message.type === "environment" && message.report.items.some((item) => item.id === "local-shell"),
	);
	expect(environment.type).toBe("environment");

	ws?.send(JSON.stringify({ type: "list_files", path: "." }));
	const files = (await waitFor((message) => message.type === "files")) as { path: string };
	expect(files.path).toBe(project.cwd);
	ws?.send(JSON.stringify({ type: "write_file", path: "local-note.txt", text: "host file" }));
	const written = (await waitFor((message) => message.type === "file_result")) as {
		ok: boolean;
		path: string;
	};
	expect(written).toMatchObject({ ok: true });
	ws?.send(JSON.stringify({ type: "read_file", path: "local-note.txt" }));
	const preview = await waitFor((message) => message.type === "file_preview");
	expect(preview.type === "file_preview" ? preview.preview.path : "").toBe(join(project.cwd, "local-note.txt"));
	expect(preview.type === "file_preview" ? preview.preview.text : "").toBe("host file");

	for (const message of [
		{ type: "build_image" },
		{ type: "list_pocs" },
		{ type: "list_code_monitors" },
		{ type: "stop_project", id: project.id },
	]) {
		ws?.send(JSON.stringify(message));
		const error = await waitFor((reply) => reply.type === "error");
		expect(error.type === "error" ? error.message : "").toBe("本机执行器不支持此操作");
	}

	incoming.length = 0;
	ws?.send(JSON.stringify({ type: "terminal_open", projectId: project.id, cols: 80, rows: 24 }));
	const opened = await waitFor((message) => message.type === "terminal_state");
	expect(opened.type === "terminal_state" ? opened.outcome : "").toBe("opened");
	ws?.send(JSON.stringify({ type: "terminal_input", projectId: project.id, data: "echo LOCAL_TERM_OK\nexit\n" }));
	let terminalText = "";
	while ((terminalText.match(/LOCAL_TERM_OK/g) ?? []).length < 2) {
		const output = await waitFor((message) => message.type === "terminal_output", 5000);
		if (output.type === "terminal_output") terminalText += output.data;
	}
	expect(terminalText).toContain("LOCAL_TERM_OK");
	ws?.send(JSON.stringify({ type: "terminal_close", projectId: project.id }));
	await waitFor((message) => message.type === "terminal_state" && message.outcome === "closed");
});
