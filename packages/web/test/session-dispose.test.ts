/**
 * Ending a console session lets go of what its extensions hold: the stdio MCP
 * server a session started goes with it
 * (https://github.com/zgsfsec/Full-Chain-Sentinel-System/issues/18).
 *
 * `AgentSession.dispose()` on its own does not tell extensions the session is
 * over, and the MCP extension closes its connections only when it is told. A
 * stdio server is a child process that waits for its stdin to close, so a session
 * ended that way leaves the process behind for good.
 *
 * The first two tests end a session through `disposeSession` itself, both ways
 * the console calls it. The other two end one the way the console does for an
 * operator: by changing a setting, and by removing the project.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AgentSession,
	createAgentSession,
	createMcpExtension,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test, vi } from "vitest";
import type { SentinelMcpServerInput } from "../src/protocol.ts";
import { SentinelRuntime, type SentinelRuntimeHooks } from "../src/sentinel-session.ts";
import { disposeSession } from "../src/session-dispose.ts";
import { createConsoleSessionResources } from "../src/session-resources.ts";
import { writeStdioMcpServer } from "./mcp-fixtures.ts";
import { writeTestModel } from "./model-fixtures.ts";

const dirs: string[] = [];
const consoles: SentinelRuntime[] = [];

afterEach(() => {
	for (const runtime of consoles.splice(0)) runtime.dispose();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** What a runtime needs to report; none of it is read here. */
const hooks: SentinelRuntimeHooks = {
	onSessionEvent: () => {},
	onStateChange: () => {},
	onSubagentEvent: () => {},
	onNotifyStatus: () => {},
	onVulnChange: () => {},
	onAssetChange: () => {},
	onSessionRenamed: () => {},
	onVulnSubmitted: () => {},
	onGateDecision: () => {},
	onPocChange: () => {},
	onPocSourceChange: () => {},
	onApiModelChange: () => {},
	onDroidChange: () => {},
	onIosChange: () => {},
	onSupervisorState: () => {},
	onSupervisorEpisode: () => {},
	onSupervisorLog: () => {},
	onSupervisorAdvice: () => {},
};

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "sentinel-session-dispose-"));
	dirs.push(dir);
	return dir;
}

function stdioInput(path: string): SentinelMcpServerInput {
	return {
		name: "local",
		enabled: true,
		transport: "stdio",
		command: process.execPath,
		args: [path],
		env: {},
		cwd: "",
		url: "",
		headers: {},
		description: "",
		exposure: "codemode",
		timeout: null,
		hostExecAcknowledged: true,
	};
}

/** One session with a single stdio MCP server, mounted the way 设置 → MCP mounts one. */
async function openSession(server: ReturnType<typeof writeStdioMcpServer>): Promise<AgentSession> {
	const dir = tempDir();
	const cwd = join(dir, "work");
	mkdirSync(cwd);
	const agentDir = join(dir, "agent");
	const { resourceLoader, settingsManager } = createConsoleSessionResources({
		cwd,
		agentDir,
		extensionFactories: [
			createMcpExtension({
				loadConfig: () => ({
					servers: [
						{
							name: "local",
							config: { command: process.execPath, args: [server.path] },
							source: "test",
							scope: "global",
						},
					],
					errors: [],
				}),
			}),
		],
	});
	await resourceLoader.reload();
	const created = await createAgentSession({
		cwd,
		agentDir,
		sessionManager: SessionManager.create(cwd, join(agentDir, "sessions")),
		resourceLoader,
		settingsManager,
	});
	// Emits session_start, which is when the extension starts the server process.
	await created.session.bindExtensions({});
	// The connection is made after session_start, without holding the session up for it.
	await vi.waitFor(() => expect(server.running()).toHaveLength(1), { timeout: 5000 });
	return created.session;
}

/** A console with the stdio server saved and a conversation that has connected to it. */
async function openConsole(server: ReturnType<typeof writeStdioMcpServer>): Promise<SentinelRuntime> {
	const dir = tempDir();
	const cwd = join(dir, "work");
	mkdirSync(cwd);
	writeTestModel(dir, { baseUrl: "http://127.0.0.1:1/v1", apiKey: "test", modelId: "test" });
	const runtime = new SentinelRuntime({
		cwd,
		agentDir: dir,
		activeProject: { id: "p1", name: "Project", container: "test", cwd },
		hooks,
	});
	consoles.push(runtime);
	await runtime.saveMcpServer(stdioInput(server.path));
	// A conversation connects the saved servers when it opens.
	await runtime.newSession();
	await vi.waitFor(() => expect(server.running()).toHaveLength(1), { timeout: 5000 });
	return runtime;
}

test("the stdio server a session started exits once the session is disposed", async () => {
	const server = writeStdioMcpServer(tempDir(), "probe_tool");
	const session = await openSession(server);
	await disposeSession(session);
	expect(server.running()).toHaveLength(0);
});

test("a caller that cannot wait may let the shutdown run on", async () => {
	const server = writeStdioMcpServer(tempDir(), "probe_tool");
	const session = await openSession(server);
	void disposeSession(session);
	await vi.waitFor(() => expect(server.running()).toHaveLength(0));
});

test("a conversation rebuilt for a settings change lets go of the stdio server it started", async () => {
	const server = writeStdioMcpServer(tempDir(), "probe_tool");
	const runtime = await openConsole(server);
	const before = server.running();
	expect(before).toHaveLength(1);
	// Saving the server again rebuilds the conversation, and its replacement starts a server of its own.
	await runtime.saveMcpServer(stdioInput(server.path));
	// Exactly one is running, and it is not the one the old conversation started.
	await vi.waitFor(
		() => {
			const running = server.running();
			expect(running).toHaveLength(1);
			expect(running).not.toContain(before[0]);
		},
		{ timeout: 5000 },
	);
});

test("removing the project takes the stdio server with it", async () => {
	const server = writeStdioMcpServer(tempDir(), "probe_tool");
	const runtime = await openConsole(server);
	expect(server.running()).toHaveLength(1);
	await runtime.detachProject();
	expect(server.running()).toHaveLength(0);
});
