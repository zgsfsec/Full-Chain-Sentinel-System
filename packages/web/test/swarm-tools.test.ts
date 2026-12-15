/**
 * The Swarm tool wrappers: thin, but the boundaries they draw are the whole point
 * of the role split.
 *
 * Pinned here:
 * - a coordinator can build the team, assign, steer, pause, and finish, but gets no
 *   tool that touches the target, a file, or an artifact, and none that changes a
 *   member's model: that is chosen when the member is added;
 * - an executor can submit artifacts and hold locks but cannot add or remove members;
 * - a verifier can submit reviews and nothing else;
 * - a port error reaches the model as a failed tool result, never as a thrown error;
 * - reading the board returns the one assignment or artifact asked for, with its reviews.
 */

import { describe, expect, test } from "vitest";
import type {
	SentinelSwarmArtifact,
	SentinelSwarmAssignment,
	SentinelSwarmEvidenceRef,
	SentinelSwarmMember,
	SentinelSwarmPost,
	SentinelSwarmReview,
} from "../src/protocol.ts";
import {
	createSwarmCoordinatorTools,
	createSwarmExecutorTools,
	createSwarmVerifierTools,
	type SwarmBoardReadResult,
	type SwarmCommonPort,
	type SwarmCoordinatorPort,
	type SwarmExecutorPort,
	type SwarmVerifierPort,
} from "../src/swarm-tools.ts";

type Tool = (typeof coordinatorTools)[number];
type CallResult = Awaited<ReturnType<Tool["execute"]>>;

function textOf(result: CallResult["content"]): string {
	return result.map((item) => (item.type === "text" ? item.text : "")).join("");
}

async function call(tool: Tool, params: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
	const result = await tool.execute("call-1", params, undefined, undefined, {} as never);
	return { text: textOf(result.content), isError: result.isError === true };
}

function byName(tools: Tool[], name: string): Tool {
	const tool = tools.find((item) => item.name === name);
	if (!tool) throw new Error(`tool ${name} is not defined`);
	return tool;
}

/** What the tool under test asked its port for, in order. */
type PortCalls = { calls: Array<{ name: string; input: unknown }> };

function trackingPort<T extends SwarmCommonPort>(
	board: SwarmBoardReadResult,
	result: { error?: string } = {},
): T & PortCalls {
	const calls: Array<{ name: string; input: unknown }> = [];
	const port = {
		calls,
		async post(input: unknown) {
			calls.push({ name: "post", input });
			return result.error ? { error: result.error } : { post: { ...board.posts[0], mentions: [], seq: 9 } };
		},
		readBoard() {
			calls.push({ name: "readBoard", input: null });
			return board;
		},
	} as unknown as T & PortCalls;
	return port;
}

const evidence: SentinelSwarmEvidenceRef = { kind: "file", ref: "/work/evidence/login.txt", label: "请求样本" };

function artifact(id: string, version: number, status: SentinelSwarmArtifact["status"]): SentinelSwarmArtifact {
	return {
		id,
		engineId: "e1",
		assignmentId: "a1",
		version,
		authorMemberId: "m2",
		authorName: "Recon",
		summary: `summary v${version}`,
		conclusion: `conclusion v${version}`,
		evidenceRefs: [evidence],
		status,
		createdAt: version,
	};
}

function review(
	id: string,
	artifactId: string,
	version: number,
	verdict: SentinelSwarmReview["verdict"],
): SentinelSwarmReview {
	return {
		id,
		engineId: "e1",
		assignmentId: "a1",
		artifactId,
		artifactVersion: version,
		verifierMemberId: "m3",
		verifierName: "auditor",
		verdict,
		summary: "independently replayed",
		issues: verdict === "rework_required" ? ["missing the fixed-side comparison"] : [],
		checkedEvidence: [evidence],
		createdAt: 3,
	};
}

const assignment: SentinelSwarmAssignment = {
	id: "a1",
	engineId: "e1",
	seq: 1,
	title: "登录面排查",
	objective: "验证认证边界",
	target: "https://example.com",
	ownerMemberId: "m2",
	ownerName: "Recon",
	verifierMemberId: "m3",
	verifierName: "auditor",
	scopeRules: "只测目标域名",
	criteria: ["提供复现请求与响应"],
	requiresReview: true,
	status: "rework_required",
	latestArtifactId: "art2",
	latestReviewId: "rev2",
	createdAt: 1,
	updatedAt: 2,
};

function board(): SwarmBoardReadResult {
	return {
		members: [
			{
				id: "m1",
				engineId: "e1",
				role: "coordinator",
				name: "coordinator",
				handle: "coordinator",
				groupName: null,
				presetId: null,
				presetName: null,
				modelEntryId: null,
				modelLabel: null,
				workspace: null,
				sessionId: null,
				status: "waiting",
				stateReason: "idle",
				stateDetail: null,
				lastPostSeq: null,
				usage: null,
				vulns: 0,
				createdAt: 1,
				updatedAt: 1,
				removedAt: null,
			},
		],
		assignments: [assignment],
		artifacts: [artifact("art1", 1, "superseded"), artifact("art2", 2, "rework_required")],
		reviews: [review("rev1", "art1", 1, "rework_required"), review("rev2", "art2", 2, "rework_required")],
		locks: [
			{
				engineId: "e1",
				resourceKey: "account:admin",
				ownerMemberId: "m2",
				ownerName: "Recon",
				assignmentId: "a1",
				acquiredAt: 1,
			},
		],
		posts: [
			{
				id: "p1",
				engineId: "e1",
				seq: 1,
				authorMemberId: "m1",
				authorName: "coordinator",
				authorRole: "coordinator",
				kind: "assignment",
				mentions: [],
				body: "first",
				evidenceRefs: [],
				assignmentId: "a1",
				artifactId: null,
				reviewId: null,
				createdAt: 1,
			},
			{
				id: "p2",
				engineId: "e1",
				seq: 2,
				authorMemberId: "m2",
				authorName: "Recon",
				authorRole: "executor",
				kind: "artifact",
				mentions: [],
				body: "second",
				evidenceRefs: [],
				assignmentId: "a1",
				artifactId: "art2",
				reviewId: null,
				createdAt: 2,
			},
			{
				id: "p3",
				engineId: "e1",
				seq: 3,
				authorMemberId: "m3",
				authorName: "auditor",
				authorRole: "verifier",
				kind: "review",
				mentions: [],
				body: "third",
				evidenceRefs: [evidence],
				assignmentId: "a1",
				artifactId: "art2",
				reviewId: "rev2",
				createdAt: 3,
			},
		],
	};
}

function postResult(): SentinelSwarmPost {
	return board().posts[0] as SentinelSwarmPost;
}

function member(): SentinelSwarmMember {
	return board().members[0] as SentinelSwarmMember;
}

const emptyBoard: SwarmBoardReadResult = {
	members: [],
	assignments: [],
	artifacts: [],
	reviews: [],
	locks: [],
	posts: [],
};

function coordinatorPort(): SwarmCoordinatorPort {
	return {
		presetOptional: true,
		post: async () => ({}),
		readBoard: () => emptyBoard,
		addMember: async () => ({}),
		removeMember: () => ({ ok: true }),
		assign: async () => ({}),
		updateAssignment: async () => ({}),
		readSubmissionInput: () => "",
		pause: () => ({ ok: true }),
		finish: async () => ({ ok: true }),
	};
}

const coordinatorTools = createSwarmCoordinatorTools(coordinatorPort());

const executorTools = createSwarmExecutorTools({
	post: async () => ({}),
	readBoard: () => emptyBoard,
	submitArtifact: async () => ({}),
	acquireLock: () => ({ ok: true }),
	releaseLock: () => ({ ok: true }),
});

const verifierTools = createSwarmVerifierTools({
	post: async () => ({}),
	readBoard: () => emptyBoard,
	submitReview: async () => ({}),
});

const names = (tools: Tool[]) => tools.map((tool) => tool.name).sort();

describe("role separation", () => {
	test("the coordinator builds and steers the team and never gets a tool that acts on the target", () => {
		expect(names(coordinatorTools)).toEqual([
			"swarm_add_member",
			"swarm_assign",
			"swarm_finish",
			"swarm_pause",
			"swarm_post",
			"swarm_read_board",
			"swarm_read_input",
			"swarm_remove_member",
			"swarm_update_assignment",
		]);
		for (const forbidden of [
			"bash",
			"read",
			"write",
			"edit",
			"codemode",
			"spawn_agent",
			"swarm_submit_artifact",
			"swarm_submit_review",
			"swarm_acquire_lock",
		]) {
			expect(coordinatorTools.some((tool) => tool.name === forbidden)).toBe(false);
		}
	});

	test("the executor submits artifacts and holds locks, but cannot manage the team or review", () => {
		expect(names(executorTools)).toEqual([
			"swarm_acquire_lock",
			"swarm_post",
			"swarm_read_board",
			"swarm_release_lock",
			"swarm_submit_artifact",
		]);
	});

	test("the verifier submits reviews and nothing else", () => {
		expect(names(verifierTools)).toEqual(["swarm_post", "swarm_read_board", "swarm_submit_review"]);
	});

	test("every tool a member needs to talk is shared by all three roles", () => {
		const shared = ["swarm_post", "swarm_read_board"];
		for (const tool of shared) {
			expect(coordinatorTools.some((item) => item.name === tool)).toBe(true);
			expect(executorTools.some((item) => item.name === tool)).toBe(true);
			expect(verifierTools.some((item) => item.name === tool)).toBe(true);
		}
	});

	test("adding a member tells a coordinator whether the preset is required", () => {
		const strict = createSwarmCoordinatorTools({ ...coordinatorPort(), presetOptional: false });
		const strictGuidelines = byName(strict, "swarm_add_member").promptGuidelines?.join("\n") ?? "";
		const looseGuidelines = byName(coordinatorTools, "swarm_add_member").promptGuidelines?.join("\n") ?? "";
		expect(strictGuidelines).toContain("must specify a `preset`");
		expect(strictGuidelines).not.toContain("or omit it");
		expect(looseGuidelines).toContain("or omit it to use the default agent");
	});
});

describe("coordinator tools", () => {
	test("swarm_add_member trims the optional fields and reports the new member and its public brief", async () => {
		const port = trackingPort<SwarmCoordinatorPort>(emptyBoard);
		port.addMember = async (input) => {
			port.calls.push({ name: "addMember", input });
			return { member: member(), post: { ...postResult(), seq: 4 } };
		};
		const { text, isError } = await call(byName(createSwarmCoordinatorTools(port), "swarm_add_member"), {
			name: " recon ",
			role: "executor",
			group: " web ",
			preset: "  ",
			model_entry_id: " entry-1 ",
			workspace: " recon ",
			brief: "  own the login surface  ",
		});
		expect(isError).toBe(false);
		// The name and group go to the port as typed: it validates the name and derives both handles.
		expect(port.calls).toEqual([
			{
				name: "addMember",
				input: {
					name: " recon ",
					role: "executor",
					groupName: " web ",
					presetId: null,
					modelEntryId: "entry-1",
					workspace: "recon",
					brief: "own the login surface",
				},
			},
		]);
		expect(text).toContain("@coordinator");
		expect(text).toContain("黑板 #4");
	});

	test("a verifier is announced as a verifier", async () => {
		const tools = createSwarmCoordinatorTools({
			...coordinatorPort(),
			addMember: async () => ({ member: { ...member(), role: "verifier" }, post: { ...postResult(), seq: 2 } }),
		});
		expect(
			(await call(byName(tools, "swarm_add_member"), { name: "auditor", role: "verifier", brief: "b" })).text,
		).toContain("已添加验证者");
	});

	test("a failed add comes back as a failed tool result naming the port's reason", async () => {
		const tools = createSwarmCoordinatorTools({
			...coordinatorPort(),
			addMember: async () => ({ error: "成员名称「recon」已被使用" }),
		});
		const { text, isError } = await call(byName(tools, "swarm_add_member"), {
			name: "recon",
			role: "executor",
			brief: "b",
		});
		expect(isError).toBe(true);
		expect(text).toBe("添加成员失败：成员名称「recon」已被使用");
	});

	test("swarm_remove_member passes the trimmed reason and reports failure", async () => {
		const seen: unknown[] = [];
		let ok = true;
		const tools = createSwarmCoordinatorTools({
			...coordinatorPort(),
			removeMember: (name, reason) => {
				seen.push([name, reason]);
				return ok ? { ok: true } : { ok: false, error: "工程已结束" };
			},
		});
		const tool = byName(tools, "swarm_remove_member");
		expect((await call(tool, { member: "recon", reason: "  off scope  " })).text).toBe("成员 recon 已永久移除。");
		ok = false;
		const failed = await call(tool, { member: "recon", reason: "off scope" });
		expect(seen).toEqual([
			["recon", "off scope"],
			["recon", "off scope"],
		]);
		expect(failed).toEqual({ text: "移除成员失败：工程已结束", isError: true });
	});

	test("a member's model is chosen when it is added, and no tool changes it afterwards", () => {
		expect(names(coordinatorTools).filter((name) => /model/.test(name))).toEqual([]);
		const parameter = (
			byName(coordinatorTools, "swarm_add_member").parameters as {
				properties?: Record<string, { description?: string }>;
			}
		).properties?.model_entry_id;
		expect(parameter?.description).toContain("cannot be changed after it is added");
	});

	test("swarm_assign defaults to requiring review and drops empty criteria", async () => {
		const port = trackingPort<SwarmCoordinatorPort>(emptyBoard);
		port.assign = async (input) => {
			port.calls.push({ name: "assign", input });
			return { assignment, post: { ...postResult(), seq: 5 } };
		};
		const { text } = await call(byName(createSwarmCoordinatorTools(port), "swarm_assign"), {
			title: " 登录面排查 ",
			objective: " 验证认证边界 ",
			owner: "recon",
			verifier: " auditor ",
			criteria: [" 提供复现请求与响应 ", "   "],
			exclusive_resources: ["account:admin"],
		});
		expect(port.calls).toEqual([
			{
				name: "assign",
				input: {
					title: "登录面排查",
					objective: "验证认证边界",
					target: null,
					owner: "recon",
					verifier: "auditor",
					scopeRules: "",
					criteria: ["提供复现请求与响应"],
					requiresReview: true,
					exclusiveResources: ["account:admin"],
				},
			},
		]);
		expect(text).toContain("已发布分工 a1「登录面排查」给 @Recon（黑板 #5）");
	});

	test("swarm_assign can waive review and report a global target", async () => {
		const seen: unknown[] = [];
		const tools = createSwarmCoordinatorTools({
			...coordinatorPort(),
			assign: async (input) => {
				seen.push(input);
				return { assignment: { ...assignment, target: null, requiresReview: false } };
			},
		});
		await call(byName(tools, "swarm_assign"), {
			title: "t",
			objective: "o",
			owner: "recon",
			requires_review: false,
			target: "  ",
		});
		expect(seen[0]).toMatchObject({ requiresReview: false, target: null });
	});

	test("swarm_update_assignment distinguishes an omitted verifier from a cleared one", async () => {
		const seen: unknown[] = [];
		const tools = createSwarmCoordinatorTools({
			...coordinatorPort(),
			updateAssignment: async (input) => {
				seen.push(input);
				return { assignment: { ...assignment, status: "cancelled" } };
			},
		});
		const tool = byName(tools, "swarm_update_assignment");
		await call(tool, { assignment_id: " a1 " });
		await call(tool, { assignment_id: "a1", verifier: "auditor" });
		await call(tool, { assignment_id: "a1", verifier: "  " });
		const last = await call(tool, { assignment_id: "a1", cancel_reason: " 目标已下线 " });
		expect(seen.map((item) => (item as { verifier?: string | null }).verifier)).toEqual([
			undefined,
			"auditor",
			null,
			undefined,
		]);
		expect(last.text).toBe("已更新分工 a1（状态：cancelled）。");
	});

	test("swarm_read_input passes its paging straight to the port", async () => {
		const seen: unknown[] = [];
		const tools = createSwarmCoordinatorTools({
			...coordinatorPort(),
			readSubmissionInput: (input) => {
				seen.push(input);
				return "rule R-1";
			},
		});
		const { text, isError } = await call(byName(tools, "swarm_read_input"), {
			section: "rules",
			offset: 40,
			limit: 20,
			rule_id: "R-1",
		});
		expect(seen).toEqual([{ section: "rules", offset: 40, limit: 20, ruleId: "R-1" }]);
		expect(text).toBe("rule R-1");
		expect(isError).toBe(false);
	});

	test("swarm_pause and swarm_finish report the port's refusal as a failed result", async () => {
		const tools = createSwarmCoordinatorTools({
			...coordinatorPort(),
			pause: () => ({ ok: false, error: "工程未在运行" }),
			finish: async () => ({ ok: false, error: "分工 a1 尚未结案" }),
		});
		expect(await call(byName(tools, "swarm_pause"), { reason: "  等待操作员授权  " })).toEqual({
			text: "暂停失败：工程未在运行",
			isError: true,
		});
		expect(await call(byName(tools, "swarm_finish"), { report: " # 报告 " })).toEqual({
			text: "不能结束工程：分工 a1 尚未结案",
			isError: true,
		});
	});

	test("swarm_finish forwards the reproduction and template fields", async () => {
		const seen: unknown[] = [];
		const tools = createSwarmCoordinatorTools({
			...coordinatorPort(),
			finish: async (...args) => {
				seen.push(args);
				return { ok: true };
			},
		});
		const reproduction = { outcome: "confirmed" as const, summary: "crash reproduced", pocPath: "/work/poc.c" };
		const { text } = await call(byName(tools, "swarm_finish"), {
			report: "  report  ",
			reproduction,
			fields: { cve: "CVE-1" },
		});
		expect(seen).toEqual([["report", reproduction, { cve: "CVE-1" }]]);
		expect(text).toBe("工程已结束，总报告已归档。");
	});
});

describe("executor and verifier tools", () => {
	test("swarm_submit_artifact trims its fields and keeps the evidence refs as given", async () => {
		const seen: unknown[] = [];
		const tools = createSwarmExecutorTools({
			post: async () => ({}),
			readBoard: () => emptyBoard,
			submitArtifact: async (input) => {
				seen.push(input);
				return { artifact: artifact("art1", 1, "submitted"), post: { ...postResult(), seq: 6 } };
			},
			acquireLock: () => ({ ok: true }),
			releaseLock: () => ({ ok: true }),
		});
		const { text, isError } = await call(byName(tools, "swarm_submit_artifact"), {
			assignment_id: " a1 ",
			summary: " v1 ",
			conclusion: "  conclusion  ",
			evidence_refs: [{ kind: "file", ref: "/work/evidence/login.txt", label: "请求样本" }],
		});
		expect(seen).toEqual([
			{
				assignmentId: "a1",
				summary: "v1",
				conclusion: "conclusion",
				evidenceRefs: [{ kind: "file", ref: "/work/evidence/login.txt", label: "请求样本" }],
			},
		]);
		expect(text).toBe("已提交候选成果 art1（v1），并发布到黑板 #6。请结束本轮等待复核反馈或新通知。");
		expect(isError).toBe(false);
	});

	test("a rejected artifact is a failed result, not a thrown error", async () => {
		const tools = createSwarmExecutorTools({
			post: async () => ({}),
			readBoard: () => emptyBoard,
			submitArtifact: async () => ({ error: "分工 a1 不属于你" }),
			acquireLock: () => ({ ok: true }),
			releaseLock: () => ({ ok: true }),
		});
		expect(
			await call(byName(tools, "swarm_submit_artifact"), {
				assignment_id: "a1",
				summary: "s",
				conclusion: "c",
				evidence_refs: [],
			}),
		).toEqual({
			text: "提交成果失败：分工 a1 不属于你",
			isError: true,
		});
	});

	test("swarm_acquire_lock passes an optional assignment and names a held lock", async () => {
		const seen: unknown[] = [];
		let free = true;
		const tools = createSwarmExecutorTools({
			post: async () => ({}),
			readBoard: () => emptyBoard,
			submitArtifact: async () => ({}),
			acquireLock: (key, assignmentId) => {
				seen.push([key, assignmentId]);
				return free ? { ok: true } : { ok: false, error: "锁被 @web-1 持有" };
			},
			releaseLock: () => ({ ok: true }),
		});
		const tool = byName(tools, "swarm_acquire_lock");
		expect((await call(tool, { resource_key: "account:admin" })).text).toBe("已独占资源锁：account:admin");
		await call(tool, { resource_key: "account:admin", assignment_id: "a1" });
		free = false;
		expect(await call(tool, { resource_key: "account:admin" })).toEqual({
			text: "获取资源锁失败：锁被 @web-1 持有",
			isError: true,
		});
		expect(seen).toEqual([
			["account:admin", null],
			["account:admin", "a1"],
			["account:admin", null],
		]);
	});

	test("swarm_release_lock reports a lock that is not held", async () => {
		const tools = createSwarmExecutorTools({
			post: async () => ({}),
			readBoard: () => emptyBoard,
			submitArtifact: async () => ({}),
			acquireLock: () => ({ ok: true }),
			releaseLock: () => ({ ok: false }),
		});
		expect(await call(byName(tools, "swarm_release_lock"), { resource_key: "device:pixel" })).toEqual({
			text: "释放资源锁失败：未持有该锁",
			isError: true,
		});
	});

	test("swarm_submit_review trims the verdict text and drops empty issues", async () => {
		const seen: unknown[] = [];
		const tools = createSwarmVerifierTools({
			post: async () => ({}),
			readBoard: () => emptyBoard,
			submitReview: async (input) => {
				seen.push(input);
				return { review: review("rev3", "art2", 2, "rework_required"), post: { ...postResult(), seq: 7 } };
			},
		});
		const { text } = await call(byName(tools, "swarm_submit_review"), {
			artifact_id: " art2 ",
			verdict: "rework_required",
			summary: "  fixed side not compared  ",
			issues: [" 补充修复版本输出 ", "  "],
			checked_evidence: [evidence],
		});
		expect(seen).toEqual([
			{
				artifactId: "art2",
				verdict: "rework_required",
				summary: "fixed side not compared",
				issues: ["补充修复版本输出"],
				checkedEvidence: [evidence],
			},
		]);
		expect(text).toBe("已提交独立复核 rev3（结论：rework_required，版本：v2），并发布到黑板 #7。");
	});

	test("a rejected review is a failed result", async () => {
		const tools = createSwarmVerifierTools({
			post: async () => ({}),
			readBoard: () => emptyBoard,
			submitReview: async () => ({ error: "不能复核自己提交的成果" }),
		});
		expect(
			await call(byName(tools, "swarm_submit_review"), {
				artifact_id: "art1",
				verdict: "approved",
				summary: "s",
				checked_evidence: [],
			}),
		).toEqual({
			text: "提交复核失败：不能复核自己提交的成果",
			isError: true,
		});
	});
});

describe("blackboard tools", () => {
	test("swarm_post trims the body, merges explicit mentions, and always posts as a plain message", async () => {
		const port = trackingPort<SwarmExecutorPort>(emptyBoard);
		const tools = createSwarmExecutorTools({
			...port,
			submitArtifact: async () => ({}),
			acquireLock: () => ({ ok: true }),
			releaseLock: () => ({ ok: true }),
		});
		const result = await call(byName(tools, "swarm_post"), {
			body: "  found a bypass  ",
			mentions: ["auditor"],
			evidence_refs: [evidence],
		});
		expect(port.calls).toEqual([
			{
				name: "post",
				input: { body: "found a bypass", mentions: ["auditor"], evidenceRefs: [evidence], kind: "message" },
			},
		]);
		expect(result.isError).toBe(false);
	});

	test("a failed post is a failed result", async () => {
		const port = trackingPort<SwarmVerifierPort>(emptyBoard, { error: "工程已结束" });
		const tools = createSwarmVerifierTools({ ...port, submitReview: async () => ({}) });
		expect(await call(byName(tools, "swarm_post"), { body: "x" })).toEqual({
			text: "黑板发帖失败：工程已结束",
			isError: true,
		});
	});

	test("reading the whole board returns the roster, assignments, locks, and posts", async () => {
		const port = trackingPort<SwarmCoordinatorPort>(board());
		const { text, isError } = await call(byName(createSwarmCoordinatorTools(port), "swarm_read_board"), { limit: 5 });
		expect(port.calls).toEqual([{ name: "readBoard", input: null }]);
		expect(isError).toBe(false);
		expect(text).toContain("【团队成员】\n- @coordinator [协调者] 等待，漏洞：0");
		expect(text).toContain("- [需返工] a1「登录面排查」负责人：@Recon，验证者：@auditor");
		expect(text).toContain("【独占资源锁】\n- account:admin：@Recon（a1）");
		expect(text).toContain("【黑板消息（3 条）】");
		expect(text).toContain(
			"#3 [验证者 @auditor] (review)\nthird\n  证据引用：[file] 请求样本: /work/evidence/login.txt",
		);
	});

	test("reading one assignment shows its versions and reviews in place of the feed", async () => {
		const port = trackingPort<SwarmExecutorPort>(board());
		const tools = createSwarmExecutorTools({
			...port,
			submitArtifact: async () => ({}),
			acquireLock: () => ({ ok: true }),
			releaseLock: () => ({ ok: true }),
		});
		const { text } = await call(byName(tools, "swarm_read_board"), { assignment_id: "a1" });
		expect(text).toContain("【分工 a1】「登录面排查」状态：rework_required");
		expect(text).toContain("负责人：@Recon，验证者：@auditor，目标：https://example.com，需独立复核：是");
		expect(text).toContain("范围与约束：\n只测目标域名");
		expect(text).toContain("验收标准：\n- 提供复现请求与响应");
		expect(text).toContain("- art1 v1 (superseded, @Recon)：summary v1");
		expect(text).toContain("- art2 v2 (rework_required, @Recon)：summary v2");
		expect(text).toContain("- rev1 v1 (rework_required, @auditor)：independently replayed");
		expect(text).not.toContain("【团队成员】");
	});

	test("reading one artifact shows its conclusion, evidence, and every review of that version", async () => {
		const port = trackingPort<SwarmVerifierPort>(board());
		const tools = createSwarmVerifierTools({ ...port, submitReview: async () => ({}) });
		const { text } = await call(byName(tools, "swarm_read_board"), { artifact_id: "art2" });
		expect(text).toContain("【成果 art2】分工：a1，版本：v2，作者：@Recon，状态：rework_required");
		expect(text).toContain("候选结论：\nconclusion v2");
		expect(text).toContain("证据引用：\n- [file] 请求样本: /work/evidence/login.txt");
		expect(text).toContain(
			"- rev2 (@auditor, v2)：rework_required — independently replayed\n  问题：missing the fixed-side comparison",
		);
		expect(text).not.toContain("rev1");
	});

	test("an approved artifact with no issues lists no issue line, and an unreviewed one says so", async () => {
		const approved: SwarmBoardReadResult = {
			...emptyBoard,
			artifacts: [artifact("art9", 3, "approved")],
			reviews: [review("rev9", "art9", 3, "approved")],
		};
		const tools = createSwarmVerifierTools({
			...trackingPort<SwarmVerifierPort>(approved),
			submitReview: async () => ({}),
		});
		const text = (await call(byName(tools, "swarm_read_board"), { artifact_id: "art9" })).text;
		expect(text).toContain("复核记录：\n- rev9 (@auditor, v3)：approved — independently replayed");
		expect(text).not.toContain("问题：");

		const bareArtifact = createSwarmVerifierTools({
			...trackingPort<SwarmVerifierPort>({
				...emptyBoard,
				artifacts: [{ ...artifact("art8", 1, "submitted"), evidenceRefs: [] }],
			}),
			submitReview: async () => ({}),
		});
		const bareText = (await call(byName(bareArtifact, "swarm_read_board"), { artifact_id: "art8" })).text;
		expect(bareText).toContain("证据引用：无");
		expect(bareText).toContain("复核记录：尚无");
	});

	test("an unknown assignment or artifact id is answered instead of throwing", async () => {
		const port = trackingPort<SwarmCoordinatorPort>(board());
		const tool = byName(createSwarmCoordinatorTools(port), "swarm_read_board");
		expect((await call(tool, { assignment_id: "nope" })).text).toBe("分工 nope 不存在。");
		expect((await call(tool, { artifact_id: "nope" })).text).toBe("成果 nope 不存在。");
	});

	test("author and kind filters narrow the feed to matching posts", async () => {
		const port = trackingPort<SwarmCoordinatorPort>(board());
		const tool = byName(createSwarmCoordinatorTools(port), "swarm_read_board");
		const byAuthor = (await call(tool, { author: " @auditor " })).text;
		expect(byAuthor).toContain("【黑板消息（1 条）】");
		expect(byAuthor).toContain("third");
		expect(byAuthor).not.toContain("first");
		const byKind = (await call(tool, { kind: "artifact" })).text;
		expect(byKind).toContain("【黑板消息（1 条）】");
		expect(byKind).toContain("second");
		const none = (await call(tool, { kind: "steering" })).text;
		expect(none).toContain("【黑板消息】暂无匹配记录。");
	});

	test("a board with no locks or posts omits the lock section", async () => {
		const tools = createSwarmCoordinatorTools(
			trackingPort<SwarmCoordinatorPort>({ ...emptyBoard, members: [member()] }),
		);
		const { text } = await call(byName(tools, "swarm_read_board"), {});
		expect(text).toBe(
			[
				"【团队成员】\n- @coordinator [协调者] 等待，漏洞：0",
				"【分工看板】\n（尚无分工）",
				"【黑板消息】暂无匹配记录。",
			].join("\n\n"),
		);
	});
});
