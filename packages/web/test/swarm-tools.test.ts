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
	SentinelSwarmHive,
	SentinelSwarmMember,
	SentinelSwarmObject,
	SentinelSwarmPost,
	SentinelSwarmReview,
	SentinelTeamGoal,
} from "../src/protocol.ts";
import { buildSwarmHiveSummaries } from "../src/swarm-board.ts";
import { createTeamGoal } from "../src/swarm-goal.ts";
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
		kind: "general",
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
	objectId: null,
	kind: "general",
	sourceArtifactId: null,
	sourceReviewId: null,
	ownerMemberId: "m2",
	ownerName: "Recon",
	verifierMemberId: "m3",
	verifierName: "auditor",
	scopeRules: "只测目标域名",
	criteria: ["提供复现请求与响应"],
	requiresReview: true,
	parallelIntents: false,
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
		objects: [],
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
	objects: [],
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
		spawnGroup: async () => ({}),
		removeMember: () => ({ ok: true }),
		createHive: async () => ({}),
		closeHive: async () => ({}),
		assign: async () => ({}),
		createObject: async () => ({}),
		updateObject: async () => ({}),
		updateAssignment: async () => ({}),
		readSubmissionInput: () => "",
		pause: () => ({ ok: true }),
		finish: async () => ({ ok: true }),
		toolCalled: () => {},
		currentGoal: () => undefined,
		setGoal: async () => ({}),
		goalProgress: async () => ({}),
		completeGoal: async () => ({}),
		blockGoal: async () => ({}),
	};
}

const coordinatorTools = createSwarmCoordinatorTools(coordinatorPort());

const executorTools = createSwarmExecutorTools({
	post: async () => ({}),
	readBoard: () => emptyBoard,
	deriveAssignment: async () => ({}),
	submitArtifact: async () => ({}),
	acquireLock: () => ({ ok: true }),
	releaseLock: () => ({ ok: true }),
});

const verifierTools = createSwarmVerifierTools({
	post: async () => ({}),
	readBoard: () => emptyBoard,
	deriveAssignment: async () => ({}),
	submitReview: async () => ({}),
});

const names = (tools: Tool[]) => tools.map((tool) => tool.name).sort();

describe("role separation", () => {
	test("the coordinator builds and steers the team and never gets a tool that acts on the target", () => {
		expect(names(coordinatorTools)).toEqual([
			"swarm_add_member",
			"swarm_assign",
			"swarm_finish",
			"swarm_goal_blocked",
			"swarm_goal_complete",
			"swarm_goal_progress",
			"swarm_goal_set",
			"swarm_object",
			"swarm_pause",
			"swarm_post",
			"swarm_read_board",
			"swarm_read_input",
			"swarm_remove_member",
			"swarm_spawn_group",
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
			"swarm_derive_assignment",
			"swarm_post",
			"swarm_read_board",
			"swarm_release_lock",
			"swarm_submit_artifact",
		]);
	});

	test("the verifier submits reviews and nothing else", () => {
		expect(names(verifierTools)).toEqual([
			"swarm_derive_assignment",
			"swarm_post",
			"swarm_read_board",
			"swarm_submit_review",
		]);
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

	test("swarm_spawn_group resolves defaults, shards ownerless tasks round-robin, and reports the batch", async () => {
		let received: unknown;
		const tools = createSwarmCoordinatorTools({
			...coordinatorPort(),
			spawnGroup: async (input) => {
				received = input;
				return {
					members: [
						{
							...member(),
							id: "m-a",
							name: "a",
							handle: "a",
							role: "executor",
							groupName: "solvers",
							workspace: "a",
						},
						{
							...member(),
							id: "m-b",
							name: "b",
							handle: "b",
							role: "executor",
							groupName: "solvers",
							workspace: "b",
						},
						{
							...member(),
							id: "m-v",
							name: "v",
							handle: "v",
							role: "verifier",
							groupName: "solvers",
							workspace: null,
						},
					],
					assignments: [
						{ ...assignment, id: "asg-1", title: "第1批", ownerMemberId: "m-a", ownerName: "a" },
						{ ...assignment, id: "asg-2", title: "第2批", ownerMemberId: "m-b", ownerName: "b" },
					],
					briefPost: { ...postResult(), seq: 9 },
					workspacePaths: { "m-a": "/work/members/a", "m-b": "/work/members/b" },
				};
			},
		});
		const { text, isError } = await call(byName(tools, "swarm_spawn_group"), {
			group: " solvers ",
			preset: " solver ",
			verifier: " v ",
			workspace: true,
			brief: " 同一批任务，逐题提交。 ",
			scope_rules: " 只测目标 ",
			criteria: [" 默认验收 "],
			members: [{ name: "a" }, { name: "b", role: "executor" }, { name: "v", role: "verifier", preset: " audit " }],
			tasks: [
				{ title: " 第1批 ", objective: " 做 1-2 题 ", criteria: [" 单独验收 ", ""], requires_review: false },
				{ title: "第2批", objective: "做 3-4 题", parallel_intents: true },
				{ title: "第3批", objective: "做 5-6 题", owner: "b" },
			],
		});
		expect(isError).toBe(false);
		expect(received).toEqual({
			members: [
				{ name: "a", role: "executor", groupName: "solvers", presetId: "solver", workspace: "a" },
				{ name: "b", role: "executor", groupName: "solvers", presetId: "solver", workspace: "b" },
				{ name: "v", role: "verifier", groupName: "solvers", presetId: "audit", workspace: null },
			],
			brief: "同一批任务，逐题提交。",
			tasks: [
				{
					title: "第1批",
					objective: "做 1-2 题",
					owner: "a",
					target: null,
					objectId: null,
					kind: undefined,
					verifier: "v",
					scopeRules: "只测目标",
					criteria: ["单独验收"],
					requiresReview: false,
					parallelIntents: false,
					exclusiveResources: undefined,
				},
				{
					title: "第2批",
					objective: "做 3-4 题",
					owner: "b",
					target: null,
					objectId: null,
					kind: undefined,
					verifier: "v",
					scopeRules: "只测目标",
					criteria: ["默认验收"],
					requiresReview: true,
					parallelIntents: true,
					exclusiveResources: undefined,
				},
				{
					title: "第3批",
					objective: "做 5-6 题",
					owner: "b",
					target: null,
					objectId: null,
					kind: undefined,
					verifier: "v",
					scopeRules: "只测目标",
					criteria: ["默认验收"],
					requiresReview: true,
					parallelIntents: false,
					exclusiveResources: undefined,
				},
			],
		});
		expect(text).toContain("已创建 3 名成员并发布 2 项分工（公开说明黑板 #9）：");
		expect(text).toContain("- 执行者 @a（分组 @solvers；隔离目录 /work/members/a） → 分工 asg-1「第1批」");
		expect(text).toContain("- 执行者 @b（分组 @solvers；隔离目录 /work/members/b） → 分工 asg-2「第2批」");
		expect(text).toContain("- 验证者 @v（分组 @solvers）");
		expect(text).toContain("公开说明已发送给全体新成员");
	});

	test("swarm_spawn_group refuses an empty batch, a task with no owner to shard to, and a port error", async () => {
		const tools = createSwarmCoordinatorTools({
			...coordinatorPort(),
			spawnGroup: async () => ({ error: "成员名「a」已存在" }),
		});
		const spawn = byName(tools, "swarm_spawn_group");
		expect(await call(spawn, { members: [{ name: "a" }] })).toEqual({
			text: "成组建队失败：至少需要提供 brief 或 tasks 之一，否则新成员没有任何唤醒内容。",
			isError: true,
		});
		expect(
			await call(spawn, {
				members: [{ name: "auditor", role: "verifier" }],
				tasks: [{ title: "t", objective: "o" }],
			}),
		).toEqual({
			text: "成组建队失败：第 1 项任务没有 owner，且 members 中没有新建执行者可供自动分片：请指定 owner，或在 members 中加入执行者。",
			isError: true,
		});
		expect(await call(spawn, { brief: "b", members: [{ name: "a" }] })).toEqual({
			text: "成组建队失败：成员名「a」已存在",
			isError: true,
		});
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

	test("the coordinator cannot pick or change a member's model", () => {
		expect(names(coordinatorTools).filter((name) => /model/.test(name))).toEqual([]);
		const properties = (
			byName(coordinatorTools, "swarm_add_member").parameters as {
				properties?: Record<string, unknown>;
			}
		).properties;
		expect(properties?.model_entry_id).toBeUndefined();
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
					objectId: null,
					kind: undefined,
					owner: "recon",
					verifier: "auditor",
					scopeRules: "",
					criteria: ["提供复现请求与响应"],
					requiresReview: true,
					parallelIntents: false,
					exclusiveResources: ["account:admin"],
					sourceArtifactId: null,
					sourceReviewId: null,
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
			parallel_intents: true,
			target: "  ",
		});
		expect(seen[0]).toMatchObject({ requiresReview: false, parallelIntents: true, target: null });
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
		await call(tool, { assignment_id: "a1", parallel_intents: true });
		const last = await call(tool, { assignment_id: "a1", cancel_reason: " 目标已下线 " });
		expect(seen.map((item) => (item as { verifier?: string | null }).verifier)).toEqual([
			undefined,
			"auditor",
			null,
			undefined,
			undefined,
		]);
		expect(seen.map((item) => (item as { parallelIntents?: boolean }).parallelIntents)).toEqual([
			undefined,
			undefined,
			undefined,
			true,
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

	test("verifiers disabled hides verifier guidance and forces verifier-free waived work", async () => {
		const seen: { assign?: unknown; spawn?: unknown; update?: unknown } = {};
		const tools = createSwarmCoordinatorTools({
			...coordinatorPort(),
			verifiersEnabled: false,
			assign: async (input) => {
				seen.assign = input;
				return {
					assignment: { ...assignment, verifierMemberId: null, verifierName: null, requiresReview: false },
					post: { ...postResult(), seq: 5 },
				};
			},
			spawnGroup: async (input) => {
				seen.spawn = input;
				return { members: [], assignments: [], briefPost: { ...postResult(), seq: 6 } };
			},
			updateAssignment: async (input) => {
				seen.update = input;
				return { assignment: { ...assignment, verifierMemberId: null, verifierName: null, requiresReview: false } };
			},
		});
		expect(byName(tools, "swarm_add_member").description ?? "").toContain("Independent verifiers are disabled");
		expect(byName(tools, "swarm_add_member").promptGuidelines?.join("\n") ?? "").not.toContain(
			"at least one independent verifier",
		);
		expect(byName(tools, "swarm_finish").description ?? "").not.toContain("independent review is unsettled");
		expect(await call(byName(tools, "swarm_add_member"), { name: "auditor", role: "verifier", brief: "b" })).toEqual({
			text: "添加成员失败：本工程已关闭独立验证者，不能添加验证者",
			isError: true,
		});
		expect(
			await call(byName(tools, "swarm_spawn_group"), {
				brief: "b",
				members: [{ name: "auditor", role: "verifier" }],
			}),
		).toEqual({ text: "成组建队失败：本工程已关闭独立验证者，不能添加验证者 @auditor", isError: true });
		await call(byName(tools, "swarm_assign"), {
			title: "t",
			objective: "o",
			owner: "recon",
			verifier: "auditor",
			requires_review: true,
		});
		expect(seen.assign).toMatchObject({ verifier: null, requiresReview: false });
		await call(byName(tools, "swarm_spawn_group"), {
			brief: "b",
			members: [{ name: "recon" }],
			verifier: "auditor",
			requires_review: true,
			tasks: [{ title: "t", objective: "o", verifier: "auditor", requires_review: true }],
		});
		expect(seen.spawn).toMatchObject({ tasks: [{ verifier: null, requiresReview: false }] });
		await call(byName(tools, "swarm_update_assignment"), {
			assignment_id: "a1",
			verifier: "auditor",
			requires_review: true,
		});
		expect(seen.update).toMatchObject({ verifier: null, requiresReview: false });
	});
});

describe("executor and verifier tools", () => {
	test("swarm_submit_artifact trims its fields and keeps the evidence refs as given", async () => {
		const seen: unknown[] = [];
		const tools = createSwarmExecutorTools({
			post: async () => ({}),
			readBoard: () => emptyBoard,
			deriveAssignment: async () => ({}),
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

	test("verifiers disabled tells the executor to wait for coordinator confirmation", async () => {
		const tools = createSwarmExecutorTools({
			verifiersEnabled: false,
			post: async () => ({}),
			readBoard: () => emptyBoard,
			deriveAssignment: async () => ({}),
			submitArtifact: async () => ({
				artifact: artifact("art1", 1, "submitted"),
				post: { ...postResult(), seq: 6 },
			}),
			acquireLock: () => ({ ok: true }),
			releaseLock: () => ({ ok: true }),
		});
		expect(byName(tools, "swarm_submit_artifact").description ?? "").toContain("Independent verifiers are disabled");
		expect(byName(tools, "swarm_derive_assignment").description ?? "").toContain("automatically review-waived");
		const { text, isError } = await call(byName(tools, "swarm_submit_artifact"), {
			assignment_id: "a1",
			summary: "s",
			conclusion: "c",
			evidence_refs: [],
		});
		expect(isError).toBe(false);
		expect(text).toBe("已提交候选成果 art1（v1），并发布到黑板 #6。请结束本轮等待协调者确认或新通知。");
	});

	test("a rejected artifact is a failed result, not a thrown error", async () => {
		const tools = createSwarmExecutorTools({
			post: async () => ({}),
			readBoard: () => emptyBoard,
			deriveAssignment: async () => ({}),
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
			deriveAssignment: async () => ({}),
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
			deriveAssignment: async () => ({}),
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
			deriveAssignment: async () => ({}),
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
			deriveAssignment: async () => ({}),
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
		expect(text).toContain(
			"负责人：@Recon，验证者：@auditor，目标：https://example.com，事项类型：未分类，需独立复核：是",
		);
		expect(text).toContain("范围与约束：\n只测目标域名");
		expect(text).toContain("验收标准：\n- 提供复现请求与响应");
		expect(text).toContain("- art1 v1 (未分类, superseded, @Recon)：summary v1");
		expect(text).toContain("- art2 v2 (未分类, rework_required, @Recon)：summary v2");
		expect(text).toContain("- rev1 v1 (rework_required, @auditor)：independently replayed");
		expect(text).not.toContain("【团队成员】");
	});

	test("reading one artifact shows its conclusion, evidence, and every review of that version", async () => {
		const port = trackingPort<SwarmVerifierPort>(board());
		const tools = createSwarmVerifierTools({ ...port, submitReview: async () => ({}) });
		const { text } = await call(byName(tools, "swarm_read_board"), { artifact_id: "art2" });
		expect(text).toContain("【成果 art2】分工：a1，版本：v2，类型：未分类，作者：@Recon，状态：rework_required");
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

	test("reading the board shows objects, kinds, and derivation sources", async () => {
		const object: SentinelSwarmObject = {
			id: "obj-1",
			engineId: "e1",
			kind: "host",
			label: "10.0.0.5",
			ref: "10.0.0.5",
			note: null,
			assetId: null,
			source: "target",
			createdAt: 1,
			updatedAt: 1,
		};
		const derived: SentinelSwarmAssignment = {
			...assignment,
			id: "a2",
			seq: 2,
			title: "派生排查",
			objectId: object.id,
			kind: "audit",
			sourceArtifactId: "art2",
			sourceReviewId: null,
			latestArtifactId: null,
			latestReviewId: null,
			status: "assigned",
		};
		const data: SwarmBoardReadResult = {
			...board(),
			objects: [object],
			assignments: [assignment, derived],
			artifacts: [artifact("art1", 1, "superseded"), { ...artifact("art2", 2, "rework_required"), kind: "finding" }],
		};
		const tools = createSwarmCoordinatorTools(trackingPort<SwarmCoordinatorPort>(data));
		const read = byName(tools, "swarm_read_board");
		const all = (await call(read, {})).text;
		expect(all).toContain("【对象清单】\n- obj-1 [主机] 10.0.0.5");
		expect(all).toContain("【结论摘要】（自动汇总自成果与复核，供参考）");
		expect(all).toContain("conclusion v2");
		expect(all).toContain("复核 需返工（@auditor）：missing the fixed-side comparison");
		expect(all).toContain("a2「派生排查」@Recon（已分工）");
		expect(all).toContain("对象：10.0.0.5，事项类型：审计，派生自成果：art2");
		expect(all).toContain("最新成果：art2 v2（发现，rework_required）");
		const assignmentDetail = (await call(read, { assignment_id: "a2" })).text;
		expect(assignmentDetail).toContain("事项类型：审计，需独立复核：是");
		expect(assignmentDetail).toContain("对象：10.0.0.5（主机）");
		expect(assignmentDetail).toContain("派生自成果 art2");
		expect(assignmentDetail).toContain("成果版本：尚无");
		const artifactDetail = (await call(read, { artifact_id: "art2" })).text;
		expect(artifactDetail).toContain("类型：发现");
	});

	test("a board with no locks or posts omits the lock section", async () => {
		const tools = createSwarmCoordinatorTools(
			trackingPort<SwarmCoordinatorPort>({ ...emptyBoard, members: [member()] }),
		);
		const { text } = await call(byName(tools, "swarm_read_board"), {});
		expect(text).toBe(
			[
				"【团队成员】\n- @coordinator [协调者] 等待，漏洞：0",
				"【对象清单】\n（尚无对象）",
				"【结论摘要】（自动汇总自成果与复核，供参考）\n（暂无已提交成果）",
				"【分工看板】\n（尚无分工）",
				"【黑板消息】暂无匹配记录。",
			].join("\n\n"),
		);
	});
});

describe("objects and derived assignments", () => {
	const object: SentinelSwarmObject = {
		id: "obj-1",
		engineId: "e1",
		kind: "host",
		label: "10.0.0.5",
		ref: "10.0.0.5",
		note: null,
		assetId: null,
		source: "manual",
		createdAt: 1,
		updatedAt: 1,
	};

	test("swarm_object adds, updates, and refuses blank input", async () => {
		const port = trackingPort<SwarmCoordinatorPort>(emptyBoard);
		port.createObject = async (input) => {
			port.calls.push({ name: "createObject", input });
			return { object, created: true };
		};
		port.updateObject = async (input) => {
			port.calls.push({ name: "updateObject", input });
			return { object: { ...object, label: "新名称", kind: "service", note: null } };
		};
		const tools = createSwarmCoordinatorTools(port);
		const add = await call(byName(tools, "swarm_object"), {
			action: "add",
			kind: " host ",
			label: " 10.0.0.5 ",
			ref: " 10.0.0.5 ",
			note: "  ",
			asset_id: " asset-1 ",
		});
		expect(add).toEqual({ text: "已添加对象 obj-1「10.0.0.5」（类型：主机）。", isError: false });
		expect(port.calls[0]).toEqual({
			name: "createObject",
			input: { kind: " host ", label: "10.0.0.5", ref: "10.0.0.5", note: null, assetId: "asset-1" },
		});
		const update = await call(byName(tools, "swarm_object"), {
			action: "update",
			object_id: " obj-1 ",
			label: " 新名称 ",
			ref: "  ",
			note: " 备注 ",
		});
		expect(update).toEqual({ text: "已更新对象 obj-1「新名称」（类型：服务）。", isError: false });
		expect(port.calls[1]).toEqual({
			name: "updateObject",
			input: { objectId: "obj-1", kind: undefined, label: "新名称", ref: null, note: "备注", assetId: undefined },
		});

		expect(await call(byName(tools, "swarm_object"), { action: "add", label: "  " })).toEqual({
			text: "添加对象失败：label 不能为空",
			isError: true,
		});
		expect(await call(byName(tools, "swarm_object"), { action: "update", label: "x" })).toEqual({
			text: "更新对象失败：object_id 不能为空",
			isError: true,
		});
		expect(await call(byName(tools, "swarm_object"), { action: "update", object_id: "obj-1", label: " " })).toEqual({
			text: "更新对象失败：label 不能为空",
			isError: true,
		});
	});

	test("swarm_object reports an existing object and port errors as results", async () => {
		const duplicate = createSwarmCoordinatorTools({
			...coordinatorPort(),
			createObject: async () => ({ object, created: false }),
		});
		expect(await call(byName(duplicate, "swarm_object"), { action: "add", label: "10.0.0.5" })).toEqual({
			text: "已有相同对象 obj-1「10.0.0.5」（类型：主机）。",
			isError: false,
		});
		const failedAdd = createSwarmCoordinatorTools({
			...coordinatorPort(),
			createObject: async () => ({ error: "写库失败" }),
		});
		expect(await call(byName(failedAdd, "swarm_object"), { action: "add", label: "x" })).toEqual({
			text: "添加对象失败：写库失败",
			isError: true,
		});
		const failedUpdate = createSwarmCoordinatorTools({
			...coordinatorPort(),
			updateObject: async () => ({ error: "对象不存在" }),
		});
		expect(
			await call(byName(failedUpdate, "swarm_object"), { action: "update", object_id: "obj-x", label: "x" }),
		).toEqual({
			text: "更新对象失败：对象不存在",
			isError: true,
		});
	});

	test("swarm_assign forwards object, kind, and source fields", async () => {
		const port = trackingPort<SwarmCoordinatorPort>(emptyBoard);
		port.assign = async (input) => {
			port.calls.push({ name: "assign", input });
			return {
				assignment: {
					...assignment,
					objectId: "obj-1",
					kind: "audit",
					sourceArtifactId: "art-1",
					sourceReviewId: null,
				},
				post: postResult(),
			};
		};
		const result = await call(byName(createSwarmCoordinatorTools(port), "swarm_assign"), {
			title: " 派生任务 ",
			objective: " o ",
			target: "  ",
			object_id: " obj-1 ",
			kind: " audit ",
			owner: "recon",
			verifier: "  ",
			source_artifact_id: " art-1 ",
			source_review_id: "  ",
		});
		expect(port.calls).toEqual([
			{
				name: "assign",
				input: {
					title: "派生任务",
					objective: "o",
					target: null,
					objectId: "obj-1",
					kind: "audit",
					owner: "recon",
					verifier: null,
					scopeRules: "",
					criteria: [],
					requiresReview: true,
					parallelIntents: false,
					exclusiveResources: undefined,
					sourceArtifactId: "art-1",
					sourceReviewId: null,
				},
			},
		]);
		expect(result.isError).toBe(false);
	});

	test("swarm_derive_assignment trims its input for executors and forwards review sources for verifiers", async () => {
		const seen: unknown[] = [];
		const executorTools = createSwarmExecutorTools({
			post: async () => ({}),
			readBoard: () => emptyBoard,
			deriveAssignment: async (input) => {
				seen.push(input);
				return {
					assignment: {
						...assignment,
						id: "a2",
						title: "新任务",
						sourceArtifactId: "art-1",
						sourceReviewId: null,
					},
					post: { ...postResult(), seq: 8 },
				};
			},
			submitArtifact: async () => ({}),
			acquireLock: () => ({ ok: true }),
			releaseLock: () => ({ ok: true }),
		});
		const viaExecutor = await call(byName(executorTools, "swarm_derive_assignment"), {
			source_artifact_id: " art-1 ",
			title: " 新任务 ",
			objective: " 继续 ",
		});
		expect(seen).toEqual([{ sourceArtifactId: "art-1", sourceReviewId: null, title: "新任务", objective: "继续" }]);
		expect(viaExecutor).toEqual({
			text: "已派生分工 a2「新任务」，负责人 @Recon，验证者 @auditor，已发布到黑板 #8。",
			isError: false,
		});

		const verifierSeen: unknown[] = [];
		const verifierTools = createSwarmVerifierTools({
			post: async () => ({}),
			readBoard: () => emptyBoard,
			deriveAssignment: async (input) => {
				verifierSeen.push(input);
				return {
					assignment: {
						...assignment,
						id: "a3",
						title: "复核延伸",
						sourceArtifactId: null,
						sourceReviewId: "rev-1",
					},
					post: postResult(),
				};
			},
			submitReview: async () => ({}),
		});
		const viaVerifier = await call(byName(verifierTools, "swarm_derive_assignment"), {
			source_review_id: " rev-1 ",
			title: "复核延伸",
			objective: "补充",
		});
		expect(verifierSeen).toEqual([
			{ sourceArtifactId: null, sourceReviewId: "rev-1", title: "复核延伸", objective: "补充" },
		]);
		expect(viaVerifier.isError).toBe(false);
		expect(viaVerifier.text).toBe("已派生分工 a3「复核延伸」，负责人 @Recon，验证者 @auditor，已发布到黑板 #1。");

		const failed = createSwarmVerifierTools({
			post: async () => ({}),
			readBoard: () => emptyBoard,
			deriveAssignment: async () => ({ error: "来源成果作者 @recon 不是活跃执行者" }),
			submitReview: async () => ({}),
		});
		expect(
			await call(byName(failed, "swarm_derive_assignment"), {
				source_review_id: "rev-1",
				title: "t",
				objective: "o",
			}),
		).toEqual({ text: "派生分工失败：来源成果作者 @recon 不是活跃执行者", isError: true });
	});

	test("swarm_submit_artifact forwards the conclusion kind", async () => {
		const seen: unknown[] = [];
		const tools = createSwarmExecutorTools({
			post: async () => ({}),
			readBoard: () => emptyBoard,
			deriveAssignment: async () => ({}),
			submitArtifact: async (input) => {
				seen.push(input);
				return { artifact: { ...artifact("art1", 1, "submitted"), kind: "profile" }, post: postResult() };
			},
			acquireLock: () => ({ ok: true }),
			releaseLock: () => ({ ok: true }),
		});
		const result = await call(byName(tools, "swarm_submit_artifact"), {
			assignment_id: " a1 ",
			summary: " s ",
			conclusion: " c ",
			evidence_refs: [],
			kind: "profile",
		});
		expect(seen).toEqual([{ assignmentId: "a1", summary: "s", conclusion: "c", evidenceRefs: [], kind: "profile" }]);
		expect(result.isError).toBe(false);
	});
});

describe("team goal tools", () => {
	const baseGoal = () =>
		createTeamGoal({
			id: "goal-1",
			objective: "整理接口文档",
			criteria: ["列出缺失的鉴权说明", "给出证据位置"],
			at: 1,
		});

	test("swarm_goal_set normalizes criteria and refuses an empty list before calling the port", async () => {
		let seen: unknown;
		const tools = createSwarmCoordinatorTools({
			...coordinatorPort(),
			setGoal: async (input) => {
				seen = input;
				return {
					goal: createTeamGoal({ id: "goal-1", objective: input.objective, criteria: input.criteria, at: 2 }),
				};
			},
		});
		const tool = byName(tools, "swarm_goal_set");
		const failed = await call(tool, { objective: " 整理接口文档 ", criteria: ["  ", "  ", ""] });
		expect(failed.isError).toBe(true);
		expect(failed.text).toContain("验收标准不能为空");
		expect(seen).toBeUndefined();

		const result = await call(tool, {
			objective: " 整理接口文档 ",
			criteria: [" 1. 列出缺失的鉴权说明 ", " 2、列出缺失的鉴权说明 ", "给出证据位置"],
		});
		expect(seen).toEqual({ objective: "整理接口文档", criteria: ["1. 列出缺失的鉴权说明", "给出证据位置"] });
		expect(result.isError).toBe(false);
		expect(result.text).toContain("Goal 已设定（goal-1）");
		expect(result.text).toContain("swarm_finish 会被拒绝");
	});

	test("goal progress and completion require an active goal and verify every criterion in order", async () => {
		let goal: SentinelTeamGoal | undefined;
		let progressSeen: unknown;
		let completionSeen: unknown;
		const port = {
			...coordinatorPort(),
			currentGoal: () => goal,
			goalProgress: async (input: { done: string[]; todo: string[]; blockers: string[] }) => {
				progressSeen = input;
				goal = { ...goal!, progress: input };
				return { goal };
			},
			completeGoal: async (completion: Parameters<SwarmCoordinatorPort["completeGoal"]>[0]) => {
				completionSeen = completion;
				goal = { ...goal!, status: "completed", completion };
				return { goal };
			},
		};
		const tools = createSwarmCoordinatorTools(port);
		expect((await call(byName(tools, "swarm_goal_progress"), { done: [], todo: [] })).text).toContain("还没有 Goal");
		expect(
			(await call(byName(tools, "swarm_goal_complete"), { summary: "s", evidence: ["e"], criteria: [] })).text,
		).toContain("还没有 Goal");
		expect((await call(byName(tools, "swarm_goal_blocked"), { reason: "r", evidence: ["e"] })).text).toContain(
			"还没有 Goal",
		);

		goal = baseGoal();
		expect(
			(await call(byName(tools, "swarm_goal_progress"), { goal_id: "other", done: [], todo: [] })).text,
		).toContain("Goal ID 不匹配");
		const progress = await call(byName(tools, "swarm_goal_progress"), {
			goal_id: "goal-1",
			done: [" 已读接口文档 ", " "],
			todo: ["补充鉴权说明"],
			blockers: [" 仓库权限不足 "],
		});
		expect(progressSeen).toEqual({ done: ["已读接口文档"], todo: ["补充鉴权说明"], blockers: ["仓库权限不足"] });
		expect(progress.text).toContain("Goal 进度已更新：已完成 1 项，待办 1 项，阻塞 1 项");

		const complete = byName(tools, "swarm_goal_complete");
		const params = {
			goal_id: "goal-1",
			summary: " 全部整理完成 ",
			evidence: [" /work/evidence/docs.md ", " "],
			criteria: [
				{ criterion: "1. 列出缺失的鉴权说明", met: true, evidence: " /work/evidence/docs.md#auth " },
				{ criterion: "给出证据位置", met: true, evidence: " /work/evidence/docs.md#locations " },
			],
		};
		expect((await call(complete, { ...params, criteria: params.criteria.slice(0, 1) })).text).toContain(
			"验收标准必须逐条对照",
		);
		expect(
			(
				await call(complete, {
					...params,
					criteria: [params.criteria[0], { ...params.criteria[1], criterion: "别的标准" }],
				})
			).text,
		).toContain("第 2 条验收标准应原样填写");
		expect(
			(await call(complete, { ...params, criteria: [params.criteria[0], { ...params.criteria[1], met: false }] }))
				.text,
		).toContain("未满足");
		expect(
			(
				await call(complete, {
					...params,
					criteria: [params.criteria[0], { ...params.criteria[1], evidence: "  " }],
				})
			).text,
		).toContain("缺少判定依据");
		expect(completionSeen).toBeUndefined();

		const done = await call(complete, params);
		expect(done.isError).toBe(false);
		expect(done.text).toContain("Goal 已达成");
		expect(completionSeen).toEqual({
			summary: "全部整理完成",
			evidence: ["/work/evidence/docs.md"],
			criteria: [
				{ criterion: "列出缺失的鉴权说明", met: true, evidence: "/work/evidence/docs.md#auth" },
				{ criterion: "给出证据位置", met: true, evidence: "/work/evidence/docs.md#locations" },
			],
			at: expect.any(Number),
		});
		expect((await call(byName(tools, "swarm_goal_progress"), { done: ["x"], todo: [] })).text).toContain("已完成");
	});

	test("swarm_goal_blocked requires reason and evidence and marks the Goal blocked", async () => {
		let goal: SentinelTeamGoal | undefined = baseGoal();
		let seen: unknown;
		const tools = createSwarmCoordinatorTools({
			...coordinatorPort(),
			currentGoal: () => goal,
			blockGoal: async (input) => {
				seen = input;
				goal = { ...goal!, status: "blocked", blocked: { ...input, at: 5 } };
				return { goal };
			},
		});
		const tool = byName(tools, "swarm_goal_blocked");
		expect((await call(tool, { reason: " ", evidence: ["e"] })).text).toContain("阻塞原因不能为空");
		expect((await call(tool, { reason: "r", evidence: ["  "] })).text).toContain("阻塞必须给出证据");
		expect(seen).toBeUndefined();

		const result = await call(tool, {
			goal_id: "goal-1",
			reason: " 仓库权限不足 ",
			evidence: [" 403 Forbidden ", " "],
		});
		expect(seen).toEqual({ reason: "仓库权限不足", evidence: ["403 Forbidden"] });
		expect(result.isError).toBe(false);
		expect(result.text).toContain("Goal 已标记阻塞");
		expect(result.text).toContain("swarm_finish");
	});
});

describe("multi-hive tools", () => {
	const goal = createTeamGoal({ id: "goal-web", objective: "打进 Web 后台", criteria: ["拿到截图"], at: 100 });

	function hive(id: string, name: string, overrides: Partial<SentinelSwarmHive> = {}): SentinelSwarmHive {
		return {
			id,
			engineId: "e1",
			seq: Number(id.replace(/\D+/g, "")) || 1,
			name,
			handle: name.toLowerCase(),
			description: null,
			status: "open",
			goal: null,
			closedAt: null,
			closeNote: null,
			createdAt: 1,
			updatedAt: 1,
			...overrides,
		};
	}

	function schemaProperties(tool: Tool): Record<string, unknown> {
		return (tool.parameters as unknown as { properties?: Record<string, unknown> }).properties ?? {};
	}

	test("without hives, no hive tool or hive parameter is exposed to anyone", () => {
		const tools = createSwarmCoordinatorTools(coordinatorPort());
		expect(tools.some((tool) => tool.name === "swarm_hive_create" || tool.name === "swarm_hive_close")).toBe(false);
		for (const name of [
			"swarm_read_board",
			"swarm_post",
			"swarm_add_member",
			"swarm_spawn_group",
			"swarm_assign",
			"swarm_object",
			"swarm_goal_set",
			"swarm_goal_complete",
		]) {
			expect(schemaProperties(byName(tools, name))).not.toHaveProperty("hive");
		}
		for (const tool of [...executorTools, ...verifierTools]) {
			expect(schemaProperties(tool)).not.toHaveProperty("hive");
		}
	});

	test("with hives enabled the coordinator gets hive tools and hive parameters; members never get hive", () => {
		const port = { ...coordinatorPort(), hivesEnabled: true };
		const tools = createSwarmCoordinatorTools(port);
		expect(names(tools)).toEqual([
			"swarm_add_member",
			"swarm_assign",
			"swarm_finish",
			"swarm_goal_blocked",
			"swarm_goal_complete",
			"swarm_goal_progress",
			"swarm_goal_set",
			"swarm_hive_close",
			"swarm_hive_create",
			"swarm_object",
			"swarm_pause",
			"swarm_post",
			"swarm_read_board",
			"swarm_read_input",
			"swarm_remove_member",
			"swarm_spawn_group",
			"swarm_update_assignment",
		]);
		for (const name of [
			"swarm_read_board",
			"swarm_post",
			"swarm_add_member",
			"swarm_spawn_group",
			"swarm_assign",
			"swarm_object",
			"swarm_goal_set",
			"swarm_goal_progress",
			"swarm_goal_complete",
			"swarm_goal_blocked",
		]) {
			expect(schemaProperties(byName(tools, name))).toHaveProperty("hive");
		}
		for (const name of [
			"swarm_finish",
			"swarm_pause",
			"swarm_remove_member",
			"swarm_update_assignment",
			"swarm_hive_create",
		]) {
			expect(schemaProperties(byName(tools, name))).not.toHaveProperty("hive");
		}
		const memberTools = [
			...createSwarmExecutorTools({
				...port,
				deriveAssignment: async () => ({}),
				submitArtifact: async () => ({}),
				acquireLock: () => ({ ok: true }),
				releaseLock: () => ({ ok: true }),
			}),
			...createSwarmVerifierTools({
				...port,
				deriveAssignment: async () => ({}),
				submitReview: async () => ({}),
			}),
		];
		for (const tool of memberTools) expect(schemaProperties(tool)).not.toHaveProperty("hive");
	});

	test("hive create and close call the coordinator port and report failures as tool errors", async () => {
		const seen: Array<{ name: string; input: unknown }> = [];
		const port: SwarmCoordinatorPort = {
			...coordinatorPort(),
			hivesEnabled: true,
			createHive: async (input) => {
				seen.push({ name: "createHive", input });
				return { hive: hive("hive-1", "web") };
			},
			closeHive: async (input) => {
				seen.push({ name: "closeHive", input });
				return { hive: hive("hive-1", "web", { status: "closed", closeNote: input.note ?? null, closedAt: 5 }) };
			},
		};
		const tools = createSwarmCoordinatorTools(port);
		const created = await call(byName(tools, "swarm_hive_create"), { name: " web ", description: " 主站 " });
		expect(created.isError).toBe(false);
		expect(created.text).toContain("已创建蜂巢 hive-1「web」");
		expect(created.text).toContain('swarm_goal_set（hive="web"）');
		const closed = await call(byName(tools, "swarm_hive_close"), { hive: " web ", note: " 完成 " });
		expect(closed.isError).toBe(false);
		expect(closed.text).toContain("蜂巢 hive-1「web」已结案");
		expect(closed.text).toContain("结案说明：完成");
		expect(seen).toEqual([
			{ name: "createHive", input: { name: "web", description: "主站" } },
			{ name: "closeHive", input: { hive: "web", note: "完成" } },
		]);

		const failing = createSwarmCoordinatorTools({
			...port,
			createHive: async () => ({ error: "蜂巢名称不能为空" }),
			closeHive: async () => ({ error: "蜂巢「web」已结案" }),
		});
		expect(await call(byName(failing, "swarm_hive_create"), { name: "x" })).toEqual({
			text: "创建蜂巢失败：蜂巢名称不能为空",
			isError: true,
		});
		expect(await call(byName(failing, "swarm_hive_close"), { hive: "web" })).toEqual({
			text: "结案蜂巢失败：蜂巢「web」已结案",
			isError: true,
		});
	});

	test("hive parameters are trimmed and passed to post, read_board, member tools, objects and goals", async () => {
		const calls: Array<{ name: string; input: unknown }> = [];
		const port: SwarmCoordinatorPort = {
			...coordinatorPort(),
			hivesEnabled: true,
			post: async (input) => {
				calls.push({ name: "post", input });
				return { post: { ...postResult(), hiveId: "hive-1" } };
			},
			readBoard: (input) => {
				calls.push({ name: "readBoard", input });
				return { ...emptyBoard, hive: hive("hive-1", "web"), hiveName: "web", goal: null };
			},
			addMember: async (input) => {
				calls.push({ name: "addMember", input });
				return { member: member(), post: postResult() };
			},
			spawnGroup: async (input) => {
				calls.push({ name: "spawnGroup", input });
				return { members: [], assignments: [], post: postResult() };
			},
			assign: async (input) => {
				calls.push({ name: "assign", input });
				return { assignment, post: postResult() };
			},
			createObject: async (input) => {
				calls.push({ name: "createObject", input });
				return { object: emptyObject(), created: true };
			},
			goalState: (hiveRef) => ({ goal: hiveRef === "web" ? goal : null }),
			setGoal: async (input) => {
				calls.push({ name: "setGoal", input });
				return { goal };
			},
			goalProgress: async (input) => {
				calls.push({ name: "goalProgress", input });
				return { goal };
			},
			completeGoal: async (completion, hiveRef) => {
				calls.push({ name: "completeGoal", input: { completion, hive: hiveRef } });
				return { goal: { ...goal, status: "completed" as const } };
			},
			blockGoal: async (input) => {
				calls.push({ name: "blockGoal", input });
				return { goal: { ...goal, status: "blocked" as const } };
			},
		};
		const tools = createSwarmCoordinatorTools(port);
		await call(byName(tools, "swarm_post"), { body: "hi", hive: " web " });
		const read = await call(byName(tools, "swarm_read_board"), { hive: " web " });
		expect(read.text).toContain("【当前蜂巢】web（hive-1）");
		expect(read.text).toContain('【Goal】未设置：请调用 swarm_goal_set（hive="web"）为本蜂巢设定 Goal。');
		await call(byName(tools, "swarm_add_member"), { name: "web1", role: "executor", brief: "b", hive: "web" });
		await call(byName(tools, "swarm_spawn_group"), {
			members: [{ name: "web2", role: "executor" }],
			tasks: [{ title: "t", objective: "o", owner: "web2" }],
			hive: "web",
		});
		await call(byName(tools, "swarm_assign"), {
			title: "t",
			objective: "o",
			owner: "Recon",
			criteria: ["c"],
			hive: "web",
		});
		await call(byName(tools, "swarm_object"), { action: "add", label: "入口", hive: "web" });
		await call(byName(tools, "swarm_goal_set"), { objective: "o", criteria: ["c"], hive: " web " });
		await call(byName(tools, "swarm_goal_progress"), { done: ["a"], todo: ["b"], hive: "web" });
		await call(byName(tools, "swarm_goal_complete"), {
			summary: "done",
			evidence: ["e"],
			criteria: [{ criterion: "拿到截图", met: true, evidence: "截图" }],
			hive: "web",
		});
		await call(byName(tools, "swarm_goal_blocked"), { reason: "r", evidence: ["e"], hive: "web" });

		expect(calls.map((item) => item.name)).toEqual([
			"post",
			"readBoard",
			"addMember",
			"spawnGroup",
			"assign",
			"createObject",
			"setGoal",
			"goalProgress",
			"completeGoal",
			"blockGoal",
		]);
		expect(calls[0]?.input).toMatchObject({ body: "hi", hive: "web" });
		expect(calls[1]?.input).toMatchObject({ hive: "web" });
		expect(calls[2]?.input).toMatchObject({ name: "web1", hive: "web" });
		expect(calls[3]?.input).toMatchObject({ hive: "web" });
		expect(calls[4]?.input).toMatchObject({ owner: "Recon", hive: "web" });
		expect(calls[5]?.input).toMatchObject({ label: "入口", hive: "web" });
		expect(calls[6]?.input).toMatchObject({ objective: "o", hive: "web" });
		expect(calls[7]?.input).toMatchObject({ hive: "web" });
		expect(calls[8]?.input).toMatchObject({ hive: "web" });
		expect(calls[9]?.input).toMatchObject({ reason: "r", hive: "web" });
	});

	test("goal tools explain that a hive has no Goal yet", async () => {
		const port: SwarmCoordinatorPort = {
			...coordinatorPort(),
			hivesEnabled: true,
			goalState: (hiveRef) => ({ goal: hiveRef === "web" ? goal : null }),
		};
		const tools = createSwarmCoordinatorTools(port);
		const missing = await call(byName(tools, "swarm_goal_progress"), {
			done: [],
			todo: [],
			hive: "pwn",
		});
		expect(missing).toEqual({
			text: '蜂巢「pwn」还没有 Goal：请先调用 swarm_goal_set（hive="pwn"）提炼目标与逐条验收标准。',
			isError: true,
		});
	});

	test("read_board formats the hive overview with engine-level posts only", async () => {
		const hives = [hive("hive-1", "web", { goal }), hive("hive-2", "pwn", { status: "closed", closeNote: "完成" })];
		const summaries = buildSwarmHiveSummaries({
			hives,
			members: [member()],
			assignments: [],
			artifacts: [],
			reviews: [],
			posts: [],
		});
		const data: SwarmBoardReadResult = {
			...emptyBoard,
			posts: [{ ...postResult(), hiveId: null, body: "工程级通知" }],
			hives,
			hiveSummaries: summaries,
			goalRoundLimit: 3,
		};
		const tools = createSwarmCoordinatorTools({ ...coordinatorPort(), hivesEnabled: true });
		const port = trackingPort<SwarmCoordinatorPort>(data);
		port.hivesEnabled = true;
		const read = byName(createSwarmCoordinatorTools(port), "swarm_read_board");
		const { text } = await call(read, {});
		expect(text).toContain("【蜂巢总览】");
		expect(text).toContain("[进行中] hive-1 蜂巢 #1「web」");
		expect(text).toContain("Goal：进行中 · 0/3 轮");
		expect(text).toContain("[已结案] hive-2 蜂巢 #2「pwn」");
		expect(text).toContain("结案说明：完成");
		expect(text).toContain("【工程级黑板消息（1 条）】");
		expect(text).toContain("工程级通知");
		expect(tools.length).toBeGreaterThan(0);
	});

	test("read_board reports hive errors and labels scoped post lines", async () => {
		const port = { ...coordinatorPort(), hivesEnabled: true };
		port.readBoard = ({ hive: hiveRef }) =>
			hiveRef
				? {
						...emptyBoard,
						hive: hive("hive-1", "web"),
						hiveName: "web",
						goal,
						goalRoundLimit: 3,
						posts: [{ ...postResult(), hiveId: "hive-1", body: "本巢消息" }],
					}
				: { ...emptyBoard, error: "蜂巢「nope」不存在；现有蜂巢：web" };
		const tools = createSwarmCoordinatorTools(port);
		const error = await call(byName(tools, "swarm_read_board"), {});
		expect(error).toEqual({ text: "读板失败：蜂巢「nope」不存在；现有蜂巢：web", isError: false });
		const scoped = await call(byName(tools, "swarm_read_board"), { hive: "web" });
		expect(scoped.text).toContain("【当前蜂巢】web（hive-1）");
		expect(scoped.text).toContain("打进 Web 后台");
		expect(scoped.text).toContain("#1 [蜂巢：web]");
		expect(scoped.text).toContain("本巢消息");
	});
});

function emptyObject(): SentinelSwarmObject {
	return {
		id: "obj-hive",
		engineId: "e1",
		kind: "general",
		label: "入口",
		ref: null,
		note: null,
		assetId: null,
		source: "tool",
		createdAt: 1,
		updatedAt: 1,
	};
}
