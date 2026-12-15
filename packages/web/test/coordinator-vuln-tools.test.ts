/**
 * The coordinator of an engineering run reads the hub through the runtime's own
 * wiring, not the tool factory's: these tests pin that the limit it is given
 * there (its own run's findings) actually reaches the tools it is handed.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { SentinelEngine } from "../src/protocol.ts";
import { SentinelRuntime } from "../src/sentinel-session.ts";
import { VulnerabilityStore, vulnerabilityDbPath } from "../src/vulnerabilities.ts";
import { writeTestModel } from "./model-fixtures.ts";

const noop = () => {};
let root: string;
let runtime: SentinelRuntime;
let hub: VulnerabilityStore;
const project = { id: "a", name: "A", container: "fixture-commander-hub-a", cwd: "" };

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sentinel-commander-hub-"));
	project.cwd = join(root, "a");
	mkdirSync(project.cwd);
	writeFileSync(
		join(root, "projects.json"),
		JSON.stringify({ projects: [{ ...project, workDir: project.cwd, createdAt: "" }] }),
	);
	writeTestModel(root, { baseUrl: "http://127.0.0.1:9/v1", apiKey: "fixture", modelId: "fixture" });
	runtime = new SentinelRuntime({
		cwd: project.cwd,
		agentDir: root,
		activeProject: project,
		hooks: {
			onSessionEvent: noop,
			onStateChange: noop,
			onSubagentEvent: noop,
			onNotifyStatus: noop,
			onVulnChange: noop,
			onAssetChange: noop,
			onSessionRenamed: noop,
			onVulnSubmitted: noop,
			onGateDecision: noop,
			onPocChange: noop,
			onPocSourceChange: noop,
			onApiModelChange: noop,
			onDroidChange: noop,
			onIosChange: noop,
			onSupervisorState: noop,
			onSupervisorEpisode: noop,
			onSupervisorLog: noop,
			onSupervisorAdvice: noop,
		},
	});
	hub = new VulnerabilityStore(vulnerabilityDbPath(root));
});

afterEach(() => {
	hub.close();
	runtime.dispose();
	rmSync(root, { recursive: true, force: true });
});

test("the coordinator's hub tools list and read its own run's findings only, and offer no way to write", async () => {
	const finding = (engineId: string, title: string) =>
		hub.create({
			projectId: "a",
			projectName: "A",
			source: "执行",
			title,
			severity: "high",
			cvss: 8,
			target: "http://example.com",
			description: "d",
			packet: "GET /",
			engineId,
			taskId: `${engineId}-member`,
		});
	const mine = finding("engine-1", "本工程的漏洞");
	const theirs = finding("engine-2", "别的工程的漏洞");
	const engine = { id: "engine-1", projectId: "a", projectName: "A", name: "工程" } as unknown as SentinelEngine;
	const tools = runtime.coordinatorVulnTools(engine);
	expect(tools.map((tool) => tool.name).sort()).toEqual(["vuln_get", "vuln_list"]);
	const call = async (name: string, params: Record<string, unknown>) => {
		const tool = tools.find((item) => item.name === name) as ToolDefinition;
		const result = await tool.execute("call", params as never, undefined, undefined, {} as never);
		return {
			text: result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n"),
			isError: result.isError === true,
		};
	};
	const listed = await call("vuln_list", {});
	expect(listed.text).toContain(mine.title);
	expect(listed.text).not.toContain(theirs.title);
	expect((await call("vuln_get", { id: mine.label })).isError).toBe(false);
	const refused = await call("vuln_get", { id: theirs.label });
	expect(refused.isError).toBe(true);
	expect(refused.text).toContain("本工程没有编号为");
	// A run whose project is gone gives the coordinator nothing to read.
	expect(runtime.coordinatorVulnTools({ ...engine, projectId: "gone" } as SentinelEngine)).toEqual([]);
});
