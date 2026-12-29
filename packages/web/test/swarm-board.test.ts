/**
 * The blackboard helpers the Swarm orchestrator depends on to route a post to the
 * right members without waking the wrong one, and to recover safely after a restart.
 *
 * Pinned here:
 * - `@name`, `@group`, and `@all` decide who is notified, never who can read;
 * - the author is never notified of its own post, and removed members never are;
 * - text that merely looks like a mention (an email, a code sample) notifies nobody;
 * - a write-like tool call left open by a restart is reported, a closed one is not.
 */

import { describe, expect, test } from "vitest";
import type {
	SentinelEngineEvent,
	SentinelSwarmArtifact,
	SentinelSwarmAssignment,
	SentinelSwarmHive,
	SentinelSwarmMember,
	SentinelSwarmObject,
	SentinelSwarmPost,
	SentinelSwarmReview,
} from "../src/protocol.ts";
import {
	buildSwarmHiveSummaries,
	buildWakePrompt,
	extractMentionTokens,
	findUnconfirmedWriteTools,
	formatPostLine,
	formatSwarmAssignments,
	formatSwarmConclusionDigest,
	formatSwarmHiveOverview,
	formatSwarmObjects,
	formatSwarmRoster,
	normalizeEvidenceRefs,
	normalizeSwarmArtifactKind,
	normalizeSwarmHandle,
	normalizeSwarmKind,
	normalizeSwarmObjectKey,
	parseSwarmMemberName,
	resolveSwarmMentions,
} from "../src/swarm-board.ts";
import { completeTeamGoal, createTeamGoal, recordTeamGoalProgress } from "../src/swarm-goal.ts";

let nextId = 0;

function member(
	role: SentinelSwarmMember["role"],
	name: string,
	options: {
		group?: string;
		status?: SentinelSwarmMember["status"];
		stateReason?: SentinelSwarmMember["stateReason"];
	} = {},
): SentinelSwarmMember {
	nextId += 1;
	const handle = normalizeSwarmHandle(name);
	return {
		id: `m${nextId}`,
		engineId: "e1",
		role,
		name,
		handle,
		groupName: options.group ?? null,
		presetId: null,
		presetName: null,
		workspace: null,
		sessionId: null,
		status: options.status ?? "waiting",
		stateReason: options.stateReason ?? "idle",
		stateDetail: null,
		lastPostSeq: null,
		usage: null,
		vulns: 0,
		createdAt: 1,
		updatedAt: 1,
		removedAt: options.status === "removed" ? 2 : null,
	};
}

/** A coordinator, two executors in the `web` group, and a verifier, as separate rows. */
function team() {
	const coordinator = member("coordinator", "coordinator");
	const recon = member("executor", "Recon", { group: "web" });
	const web1 = member("executor", "web-1", { group: "Web" });
	const auditor = member("verifier", "auditor");
	return { coordinator, recon, web1, auditor, all: [coordinator, recon, web1, auditor] };
}

function resolve(
	body: string,
	members: SentinelSwarmMember[],
	author: SentinelSwarmMember | null,
	explicit?: string[],
) {
	return resolveSwarmMentions({ body, explicitMentions: explicit, members, authorMemberId: author?.id ?? null });
}

function post(
	seq: number,
	body: string,
	options: { author?: SentinelSwarmMember; mentions?: SentinelSwarmPost["mentions"] } = {},
): SentinelSwarmPost {
	const author = options.author ?? team().coordinator;
	return {
		id: `p${seq}`,
		engineId: "e1",
		seq,
		authorMemberId: author.id,
		authorName: author.name,
		authorRole: author.role,
		kind: "message",
		mentions: options.mentions ?? [],
		body,
		evidenceRefs: [],
		assignmentId: null,
		artifactId: null,
		reviewId: null,
		createdAt: seq,
	};
}

describe("handles and member names", () => {
	test("a handle drops the @, case, and punctuation, and is capped at 48 characters", () => {
		expect(normalizeSwarmHandle("  @Web_Auth.1  ")).toBe("web_auth1");
		expect(normalizeSwarmHandle("安全 研究组")).toBe("安全-研究组");
		expect(normalizeSwarmHandle("★")).toBe("");
		expect(normalizeSwarmHandle(`a${"b".repeat(60)}`)).toHaveLength(48);
	});

	test("a member name keeps its display form and yields a handle", () => {
		expect(parseSwarmMemberName(" @Recon ")).toEqual({ name: "Recon", handle: "recon" });
	});

	test("empty, overlong, unusable, and reserved names are rejected", () => {
		expect(parseSwarmMemberName("   ")).toEqual({ error: "成员名称不能为空" });
		expect(parseSwarmMemberName("@")).toEqual({ error: "成员名称不能为空" });
		expect(parseSwarmMemberName("x".repeat(49))).toEqual({ error: "成员名称不能超过 48 个字符" });
		expect(parseSwarmMemberName("!!!")).toEqual({ error: "成员名称必须包含字母、数字或中文字符" });
		for (const reserved of ["all", "everyone", "operator", "system"]) {
			expect(parseSwarmMemberName(reserved)).toEqual({ error: `成员名称「${reserved}」为保留标识，请换一个名称` });
		}
	});
});

describe("mention tokens", () => {
	test("@tokens are found case-insensitively and returned once each, in order of first use", () => {
		expect(extractMentionTokens("@Recon and @recon, then @web-1, @安全组 and again @WEB-1")).toEqual([
			"Recon",
			"web-1",
			"安全组",
		]);
	});

	test("emails, code samples, and bare @ do not count as mentions", () => {
		const body = [
			"Contact admin@example.com.",
			"Inline `curl -H 'X: @recon'` and fenced code:",
			"```",
			"@auditor inside a fence",
			"```",
			"Trailing @ is nothing.",
		].join("\n");
		expect(extractMentionTokens(body)).toEqual([]);
	});

	test("a doubled @@ is still read as one mention rather than silently dropping the notification", () => {
		expect(extractMentionTokens("@@recon ping")).toEqual(["recon"]);
	});

	test("a token is not read as a mention when it continues an email-like local part", () => {
		expect(extractMentionTokens("see foo@recon and @_recon")).toEqual([]);
	});
});

describe("mention resolution", () => {
	test("@name notifies that member by handle, whatever the case", () => {
		const t = team();
		const result = resolve("please @RECON check the login page", t.all, t.coordinator);
		expect(result.mentions).toEqual([{ raw: "@Recon", kind: "member", target: "recon", memberIds: [t.recon.id] }]);
		expect(result.recipientMemberIds).toEqual([t.recon.id]);
	});

	test("@group notifies every active member of the group, which the author is left out of", () => {
		const t = team();
		const result = resolve("@web report in", t.all, t.recon);
		expect(result.mentions).toEqual([{ raw: "@web", kind: "group", target: "web", memberIds: [t.web1.id] }]);
		expect(result.recipientMemberIds).toEqual([t.web1.id]);
	});

	test("@all notifies everyone but the author", () => {
		const t = team();
		const result = resolve("standup @all", t.all, t.recon);
		expect(result.mentions).toEqual([
			{ raw: "@all", kind: "all", target: "all", memberIds: [t.coordinator.id, t.web1.id, t.auditor.id] },
		]);
		expect(result.recipientMemberIds).toEqual([t.coordinator.id, t.web1.id, t.auditor.id]);
	});

	test("the author is never notified of its own post", () => {
		const t = team();
		const result = resolve("@recon noting for the record that @recon will proceed", t.all, t.recon);
		expect(result.mentions).toEqual([{ raw: "@Recon", kind: "member", target: "recon", memberIds: [] }]);
		expect(result.recipientMemberIds).toEqual([]);
	});

	test("a removed member is never notified, by name or through its group or @all", () => {
		const t = team();
		const gone = member("executor", "gone", { status: "removed", group: "web", stateReason: "removed" });
		const members = [...t.all, gone];
		expect(resolve("@gone ping", members, t.coordinator)).toEqual({ mentions: [], recipientMemberIds: [] });
		expect(resolve("@web ping", members, t.coordinator).recipientMemberIds).toEqual([t.recon.id, t.web1.id]);
		expect(resolve("@all", members, t.coordinator).recipientMemberIds).toEqual([t.recon.id, t.web1.id, t.auditor.id]);
	});

	test("a member name wins over a group of the same handle", () => {
		const t = team();
		const named = member("executor", "web");
		const result = resolve("@web", [t.coordinator, named, t.auditor], t.coordinator);
		expect(result.mentions).toEqual([{ raw: "@web", kind: "member", target: "web", memberIds: [named.id] }]);
		expect(result.recipientMemberIds).toEqual([named.id]);
	});

	test("an unknown token notifies nobody and is dropped", () => {
		const t = team();
		expect(resolve("ask @ghost about it", t.all, t.coordinator)).toEqual({ mentions: [], recipientMemberIds: [] });
	});

	test("explicit mentions merge with inline ones without duplicating a recipient", () => {
		const t = team();
		const result = resolve("@recon take this", t.all, t.coordinator, ["@Recon", "auditor", "auditor"]);
		expect(result.recipientMemberIds).toEqual([t.recon.id, t.auditor.id]);
		expect(result.mentions.map((item) => item.raw)).toEqual(["@Recon", "@auditor"]);
	});

	test("an operator post has no author member, so @all reaches the whole team", () => {
		const t = team();
		expect(resolve("@all resume", t.all, null).recipientMemberIds).toEqual(t.all.map((item) => item.id));
	});

	test("a post with no mention is a public record only", () => {
		const t = team();
		expect(resolve("summary of the day", t.all, t.coordinator)).toEqual({ mentions: [], recipientMemberIds: [] });
	});
});

describe("evidence references", () => {
	test("refs are trimmed, capped, and sorted to a known kind", () => {
		expect(
			normalizeEvidenceRefs([
				{ kind: "file", ref: "  /work/evidence/a.txt  ", label: "  请求样本 " },
				{ kind: "bogus" as "file", ref: "x" },
				{ kind: "url", ref: "   " },
				{ kind: "vuln", ref: "V-1", label: "" },
				null as unknown as { kind: "file"; ref: string },
			]),
		).toEqual([
			{ kind: "file", ref: "/work/evidence/a.txt", label: "请求样本" },
			{ kind: "other", ref: "x" },
			{ kind: "vuln", ref: "V-1" },
		]);
		expect(normalizeEvidenceRefs(undefined)).toEqual([]);
		expect(
			normalizeEvidenceRefs(
				Array.from({ length: 40 }, (_, index) => ({ kind: "other" as const, ref: `r${index}` })),
			),
		).toHaveLength(30);
	});
});

describe("restart recovery", () => {
	const start = (toolName: string, toolCallId = `c-${toolName}`, at = 1): SentinelEngineEvent => ({
		seq: at,
		kind: "tool_start",
		at,
		toolName,
		toolCallId,
	});
	const end = (toolCallId: string, at = 2): SentinelEngineEvent => ({ seq: at, kind: "tool_end", at, toolCallId });

	test("a write-like call with no end is reported as unconfirmed", () => {
		expect(findUnconfirmedWriteTools([start("bash", "c1", 10), start("write", "c2", 11)])).toEqual([
			{ toolCallId: "c1", toolName: "bash", at: 10 },
			{ toolCallId: "c2", toolName: "write", at: 11 },
		]);
	});

	test("a call that ended, errored or not, is not reported", () => {
		expect(findUnconfirmedWriteTools([start("bash", "c1"), { ...end("c1"), isError: true }])).toEqual([]);
	});

	test("read-only calls and events without a call id are ignored", () => {
		expect(
			findUnconfirmedWriteTools([
				start("read", "c1"),
				start("grep", "c2"),
				start("bash", ""),
				{ seq: 3, kind: "tool_end", at: 3 },
				{ seq: 4, kind: "text", at: 4, text: "done" },
			]),
		).toEqual([]);
	});

	test("MCP tool calls count as writes because their effects are unknown", () => {
		expect(findUnconfirmedWriteTools([start("mcp__device__tap", "c9", 5)])).toEqual([
			{ toolCallId: "c9", toolName: "mcp__device__tap", at: 5 },
		]);
	});
});

describe("formatting", () => {
	test("a post line carries its author role, recipients, kind, body, and evidence", () => {
		const formatted = formatPostLine({
			...post(7, "login bypass confirmed"),
			kind: "artifact",
			mentions: [{ raw: "@auditor", kind: "member", target: "auditor", memberIds: ["m9"] }],
			evidenceRefs: [
				{ kind: "file", ref: "/work/evidence/login.txt", label: "请求样本" },
				{ kind: "url", ref: "https://example.com/login" },
			],
		});
		expect(formatted).toBe(
			[
				"#7 [协调者 @coordinator → @auditor] (artifact)",
				"login bypass confirmed",
				"  证据引用：[file] 请求样本: /work/evidence/login.txt；[url] https://example.com/login",
			].join("\n"),
		);
	});

	test("the roster shows role, status, a non-idle reason, group, preset, and findings", () => {
		const text = formatSwarmRoster([
			member("coordinator", "coordinator"),
			member("executor", "Recon", { group: "web", stateReason: "quota_error" }),
			member("verifier", "auditor", { status: "removed", stateReason: "removed" }),
		]);
		expect(text.split("\n")).toEqual([
			"- @coordinator [协调者] 等待，漏洞：0",
			"- @Recon [执行者] 等待（quota_error），分组：@web，漏洞：0",
			"- @auditor [验证者] 已移除（removed），漏洞：0",
		]);
		expect(formatSwarmRoster([])).toBe("（尚无成员）");
	});

	test("the roster explains a reason that carries a detail, and names a preset", () => {
		const waiting = member("executor", "web-1", { stateReason: "queued_slot" });
		waiting.stateDetail = "8 个成员正在运行";
		waiting.presetName = "Web 渗透";
		expect(formatSwarmRoster([waiting])).toBe(
			"- @web-1 [执行者] 等待（queued_slot：8 个成员正在运行），预设：Web 渗透，漏洞：0",
		);
	});

	test("the assignment board shows status, owner, verifier, and the latest artifact and review", () => {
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
			verifierMemberId: "m4",
			verifierName: "auditor",
			scopeRules: "",
			criteria: [],
			requiresReview: true,
			parallelIntents: false,
			status: "rework_required",
			latestArtifactId: "art2",
			latestReviewId: "rev2",
			createdAt: 1,
			updatedAt: 2,
		};
		const artifact: SentinelSwarmArtifact = {
			id: "art2",
			engineId: "e1",
			assignmentId: "a1",
			kind: "general",
			version: 2,
			authorMemberId: "m2",
			authorName: "Recon",
			summary: "v2",
			conclusion: "c",
			evidenceRefs: [],
			status: "rework_required",
			createdAt: 2,
		};
		const review: SentinelSwarmReview = {
			id: "rev2",
			engineId: "e1",
			assignmentId: "a1",
			artifactId: "art2",
			artifactVersion: 2,
			verifierMemberId: "m4",
			verifierName: "auditor",
			verdict: "rework_required",
			summary: "s",
			issues: [],
			checkedEvidence: [],
			createdAt: 3,
		};
		expect(formatSwarmAssignments([assignment], [artifact], [review])).toBe(
			"- [需返工] a1「登录面排查」负责人：@Recon，验证者：@auditor，目标：https://example.com，需独立复核，最新成果：art2 v2（未分类，rework_required），最新复核：需返工（@auditor）",
		);
		const bare: SentinelSwarmAssignment = {
			...assignment,
			id: "a2",
			verifierMemberId: null,
			verifierName: null,
			target: null,
			requiresReview: false,
			latestArtifactId: null,
			latestReviewId: null,
			status: "assigned",
		};
		expect(formatSwarmAssignments([bare], [], [])).toBe(
			"- [已分工] a2「登录面排查」负责人：@Recon，目标：全局，免复核",
		);
		expect(formatSwarmAssignments([], [], [])).toBe("（尚无分工）");
	});

	test("objects and kinds are normalized and formatted for the board", () => {
		expect(normalizeSwarmKind("  Custom Kind ")).toBe("custom-kind");
		expect(normalizeSwarmKind("")).toBe("general");
		expect(normalizeSwarmKind("x", "fallback")).toBe("x");
		expect(normalizeSwarmArtifactKind("finding")).toBe("finding");
		expect(normalizeSwarmArtifactKind("bogus")).toBe("general");
		expect(normalizeSwarmObjectKey("Label", " https://Example.com/ ")).toBe("https://example.com");
		expect(normalizeSwarmObjectKey(" Data   Set ")).toBe("data set");
		const objects: SentinelSwarmObject[] = [
			{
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
			},
			{
				id: "obj-2",
				engineId: "e1",
				kind: "general",
				label: "代码仓库",
				ref: "git@example.com:app",
				note: "主分支",
				assetId: null,
				source: "manual",
				createdAt: 2,
				updatedAt: 2,
			},
		];
		expect(formatSwarmObjects([])).toBe("（尚无对象）");
		expect(formatSwarmObjects(objects)).toBe(
			"- obj-1 [主机] 10.0.0.5\n- obj-2 代码仓库（git@example.com:app） — 主分支",
		);
		expect(formatSwarmObjects(objects, 1)).toBe("- obj-1 [主机] 10.0.0.5\n- 另有 1 个对象未列出。");
	});

	test("the assignment board shows its object, kind, derivation source, and conclusion kind", () => {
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
		const assignment: SentinelSwarmAssignment = {
			id: "a1",
			engineId: "e1",
			seq: 1,
			title: "溯源",
			objective: "o",
			target: "10.0.0.5",
			objectId: object.id,
			kind: "incident",
			sourceArtifactId: "art1",
			sourceReviewId: null,
			ownerMemberId: "m1",
			ownerName: "Recon",
			verifierMemberId: null,
			verifierName: null,
			scopeRules: "",
			criteria: [],
			requiresReview: false,
			parallelIntents: false,
			status: "in_progress",
			latestArtifactId: "art1",
			latestReviewId: null,
			createdAt: 1,
			updatedAt: 1,
		};
		const artifact: SentinelSwarmArtifact = {
			id: "art1",
			engineId: "e1",
			assignmentId: "a1",
			kind: "profile",
			version: 1,
			authorMemberId: "m1",
			authorName: "Recon",
			summary: "s",
			conclusion: "c",
			evidenceRefs: [],
			status: "approved",
			createdAt: 1,
		};
		expect(formatSwarmAssignments([assignment], [artifact], [], [object])).toBe(
			"- [执行中] a1「溯源」负责人：@Recon，目标：10.0.0.5，对象：10.0.0.5，事项类型：事件，派生自成果：art1，免复核，最新成果：art1 v1（画像，approved）",
		);
		expect(
			formatSwarmAssignments(
				[
					{
						...assignment,
						id: "a2",
						sourceArtifactId: null,
						sourceReviewId: "rev1",
						kind: "general",
						latestArtifactId: null,
					},
				],
				[],
				[],
				[object],
			),
		).toBe("- [执行中] a2「溯源」负责人：@Recon，目标：10.0.0.5，对象：10.0.0.5，派生自复核：rev1，免复核");
	});
});

describe("conclusion digest", () => {
	const base: SentinelSwarmAssignment = {
		id: "a1",
		engineId: "e1",
		seq: 1,
		title: "登录面排查",
		objective: "o",
		target: null,
		objectId: null,
		kind: "general",
		sourceArtifactId: null,
		sourceReviewId: null,
		ownerMemberId: "m2",
		ownerName: "Recon",
		verifierMemberId: "m4",
		verifierName: "auditor",
		scopeRules: "",
		criteria: [],
		requiresReview: true,
		parallelIntents: false,
		status: "approved",
		latestArtifactId: "art1",
		latestReviewId: "rev1",
		createdAt: 1,
		updatedAt: 1,
	};
	const artifactOf = (
		id: string,
		assignmentId: string,
		conclusion: string,
		status: SentinelSwarmArtifact["status"] = "approved",
	): SentinelSwarmArtifact => ({
		id,
		engineId: "e1",
		assignmentId,
		kind: "general",
		version: 1,
		authorMemberId: "m2",
		authorName: "Recon",
		summary: "s",
		conclusion,
		evidenceRefs: [],
		status,
		createdAt: 1,
	});
	const reviewOf = (
		id: string,
		assignmentId: string,
		artifactId: string,
		verdict: SentinelSwarmReview["verdict"],
		issues: string[],
	): SentinelSwarmReview => ({
		id,
		engineId: "e1",
		assignmentId,
		artifactId,
		artifactVersion: 1,
		verifierMemberId: "m4",
		verifierName: "auditor",
		verdict,
		summary: "s",
		issues,
		checkedEvidence: [],
		createdAt: 1,
	});

	test("an empty board still gets a digest heading", () => {
		expect(formatSwarmConclusionDigest([], [], [])).toBe(
			"【结论摘要】（自动汇总自成果与复核，供参考）\n（暂无已提交成果）",
		);
	});

	test("it groups assignments by status and keeps conclusions and review issues", () => {
		const digest = formatSwarmConclusionDigest(
			[
				base,
				{
					...base,
					id: "a2",
					title: "越权检查",
					status: "rework_required",
					latestArtifactId: "art2",
					latestReviewId: "rev2",
				},
				{
					...base,
					id: "a3",
					title: "内网扫描",
					status: "in_progress",
					latestArtifactId: null,
					latestReviewId: null,
				},
				{ ...base, id: "a4", title: "旧事项", status: "cancelled", latestArtifactId: null, latestReviewId: null },
			],
			[
				artifactOf("art1", "a1", "接口文档已整理完成，缺失鉴权说明 3 处"),
				artifactOf("art2", "a2", "未发现越权", "rework_required"),
			],
			[reviewOf("rev2", "a2", "art2", "rework_required", ["缺少固定侧对比"])],
		);
		expect(digest).toContain(
			"已确认（1 项）：\n- a1「登录面排查」（成果 v1）：接口文档已整理完成，缺失鉴权说明 3 处",
		);
		expect(digest).toContain("待复核/需补充（1 项）：");
		expect(digest).toContain(
			"- a2「越权检查」[需返工]（成果 v1）：未发现越权；复核 需返工（@auditor）：缺少固定侧对比",
		);
		expect(digest).toContain("进行中（1 项）：\n- a3「内网扫描」@Recon（执行中）");
		expect(digest).toContain("（已取消分工 1 项，未列入摘要）");
		expect(digest).not.toContain("旧事项");
	});

	test("long conclusions are clipped and excess items are counted instead of listed", () => {
		const assignments = Array.from({ length: 30 }, (_, index) => ({
			...base,
			id: `a${index + 1}`,
			seq: index + 1,
			title: `事项 ${index + 1}`,
			status: "approved" as const,
			latestArtifactId: `art${index + 1}`,
			latestReviewId: null,
		}));
		const artifacts = Array.from({ length: 30 }, (_, index) =>
			artifactOf(`art${index + 1}`, `a${index + 1}`, `${index + 1}:${"x".repeat(400)}`),
		);
		const digest = formatSwarmConclusionDigest(assignments, artifacts, []);
		expect(digest).toContain(`1:${"x".repeat(298)}…`);
		expect(digest).not.toContain("x".repeat(299));
		expect(digest).toMatch(/（另有 \d+ 项因摘要长度上限未列出）/);
		expect(digest.length).toBeLessThan(3000);
	});
});

describe("wake prompt", () => {
	test("it lists the new posts in order and only the member's own unsettled assignments", () => {
		const me = team().recon;
		const cancelled: SentinelSwarmAssignment = {
			id: "a0",
			engineId: "e1",
			seq: 0,
			title: "旧分工",
			objective: "o",
			target: null,
			objectId: null,
			kind: "general",
			sourceArtifactId: null,
			sourceReviewId: null,
			ownerMemberId: me.id,
			ownerName: me.name,
			verifierMemberId: null,
			verifierName: null,
			scopeRules: "",
			criteria: [],
			requiresReview: false,
			parallelIntents: false,
			status: "cancelled",
			latestArtifactId: null,
			latestReviewId: null,
			createdAt: 1,
			updatedAt: 1,
		};
		const mine: SentinelSwarmAssignment = {
			...cancelled,
			id: "a1",
			title: "登录面排查",
			target: "https://example.com",
			status: "in_progress",
		};
		const someoneElses: SentinelSwarmAssignment = {
			...cancelled,
			id: "a2",
			title: "别人的",
			ownerMemberId: "m99",
			ownerName: "other",
		};
		const prompt = buildWakePrompt({
			member: me,
			posts: [post(1, "first"), post(2, "second")],
			assignments: [cancelled, mine, someoneElses],
		});
		expect(prompt).toBe(
			[
				"黑板上有 2 条发给你的新通知（按工程内序号排序）：",
				"",
				"#1 [协调者 @coordinator] (message)",
				"first",
				"",
				"#2 [协调者 @coordinator] (message)",
				"second",
				"",
				"与你相关的当前分工：",
				"- [执行中] a1「登录面排查」（目标：https://example.com）",
				"",
				"处理规则：",
				"- 如需查看更早的黑板消息、成果或复核详情，调用 swarm_read_board。",
				"- 仅在有实质行动、关键发现、成果提交或明确答复时调用 swarm_post 发言；对纯广播/知会消息无需回复「收到」，直接结束本轮进入等待状态即可（等待不消耗 token）。",
			].join("\n"),
		);
	});

	test("a verifier sees an assignment it reviews, an unrelated member sees none", () => {
		const base: SentinelSwarmAssignment = {
			id: "a1",
			engineId: "e1",
			seq: 1,
			title: "登录面排查",
			objective: "o",
			target: null,
			objectId: null,
			kind: "general",
			sourceArtifactId: null,
			sourceReviewId: null,
			ownerMemberId: "m-owner",
			ownerName: "Recon",
			verifierMemberId: "m-verifier",
			verifierName: "auditor",
			scopeRules: "",
			criteria: [],
			requiresReview: true,
			parallelIntents: false,
			status: "submitted",
			latestArtifactId: null,
			latestReviewId: null,
			createdAt: 1,
			updatedAt: 1,
		};
		const t = team();
		const verifier = { ...t.auditor, id: "m-verifier" };
		expect(buildWakePrompt({ member: verifier, posts: [post(1, "x")], assignments: [base] })).toContain(
			"- [已提交待复核] a1「登录面排查」（目标：全局）",
		);
		expect(buildWakePrompt({ member: t.web1, posts: [post(1, "x")], assignments: [base] })).not.toContain(
			"与你相关的当前分工",
		);
	});

	test("unconfirmed writes from before a restart lead the prompt with a verify-first instruction", () => {
		const prompt = buildWakePrompt({
			member: team().recon,
			posts: [post(3, "continue")],
			assignments: [],
			unconfirmedWrites: [{ toolCallId: "c1", toolName: "vuln_submit", at: 1 }],
		});
		expect(prompt.startsWith("【重启恢复提醒 — 待核实外部写操作】")).toBe(true);
		expect(prompt).toContain("- vuln_submit (c1)");
		expect(prompt).toContain("禁止盲目重复写入");
		// The reminder comes first, the notifications after it.
		expect(prompt.indexOf("【重启恢复提醒")).toBeLessThan(prompt.indexOf("#3 ["));
	});

	test("no unconfirmed writes means no reminder", () => {
		expect(
			buildWakePrompt({ member: team().recon, posts: [post(1, "x")], assignments: [], unconfirmedWrites: [] }),
		).not.toContain("重启恢复");
	});
});

describe("multi-hive formatting and summaries", () => {
	function hive(id: string, seq: number, name: string, overrides: Partial<SentinelSwarmHive> = {}): SentinelSwarmHive {
		return {
			id,
			engineId: "e1",
			seq,
			name,
			handle: normalizeSwarmHandle(name),
			description: null,
			status: "open",
			goal: null,
			closedAt: null,
			closeNote: null,
			createdAt: seq,
			updatedAt: seq,
			...overrides,
		};
	}

	test("post lines and wake prompts show the hive a member belongs to", () => {
		const t = team();
		const labeled = formatPostLine({ ...post(7, "开始排查"), hiveId: "h1" }, { hiveName: "web" });
		expect(labeled.startsWith("#7 [蜂巢：web] [协调者 @coordinator] (message)")).toBe(true);

		const prompt = buildWakePrompt({
			member: t.web1,
			hiveName: "web",
			posts: [{ ...post(1, "本巢消息"), hiveId: "h1" }],
			assignments: [],
		});
		expect(prompt).toContain("你所在蜂巢：「web」");
		expect(prompt).toContain("本巢的黑板消息、成员、对象、分工与成果只在本巢内可见");
		expect(prompt).toContain("#1 [蜂巢：web] [协调者 @coordinator]");

		// The coordinator sees posts from several hives and each line names its own hive.
		const cross = buildWakePrompt({
			member: t.coordinator,
			hiveNames: new Map([
				["h1", "web"],
				["h2", "pwn"],
			]),
			posts: [
				{ ...post(1, "来自 web"), hiveId: "h1" },
				{ ...post(2, "来自 pwn"), hiveId: "h2" },
				{ ...post(3, "工程级"), hiveId: null },
			],
			assignments: [],
		});
		expect(cross).not.toContain("你所在蜂巢");
		expect(cross).toContain("#1 [蜂巢：web]");
		expect(cross).toContain("#2 [蜂巢：pwn]");
		expect(cross).toContain("#3 [协调者 @coordinator] (message)");
	});

	test("hive summaries count members, work, artifacts, reviews and posts per hive", () => {
		const t = team();
		const hives = [hive("h1", 1, "web"), hive("h2", 2, "pwn")];
		const webMember = { ...t.web1, hiveId: "h1" };
		const removed = {
			...member("executor", "old"),
			id: "m-removed",
			hiveId: "h1",
			status: "removed" as const,
			removedAt: 2,
		};
		const pwnMember = { ...t.recon, id: "m-pwn", name: "pwn1", handle: "pwn1", hiveId: "h2" };
		const coordinator = { ...t.coordinator, hiveId: null };
		const baseAssignment: SentinelSwarmAssignment = {
			id: "a1",
			engineId: "e1",
			hiveId: "h1",
			seq: 1,
			title: "登录面",
			objective: "o",
			target: null,
			objectId: null,
			kind: "general",
			ownerMemberId: webMember.id,
			ownerName: webMember.name,
			verifierMemberId: null,
			verifierName: null,
			scopeRules: "",
			criteria: [],
			requiresReview: false,
			parallelIntents: false,
			sourceArtifactId: null,
			sourceReviewId: null,
			status: "submitted",
			latestArtifactId: "art1",
			latestReviewId: null,
			createdAt: 1,
			updatedAt: 1,
		};
		const assignments: SentinelSwarmAssignment[] = [
			baseAssignment,
			{ ...baseAssignment, id: "a2", seq: 2, status: "in_progress", title: "后台" },
			{ ...baseAssignment, id: "a3", seq: 3, hiveId: "h2", status: "cancelled" },
		];
		const artifacts: SentinelSwarmArtifact[] = [
			{
				id: "art1",
				engineId: "e1",
				hiveId: "h1",
				assignmentId: "a1",
				kind: "finding",
				version: 1,
				authorMemberId: webMember.id,
				authorName: webMember.name,
				summary: "s",
				conclusion: "c",
				evidenceRefs: [],
				status: "approved",
				createdAt: 1,
			},
			{
				id: "art2",
				engineId: "e1",
				hiveId: "h2",
				assignmentId: "a3",
				kind: "general",
				version: 1,
				authorMemberId: pwnMember.id,
				authorName: pwnMember.name,
				summary: "s",
				conclusion: "c",
				evidenceRefs: [],
				status: "submitted",
				createdAt: 1,
			},
		];
		const reviews: SentinelSwarmReview[] = [
			{
				id: "rev1",
				engineId: "e1",
				hiveId: "h1",
				assignmentId: "a1",
				artifactId: "art1",
				artifactVersion: 1,
				verifierMemberId: t.auditor.id,
				verifierName: t.auditor.name,
				verdict: "approved",
				summary: "ok",
				issues: [],
				checkedEvidence: [],
				createdAt: 2,
			},
		];
		const posts: SentinelSwarmPost[] = [
			{ ...post(1, "web-1"), hiveId: "h1" },
			{ ...post(2, "web-2"), hiveId: "h1" },
			{ ...post(3, "pwn-1"), hiveId: "h2" },
			{ ...post(4, "engine"), hiveId: null },
		];
		const summaries = buildSwarmHiveSummaries({
			hives,
			members: [coordinator, webMember, removed, pwnMember],
			assignments,
			artifacts,
			reviews,
			posts,
			postCounts: new Map([["h1", 5]]),
		});
		expect(summaries.map((item) => item.hive.name)).toEqual(["web", "pwn"]);
		expect(summaries[0]).toMatchObject({
			memberCount: 1,
			openAssignmentCount: 1,
			settledAssignmentCount: 1,
			artifactCount: 1,
			reviewCount: 1,
			postCount: 5,
		});
		expect(summaries[1]).toMatchObject({
			memberCount: 1,
			openAssignmentCount: 0,
			settledAssignmentCount: 1,
			artifactCount: 1,
			reviewCount: 0,
			postCount: 1,
		});
	});

	test("the hive overview lists each hive status, Goal and close notes", () => {
		expect(formatSwarmHiveOverview([], 3)).toContain("尚无蜂巢");
		const activeGoal = recordTeamGoalProgress(
			createTeamGoal({ id: "goal-web", objective: "打进 Web 后台", criteria: ["拿到后台截图"], at: 100 }),
			{ done: ["枚举登录口"], todo: ["拿到后台截图"], blockers: [] },
			110,
		);
		const completedGoal = completeTeamGoal(
			createTeamGoal({ id: "goal-pwn", objective: "拿到 pwn 1", criteria: ["读到 flag"], at: 100 }),
			{
				summary: "已读到 flag",
				evidence: ["/work/flag.txt"],
				criteria: [{ criterion: "读到 flag", met: true, evidence: "cat /work/flag.txt" }],
				at: 120,
			},
		);
		const summaries = buildSwarmHiveSummaries({
			hives: [
				hive("h1", 1, "web", { description: "主站打点", goal: activeGoal }),
				hive("h2", 2, "pwn", {
					status: "closed",
					goal: completedGoal,
					closedAt: 200,
					closeNote: "flag 已记录",
				}),
				hive("h3", 3, "recon"),
			],
			members: [],
			assignments: [],
			artifacts: [],
			reviews: [],
			posts: [],
		});
		const text = formatSwarmHiveOverview(summaries, 3);
		expect(text).toContain("[进行中] h1 蜂巢 #1「web」(handle: web)");
		expect(text).toContain("说明：主站打点");
		expect(text).toContain("Goal：进行中 · 0/3 轮 · 目标：打进 Web 后台");
		expect(text).toContain("已完成：枚举登录口");
		expect(text).toContain("待办：拿到后台截图");
		expect(text).toContain("[已结案] h2 蜂巢 #2「pwn」");
		expect(text).toContain("Goal：已完成");
		expect(text).toContain("完成结论：已读到 flag");
		expect(text).toContain("结案说明：flag 已记录");
		expect(text).toContain("Goal：未设置");
	});
});
