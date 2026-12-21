import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CURRENT_SESSION_VERSION, getSessionDirPath } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	addLibraryEntry,
	FOLLOW_MAIN,
	libraryView,
	readModelLibrary,
	removeLibraryEntry,
	resolveLibraryRole,
	setLibraryRole,
} from "../src/model-library.ts";
import type { SentinelEngine, SentinelSwarmMember } from "../src/protocol.ts";
import { agentEventEvidence, RecordedWorkProcessSources, sessionWorkEvidence } from "../src/work-process-source.ts";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "work-process-sources-"));
});
afterEach(() => rmSync(dir, { force: true, recursive: true }));

function sessionRecord(id: string, message: Record<string, unknown>) {
	return JSON.stringify({ type: "message", id, parentId: null, timestamp: "2026-01-01T00:00:00Z", message });
}

function member(sessionId: string | null): SentinelSwarmMember {
	return {
		id: "member-1",
		engineId: "engine-1",
		role: "executor",
		name: "执行者",
		handle: "executor",
		groupName: null,
		presetId: null,
		presetName: null,
		workspace: null,
		sessionId,
		status: "working",
		stateReason: "working",
		stateDetail: null,
		lastPostSeq: null,
		usage: null,
		vulns: 0,
		createdAt: 1,
		updatedAt: 1,
		removedAt: null,
	};
}

function engine(memberSessionId: string | null): SentinelEngine {
	return {
		id: "engine-1",
		architecture: "swarm",
		kind: "engagement",
		brief: null,
		goal: null,
		projectId: "p1",
		projectName: "项目",
		name: "权限工程",
		status: "running",
		pauseNote: null,
		targets: [{ target: "https://example.test" }],
		doctrines: [],
		presetIds: [],
		presetOptional: true,
		limits: { concurrency: 2, roundLimit: 1, tokenLimit: null, timeLimitMin: null, maxRetries: 1 },
		gateMode: "auto",
		capabilities: { droid: false, ios: false, credentials: false, localBoard: true, hives: false },
		createdAt: 1,
		startedAt: 2,
		endedAt: null,
		schedule: null,
		report: null,
		reportVersions: [],
		objects: [],
		members: memberSessionId ? [member(memberSessionId)] : [],
		assignments: [],
		artifacts: [],
		reviews: [],
		postCount: 0,
		tasks: [],
	};
}

describe("recorded work process sources", () => {
	test("an active empty conversation can enable recording before its first persisted message", async () => {
		const cwd = join(dir, "empty-project");
		mkdirSync(cwd);
		const id = "f004d98f-e3a3-4dd0-8e49-1534be84e980";
		const sources = new RecordedWorkProcessSources({
			agentDir: dir,
			projects: () => [{ id: "p1", name: "项目", cwd }],
			engines: () => [],
			active: () => ({ id, projectId: "p1", running: [] }),
		});
		expect(await sources.list("p1", "session")).toEqual([expect.objectContaining({ id, title: "新对话" })]);
		expect(await sources.load({ projectId: "p1", kind: "session", id })).toMatchObject({
			source: { id, title: "新对话" },
			lanes: [{ ownerId: id, evidence: [] }],
		});
	});

	test("redacts quoted JSON credentials before excerpts, model input, and original-record display", () => {
		const content = sessionRecord("a1", {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "c1",
					name: "request",
					arguments: {
						password: "private-password",
						token: "private-token",
						headers: { Authorization: "Basic private-basic", Cookie: "sid=private-cookie" },
					},
				},
			],
		});
		for (const limit of [6000, 256000]) {
			const entries = sessionWorkEvidence(content, "s1", limit);
			expect(entries).toHaveLength(1);
			for (const secret of ["private-password", "private-token", "private-basic", "private-cookie"])
				expect(entries[0].text).not.toContain(secret);
			expect(entries[0].text).toContain("REDACTED");
		}
	});

	test("uses only visible messages and tool records; redacts secrets and marks truncated output", () => {
		const entries = sessionWorkEvidence(
			[
				"null",
				"broken",
				sessionRecord("u1", { role: "user", content: "确认接口权限" }),
				sessionRecord("a1", {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "private hidden reasoning" },
						{ type: "text", text: "检查鉴权" },
						{
							type: "toolCall",
							id: "c1",
							name: "bash",
							arguments: { command: "curl -H 'Authorization: Bearer abcdefghijklmnop' https://example.test" },
						},
					],
				}),
				sessionRecord("r1", {
					role: "toolResult",
					toolCallId: "c1",
					toolName: "bash",
					isError: true,
					content: [{ type: "text", text: "x".repeat(8000) }],
				}),
			].join("\n"),
			"s1",
		);
		expect(entries.map((entry) => entry.kind)).toEqual(["user", "assistant", "tool_start", "tool_end"]);
		expect(JSON.stringify(entries)).not.toContain("private hidden reasoning");
		expect(JSON.stringify(entries)).not.toContain("abcdefghijklmnop");
		expect(entries[2].text).toContain("REDACTED");
		expect(entries[3]).toMatchObject({ status: "error", truncated: true, entryId: "r1", toolCallId: "c1" });
		expect(entries[3].text).toHaveLength(6000);
	});

	test("keeps running calls separate from results and preserves truncation flags", () => {
		const entries = agentEventEvidence(
			[
				{ seq: 1, kind: "tool_start", at: 1, toolName: "bash", toolCallId: "c1", args: { command: "check" } },
				{ seq: 2, kind: "tool_end", at: 2, toolName: "bash", toolCallId: "c1", output: "partial", truncated: true },
			],
			"subagent:worker",
		);
		expect(entries[0]).toMatchObject({ status: "running", id: "subagent:worker:event:1" });
		expect(entries[1]).toMatchObject({ status: "ok", truncated: true, id: "subagent:worker:event:2" });
	});

	test("reads history without changing source files, enforces project membership and expands original evidence", async () => {
		const cwd = join(dir, "project");
		mkdirSync(cwd);
		const sessionDir = getSessionDirPath(cwd, dir);
		mkdirSync(sessionDir, { recursive: true });
		const id = "f004d98f-e3a3-4dd0-8e49-1534be84e980";
		const path = join(sessionDir, `2026-01-01_${id}.jsonl`);
		const content = [
			JSON.stringify({
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id,
				cwd,
				timestamp: "2026-01-01T00:00:00Z",
			}),
			sessionRecord("u1", { role: "user", content: "权限检查" }),
			sessionRecord("r1", {
				role: "toolResult",
				toolCallId: "c1",
				toolName: "bash",
				content: [{ type: "text", text: "a".repeat(9000) }],
			}),
		].join("\n");
		writeFileSync(path, content);
		const sources = new RecordedWorkProcessSources({
			agentDir: dir,
			projects: () => [
				{ id: "p1", name: "项目", cwd },
				{ id: "p2", name: "其他项目", cwd: join(dir, "other") },
			],
			engines: () => [],
			active: () => ({ id: null, projectId: null, running: [] }),
		});
		const ref = { projectId: "p1", kind: "session" as const, id };
		const listed = await sources.list("p1", "session");
		expect(listed.some((entry) => entry.id === id)).toBe(true);
		expect(listed.every((entry) => entry.kind === "session")).toBe(true);
		const snapshot = await sources.load(ref);
		expect(snapshot.lanes[0].evidence).toHaveLength(2);
		const result = snapshot.lanes[0].evidence[1];
		expect(result.truncated).toBe(true);
		expect(await sources.original(ref, result)).toMatchObject({ text: "a".repeat(9000), truncated: false });
		expect(readFileSync(path, "utf8")).toBe(content);
		await expect(sources.load({ ...ref, projectId: "p2" })).rejects.toThrow("不存在");
		await expect(sources.load({ ...ref, kind: "engine" })).rejects.toThrow("工程模式已改为协作画板");
	});

	test("hides engineering member sessions from conversation links, including the active-session fallback", async () => {
		const cwd = join(dir, "member-project");
		mkdirSync(cwd);
		const sessionDir = getSessionDirPath(cwd, dir);
		mkdirSync(sessionDir, { recursive: true });
		const memberSessionId = "member-session";
		const ordinarySessionId = "ordinary-session";
		for (const id of [memberSessionId, ordinarySessionId]) {
			writeFileSync(
				join(sessionDir, `2026-01-01_${id}.jsonl`),
				[
					JSON.stringify({
						type: "session",
						version: CURRENT_SESSION_VERSION,
						id,
						cwd,
						timestamp: "2026-01-01T00:00:00Z",
					}),
					sessionRecord(`message-${id}`, { role: "user", content: id }),
				].join("\n"),
			);
		}
		const owner = engine(memberSessionId);
		const sources = new RecordedWorkProcessSources({
			agentDir: dir,
			projects: () => [{ id: "p1", name: "项目", cwd }],
			engines: () => [owner],
			active: () => ({ id: memberSessionId, projectId: "p1", running: [] }),
		});

		expect((await sources.list("p1", "session")).map((source) => source.id)).toEqual([ordinarySessionId]);
	});
});

test("work links model follows main by default, supports its own endpoint and prevents deleting a referenced model", () => {
	const main = addLibraryEntry(dir, { name: "主模型", modelId: "main", baseUrl: "http://main.test/v1", apiKey: "" });
	const analysis = addLibraryEntry(dir, {
		name: "分析",
		modelId: "analysis",
		baseUrl: "http://analysis.test/v1",
		apiKey: "",
	});
	expect(readModelLibrary(dir).roles.workprocess).toEqual({ kind: "follow-main" });
	expect(resolveLibraryRole(dir, "workprocess")).toMatchObject({ entryId: main.id, followedMain: true });
	setLibraryRole(dir, "workprocess", analysis.id);
	expect(libraryView(dir).roles.workprocess).toBe(analysis.id);
	expect(libraryView(dir).resolved.workprocess?.modelId).toBe("analysis");
	expect(() => removeLibraryEntry(dir, analysis.id)).toThrow("工作链路模型");
	setLibraryRole(dir, "workprocess", FOLLOW_MAIN);
	expect(() => removeLibraryEntry(dir, analysis.id)).not.toThrow();
});
