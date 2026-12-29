/**
 * The Swarm half of `engines.db`: what the orchestrator relies on to never lose
 * a notification and to never let a result stand on an unreviewed or outdated
 * version.
 *
 * Pinned here:
 * - a run always comes with its coordinator row, and rows written before Swarm
 *   exist read back as read-only `legacy`;
 * - a post and its deliveries are one unit: sequence numbers are per run, the
 *   author is never notified of its own post, and removed members get nothing;
 * - a delivery is claimed by exactly one wake, put back when the wake fails,
 *   and dropped only when nothing will ever consume it;
 * - a review is bound to one artifact version, and a newer version never
 *   inherits the previous approval;
 * - what a process restart leaves behind is resumable, not lost.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { EngineStore, type SwarmMemberRuntimeState } from "../src/engine-store.ts";
import type {
	SentinelEngineLimits,
	SentinelSwarmMember,
	SentinelSwarmMemberRole,
	SentinelSwarmPost,
} from "../src/protocol.ts";
import { openSqliteDatabase } from "../src/sqlite.ts";
import { createTeamGoal } from "../src/swarm-goal.ts";

const LIMITS: SentinelEngineLimits = {
	concurrency: 2,
	roundLimit: 3,
	tokenLimit: null,
	timeLimitMin: null,
	maxRetries: 0,
};
const TEMPLATE = { id: "builtin-pentest", name: "渗透测试报告", revision: "r1", markdown: "## 结论" };

const open: EngineStore[] = [];
const dirs: string[] = [];

afterEach(() => {
	for (const store of open.splice(0).reverse()) store.close();
	for (const dir of dirs.splice(0).reverse()) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "sentinel-swarm-store-"));
	dirs.push(dir);
	return dir;
}

function storeAt(path = join(tempDir(), "engines.db")): EngineStore {
	const store = new EngineStore(path);
	open.push(store);
	return store;
}

function run(store: EngineStore, name = "内网打点") {
	return store.createEngine({
		projectId: "p1",
		projectName: "靶场",
		name,
		targets: [{ target: "10.0.0.5" }],
		doctrines: ["pentest"],
		limits: LIMITS,
		gateMode: "auto",
		reportTemplate: TEMPLATE,
	});
}

function member(
	store: EngineStore,
	engineId: string,
	role: SentinelSwarmMemberRole,
	name: string,
	groupName?: string,
): SentinelSwarmMember {
	return store.createMember({ engineId, role, name, handle: name.toLowerCase(), groupName });
}

function post(
	store: EngineStore,
	engineId: string,
	body: string,
	options: { author?: SentinelSwarmMember | null; explicit?: string[]; kind?: SentinelSwarmPost["kind"] } = {},
): ReturnType<EngineStore["createPostAndDeliveries"]> {
	return store.createPostAndDeliveries({
		engineId,
		authorMemberId: options.author?.id ?? null,
		authorName: options.author?.name ?? "operator",
		authorRole: options.author?.role ?? "operator",
		kind: options.kind ?? "message",
		body,
		explicitMentions: options.explicit,
	});
}

function recipients(result: ReturnType<EngineStore["createPostAndDeliveries"]>): string[] {
	return result.deliveries.map((delivery) => delivery.recipientMemberId);
}

describe("runs and their coordinator", () => {
	test("a new run is a Swarm run that already has its coordinator", () => {
		const store = storeAt();
		const engine = run(store);
		expect(engine.architecture).toBe("swarm");
		expect(engine.members.map((item) => [item.role, item.name, item.handle, item.status])).toEqual([
			["coordinator", "coordinator", "coordinator", "waiting"],
		]);
		expect(engine.assignments).toEqual([]);
		expect(engine.postCount).toBe(0);
		// A Swarm run has no legacy tasks to show.
		expect(engine.tasks).toEqual([]);
		expect(engine.goal).toBeNull();
	});

	test("verifiersEnabled defaults off for a new run and round-trips both modes", () => {
		const path = join(tempDir(), "engines.db");
		const store = new EngineStore(path);
		const defaultRun = run(store);
		expect(defaultRun.verifiersEnabled).toBe(false);
		const noVerifier = store.createEngine({
			projectId: "p1",
			projectName: "靶场",
			name: "无验证者",
			targets: [{ target: "10.0.0.5" }],
			doctrines: ["pentest"],
			limits: LIMITS,
			gateMode: "auto",
			reportTemplate: TEMPLATE,
			verifiersEnabled: false,
		});
		expect(noVerifier.verifiersEnabled).toBe(false);
		const engagementWithVerifier = store.createEngine({
			projectId: "p1",
			projectName: "靶场",
			name: "工程开启验证者",
			targets: [{ target: "10.0.0.5" }],
			doctrines: ["pentest"],
			limits: LIMITS,
			gateMode: "auto",
			reportTemplate: TEMPLATE,
			verifiersEnabled: true,
		});
		expect(engagementWithVerifier.verifiersEnabled).toBe(true);
		const teamDefault = store.createEngine({
			kind: "team",
			brief: "整理接口文档",
			projectId: "p1",
			projectName: "靶场",
			name: "蜂群默认",
			targets: [],
			doctrines: [],
			limits: LIMITS,
			gateMode: "auto",
		});
		expect(teamDefault.verifiersEnabled).toBe(false);
		const teamWithVerifier = store.createEngine({
			kind: "team",
			brief: "整理接口文档",
			projectId: "p1",
			projectName: "靶场",
			name: "蜂群开启验证者",
			targets: [],
			doctrines: [],
			limits: LIMITS,
			gateMode: "auto",
			verifiersEnabled: true,
		});
		expect(teamWithVerifier.verifiersEnabled).toBe(true);
		store.close();
		const reopened = storeAt(path);
		expect(reopened.getEngine(defaultRun.id)?.verifiersEnabled).toBe(false);
		expect(reopened.getEngine(noVerifier.id)?.verifiersEnabled).toBe(false);
		expect(reopened.getEngine(engagementWithVerifier.id)?.verifiersEnabled).toBe(true);
		expect(reopened.getEngine(teamDefault.id)?.verifiersEnabled).toBe(false);
		expect(reopened.getEngine(teamWithVerifier.id)?.verifiersEnabled).toBe(true);
	});

	test("a team goal round-trips through the engines table", () => {
		const path = join(tempDir(), "engines.db");
		const store = new EngineStore(path);
		const engine = run(store);
		const goal = createTeamGoal({
			id: "goal-1",
			objective: "整理接口文档",
			criteria: ["列出缺失的鉴权说明", "给出证据位置"],
			at: 10,
		});
		store.setEngineGoal(engine.id, goal);
		expect(store.getEngine(engine.id)?.goal).toEqual(goal);
		store.close();

		const reopened = storeAt(path);
		expect(reopened.getEngine(engine.id)?.goal).toEqual(goal);
	});

	test("a member does not store a model of its own", () => {
		const store = storeAt();
		const engine = run(store);
		const recon = store.createMember({ engineId: engine.id, role: "executor", name: "recon", handle: "recon" });
		// The runtime state changes all the time.
		store.updateMember(recon.id, { status: "working", stateReason: "working" });
		const stored = store.getMember(recon.id);
		expect(stored).toMatchObject({ status: "working", stateReason: "working" });
		expect(stored).not.toHaveProperty("modelEntryId");
		expect(stored).not.toHaveProperty("modelLabel");
	});

	test("a database written before Swarm existed reads back as read-only history", () => {
		const dir = tempDir();
		const path = join(dir, "engines.db");
		// The schema as an earlier release left it: no architecture column, no Swarm tables.
		const old = openSqliteDatabase(path);
		old.exec(`CREATE TABLE engines (
			id TEXT PRIMARY KEY, project_id TEXT NOT NULL, project_name TEXT NOT NULL, name TEXT NOT NULL,
			status TEXT NOT NULL, pause_note TEXT, targets TEXT NOT NULL, doctrines TEXT NOT NULL,
			limits TEXT NOT NULL, created_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER, report TEXT,
			supervision TEXT, sync_work_links INTEGER NOT NULL DEFAULT 0
		);
		CREATE TABLE engine_tasks (
			id TEXT PRIMARY KEY, engine_id TEXT NOT NULL, title TEXT NOT NULL, objective TEXT NOT NULL, target TEXT,
			workspace TEXT NOT NULL, status TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 1,
			criteria TEXT NOT NULL DEFAULT '[]', round_limit INTEGER NOT NULL, session_id TEXT,
			started_at INTEGER, ended_at INTEGER, summary TEXT, error TEXT, usage TEXT,
			vulns INTEGER NOT NULL DEFAULT 0, seq INTEGER NOT NULL DEFAULT 0
		);
		CREATE TABLE engine_events (
			owner_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL, payload TEXT NOT NULL,
			PRIMARY KEY (owner_id, seq)
		);`);
		old.prepare(
			`INSERT INTO engines VALUES ('old-1', 'p1', '靶场', '旧工程', 'completed', NULL, '[]', '[]', ?, 1, 2, 3, '# 旧总报告', NULL, 1)`,
		).run(JSON.stringify(LIMITS));
		old.prepare(
			`INSERT INTO engine_tasks (id, engine_id, title, objective, workspace, status, round_limit, seq, vulns)
			 VALUES ('task-1', 'old-1', 'Web 面侦察', '找入口', '/work/tasks/task-1', 'done', 3, 0, 2)`,
		).run();
		old.close();

		const store = storeAt(path);
		const legacy = store.getEngine("old-1");
		if (!legacy) throw new Error("the old run was not kept");
		expect(legacy.architecture).toBe("legacy");
		// Its task board and report stay readable, and the report became version 1.
		expect(legacy.tasks.map((task) => [task.id, task.status, task.vulns])).toEqual([["task-1", "done", 2]]);
		expect(legacy.reportVersions.map((item) => item.version)).toEqual([1]);
		expect(legacy.members).toEqual([]);
		expect(store.getTask("task-1")?.title).toBe("Web 面侦察");

		// A run created next to it is a Swarm run; the two do not mix.
		const fresh = run(store, "新工程");
		expect(fresh.architecture).toBe("swarm");
		expect(
			store
				.listEngines()
				.map((engine) => engine.architecture)
				.sort(),
		).toEqual(["legacy", "swarm"]);
	});

	test("the same submission is only turned into a run once", () => {
		const store = storeAt();
		const submission = { source: "security-check", key: "req-1", brief: "检查", doctrines: [], data: { rules: [] } };
		const first = store.createEngine({
			projectId: "p1",
			projectName: "靶场",
			name: "安全检查",
			targets: [{ target: "10.0.0.5" }],
			doctrines: ["security-check"],
			limits: LIMITS,
			gateMode: "auto",
			submission,
		});
		const again = store.createEngine({
			projectId: "p1",
			projectName: "靶场",
			name: "安全检查",
			targets: [{ target: "10.0.0.5" }],
			doctrines: ["security-check"],
			limits: LIMITS,
			gateMode: "auto",
			submission,
		});
		expect(again.id).toBe(first.id);
		expect(first.submissionSource).toBe("security-check");
		expect(store.listEngines()).toHaveLength(1);
	});

	test("deleting a run removes its team, board, assignments, artifacts, reviews and events", () => {
		const store = storeAt();
		const engine = run(store);
		const web = member(store, engine.id, "executor", "web");
		const audit = member(store, engine.id, "verifier", "audit");
		const assignment = store.createAssignment({
			engineId: engine.id,
			title: "登录面",
			objective: "验证认证边界",
			target: null,
			ownerMemberId: web.id,
			ownerName: web.name,
			verifierMemberId: audit.id,
			verifierName: audit.name,
		});
		const { artifact } = store.submitArtifact({
			engineId: engine.id,
			assignmentId: assignment.id,
			authorMemberId: web.id,
			authorName: web.name,
			summary: "越权",
			conclusion: "已复现",
		});
		store.submitReview({
			engineId: engine.id,
			artifactId: artifact.id,
			verifierMemberId: audit.id,
			verifierName: audit.name,
			verdict: "approved",
			summary: "一致",
		});
		post(store, engine.id, "@web 开始", { author: null });
		store.acquireResourceLock({
			engineId: engine.id,
			resourceKey: "acct",
			ownerMemberId: web.id,
			ownerName: web.name,
		});
		store.appendEvent(web.id, { seq: 1, kind: "status", at: 1, note: "开始" });
		store.setEngineReport(engine.id, "# 报告");

		store.deleteEngine(engine.id);

		expect(store.getEngine(engine.id)).toBeUndefined();
		expect(store.getMember(web.id)).toBeUndefined();
		expect(store.listPosts(engine.id)).toEqual([]);
		expect(store.listEngineDeliveries(engine.id)).toEqual([]);
		expect(store.listAssignments(engine.id)).toEqual([]);
		expect(store.listArtifacts(engine.id)).toEqual([]);
		expect(store.listReviews(engine.id)).toEqual([]);
		expect(store.listResourceLocks(engine.id)).toEqual([]);
		expect(store.listEvents(web.id)).toEqual([]);
		expect(store.reportVersions(engine.id)).toEqual([]);
	});
});

describe("the blackboard and its deliveries", () => {
	test("sequence numbers are per run and rise with every post", () => {
		const store = storeAt();
		const first = run(store, "一");
		const second = run(store, "二");
		expect(post(store, first.id, "1").post.seq).toBe(1);
		expect(post(store, second.id, "1").post.seq).toBe(1);
		expect(post(store, first.id, "2").post.seq).toBe(2);
		expect(post(store, second.id, "2").post.seq).toBe(2);
		expect(store.getEngine(first.id)?.postCount).toBe(2);
		// Reading is ordered and can start after a sequence the reader has seen.
		expect(store.listPosts(first.id, { afterSeq: 1 }).map((item) => item.seq)).toEqual([2]);
		expect(store.listPosts(first.id, { limit: 1 }).map((item) => item.seq)).toEqual([1]);
	});

	test("@name, @group and @all decide who is notified; the author is never notified of its own post", () => {
		const store = storeAt();
		const engine = run(store);
		const coordinator = engine.members[0];
		if (!coordinator) throw new Error("no coordinator");
		const web = member(store, engine.id, "executor", "web", "frontend");
		const api = member(store, engine.id, "executor", "api", "frontend");
		const audit = member(store, engine.id, "verifier", "audit");

		const named = post(store, engine.id, "@web 看一下登录接口", { author: coordinator });
		expect(recipients(named)).toEqual([web.id]);
		expect(named.post.mentions).toEqual([{ raw: "@web", kind: "member", target: "web", memberIds: [web.id] }]);

		const group = post(store, engine.id, "@frontend 接口有变更", { author: coordinator });
		expect(recipients(group).sort()).toEqual([api.id, web.id].sort());
		expect(group.post.mentions[0]?.kind).toBe("group");

		const everyone = post(store, engine.id, "@all 汇报进度", { author: coordinator });
		expect(recipients(everyone).sort()).toEqual([api.id, audit.id, web.id].sort());

		// A member addressing everyone is left out of its own delivery.
		const reply = post(store, engine.id, "@all 我这边完成", { author: web });
		expect(recipients(reply).sort()).toEqual([api.id, audit.id, coordinator.id].sort());

		// Case and a leading @ do not matter; an unknown name notifies nobody; code is not scanned.
		const sloppy = post(store, engine.id, "@WEB 顺手看一下", { author: coordinator });
		expect(recipients(sloppy)).toEqual([web.id]);
		expect(recipients(post(store, engine.id, "@nobody 在吗", { author: coordinator }))).toEqual([]);
		expect(recipients(post(store, engine.id, "邮箱 a@web.example 和 `@web` 不算", { author: coordinator }))).toEqual(
			[],
		);
		// An explicit mention adds a recipient the text does not name.
		expect(recipients(post(store, engine.id, "开始", { author: coordinator, explicit: ["audit"] }))).toEqual([
			audit.id,
		]);
	});

	test("a removed member stops being notified, and its pending notifications are dropped", () => {
		const store = storeAt();
		const engine = run(store);
		const web = member(store, engine.id, "executor", "web");
		const pending = post(store, engine.id, "@web 开始", { author: null });
		store.updateMember(web.id, { status: "removed", stateReason: "removed", removedAt: 1 });
		store.skipPendingDeliveriesForMember(web.id);

		expect(recipients(post(store, engine.id, "@web 还在吗", { author: null }))).toEqual([]);
		expect(store.listPendingDeliveries(web.id)).toEqual([]);
		expect(store.listEngineDeliveries(engine.id).map((item) => [item.id, item.status])).toEqual([
			[pending.deliveries[0]?.id, "skipped"],
		]);
	});

	test("a structured post notifies the members named for it, not the members its text talks about", () => {
		const store = storeAt();
		const engine = run(store);
		const coordinator = engine.members[0];
		if (!coordinator) throw new Error("Missing coordinator");
		member(store, engine.id, "executor", "web");
		// A system notice about @web is for the coordinator; waking @web with it would undo the hold it reports.
		const notice = store.createPostAndDeliveries({
			engineId: engine.id,
			authorMemberId: null,
			authorName: "system",
			authorRole: "system",
			kind: "system",
			body: "成员 @web 遇到额度错误，已停止自动重试。",
			mentionText: "",
			extraRecipientIds: [coordinator.id],
		});
		expect(recipients(notice)).toEqual([coordinator.id]);
		expect(notice.post.mentions).toEqual([]);
		expect(notice.post.body).toContain("@web");
	});

	test("evidence references are cleaned and capped", () => {
		const store = storeAt();
		const engine = run(store);
		const { post: saved } = post(store, engine.id, "证据", { author: null });
		expect(saved.evidenceRefs).toEqual([]);
		const withRefs = store.createPostAndDeliveries({
			engineId: engine.id,
			authorMemberId: null,
			authorName: "system",
			authorRole: "system",
			kind: "artifact",
			body: "证据",
			evidenceRefs: [
				{ kind: "file", ref: "/work/a.txt", label: " 请求样本 " },
				{ kind: "made-up" as never, ref: "curl example.com" },
				{ kind: "vuln", ref: "   " },
			],
		});
		expect(withRefs.post.evidenceRefs).toEqual([
			{ kind: "file", ref: "/work/a.txt", label: "请求样本" },
			{ kind: "other", ref: "curl example.com" },
		]);
	});
});

describe("deliveries across a wake", () => {
	test("claiming hands every pending notification to one wake and marks them delivered", () => {
		const store = storeAt();
		const engine = run(store);
		const web = member(store, engine.id, "executor", "web");
		post(store, engine.id, "@web 一", { author: null });
		post(store, engine.id, "@web 二", { author: null });
		expect(store.listMembersWithPendingDeliveries(engine.id)).toEqual([web.id]);

		const claimed = store.claimPendingDeliveries(web.id);
		expect(claimed.posts.map((item) => item.seq)).toEqual([1, 2]);
		expect(claimed.deliveries.map((item) => item.status)).toEqual(["delivered", "delivered"]);
		// Nothing is left to claim, so a second wake for the same member gets nothing.
		expect(store.claimPendingDeliveries(web.id).deliveries).toEqual([]);
		expect(store.listMembersWithPendingDeliveries(engine.id)).toEqual([]);

		// A notification that arrives during the turn waits for the next one.
		const late = post(store, engine.id, "@web 三", { author: null });
		expect(store.listPendingDeliveries(web.id).map((item) => item.postSeq)).toEqual([3]);
		store.ackDeliveries(claimed.deliveries.map((item) => item.id));
		expect(store.listEngineDeliveries(engine.id).map((item) => [item.postSeq, item.status])).toEqual([
			[1, "acked"],
			[2, "acked"],
			[3, "pending"],
		]);
		expect(late.deliveries[0]?.status).toBe("pending");
	});

	test("a failed or interrupted wake puts its notifications back", () => {
		const store = storeAt();
		const engine = run(store);
		const web = member(store, engine.id, "executor", "web");
		post(store, engine.id, "@web 一", { author: null });
		const claimed = store.claimPendingDeliveries(web.id);

		store.requeueDeliveries(claimed.deliveries.map((item) => item.id));

		const again = store.claimPendingDeliveries(web.id);
		expect(again.posts.map((item) => item.seq)).toEqual([1]);
		// Acknowledged work is never put back by a later requeue of the same ids.
		store.ackDeliveries(again.deliveries.map((item) => item.id));
		store.requeueDeliveries(again.deliveries.map((item) => item.id));
		expect(store.listPendingDeliveries(web.id)).toEqual([]);
	});

	test("stopping a run drops what no member will ever read", () => {
		const store = storeAt();
		const engine = run(store);
		const web = member(store, engine.id, "executor", "web");
		member(store, engine.id, "verifier", "audit");
		post(store, engine.id, "@web 一", { author: null });
		post(store, engine.id, "@audit 一", { author: null });
		store.claimPendingDeliveries(web.id);

		store.skipPendingDeliveriesForEngine(engine.id);

		expect(store.listEngineDeliveries(engine.id).map((item) => item.status)).toEqual(["skipped", "skipped"]);
		expect(store.listMembersWithPendingDeliveries(engine.id)).toEqual([]);
	});
});

describe("assignments, artifacts and reviews", () => {
	function team(store: EngineStore, engineId: string) {
		const web = member(store, engineId, "executor", "web");
		const audit = member(store, engineId, "verifier", "audit");
		const assignment = store.createAssignment({
			engineId,
			title: "登录面",
			objective: "验证认证边界",
			target: "https://example.com",
			ownerMemberId: web.id,
			ownerName: web.name,
			verifierMemberId: audit.id,
			verifierName: audit.name,
			scopeRules: "只测目标域名",
			criteria: ["给出请求与响应", "给出请求与响应", " "],
		});
		return { web, audit, assignment };
	}

	function submit(
		store: EngineStore,
		engineId: string,
		assignmentId: string,
		web: SentinelSwarmMember,
		summary: string,
	) {
		return store.submitArtifact({
			engineId,
			assignmentId,
			authorMemberId: web.id,
			authorName: web.name,
			summary,
			conclusion: `结论：${summary}`,
		});
	}

	function review(
		store: EngineStore,
		engineId: string,
		artifactId: string,
		audit: SentinelSwarmMember,
		verdict: "approved" | "rework_required" | "insufficient_evidence",
	) {
		return store.submitReview({
			engineId,
			artifactId,
			verifierMemberId: audit.id,
			verifierName: audit.name,
			verdict,
			summary: "复核",
			...(verdict === "approved" ? {} : { issues: ["缺少响应原文"] }),
		});
	}

	test("an assignment is public and starts unworked", () => {
		const store = storeAt();
		const engine = run(store);
		const { assignment } = team(store, engine.id);
		expect(assignment.status).toBe("assigned");
		expect(assignment.requiresReview).toBe(true);
		expect(assignment.parallelIntents).toBe(false);
		expect(assignment.latestArtifactId).toBeNull();
		// Duplicates and blanks are dropped from the acceptance criteria.
		expect(assignment.criteria).toEqual(["给出请求与响应"]);
		const optedIn = store.createAssignment({
			engineId: engine.id,
			title: "b",
			objective: "o",
			target: null,
			ownerMemberId: "x",
			ownerName: "x",
			requiresReview: false,
			parallelIntents: true,
		});
		expect(optedIn.seq).toBe(2);
		expect(optedIn.parallelIntents).toBe(true);
		// Persisted round-trip and update toggle.
		expect(store.getAssignment(optedIn.id)?.parallelIntents).toBe(true);
		store.updateAssignment(optedIn.id, { parallelIntents: false });
		expect(store.getAssignment(optedIn.id)?.parallelIntents).toBe(false);
		store.updateAssignment(optedIn.id, { parallelIntents: true });
		expect(store.getAssignment(optedIn.id)?.parallelIntents).toBe(true);
	});

	test("a review-free assignment is settled by its submission, and is still marked submitted", () => {
		const store = storeAt();
		const engine = run(store);
		const { web, assignment } = team(store, engine.id);
		store.updateAssignment(assignment.id, { requiresReview: false });
		const { artifact } = submit(store, engine.id, assignment.id, web, "免复核");
		// `approved` is reserved for a verifier's verdict.
		expect(artifact.status).toBe("submitted");
		expect(store.getAssignment(assignment.id)?.status).toBe("submitted");
	});

	test("a rejected first version is reworked as a second version, and the old review does not cover it", () => {
		const store = storeAt();
		const engine = run(store);
		const { web, audit, assignment } = team(store, engine.id);

		const first = submit(store, engine.id, assignment.id, web, "v1");
		expect(first.artifact.version).toBe(1);
		expect(first.assignment.status).toBe("submitted");
		expect(first.assignment.latestArtifactId).toBe(first.artifact.id);

		const rejected = review(store, engine.id, first.artifact.id, audit, "rework_required");
		expect(rejected.assignment.status).toBe("rework_required");
		expect(rejected.assignment.latestReviewId).toBe(rejected.review.id);
		expect(rejected.artifact.status).toBe("rework_required");
		expect(rejected.review.issues).toEqual(["缺少响应原文"]);

		const second = submit(store, engine.id, assignment.id, web, "v2");
		expect(second.artifact.version).toBe(2);
		expect(second.assignment.status).toBe("submitted");
		// The approval of v1 (had there been one) says nothing about v2.
		expect(second.assignment.latestReviewId).toBeNull();
		expect(store.getArtifact(first.artifact.id)?.status).toBe("superseded");
		expect(() => review(store, engine.id, first.artifact.id, audit, "approved")).toThrow("已被更新版本取代");

		const approved = review(store, engine.id, second.artifact.id, audit, "approved");
		expect(approved.assignment.status).toBe("approved");
		expect(approved.review.artifactVersion).toBe(2);
		expect(approved.artifact.status).toBe("approved");
	});

	test("nobody reviews their own work, and nobody but a verifier's record can stand in", () => {
		const store = storeAt();
		const engine = run(store);
		const { web, audit, assignment } = team(store, engine.id);
		const { artifact } = submit(store, engine.id, assignment.id, web, "v1");
		expect(() =>
			store.submitReview({
				engineId: engine.id,
				artifactId: artifact.id,
				verifierMemberId: web.id,
				verifierName: web.name,
				verdict: "approved",
				summary: "自己通过",
			}),
		).toThrow("不能复核自己提交的成果");
		// An artifact of another run cannot be reviewed here.
		const other = run(store, "别的工程");
		expect(() => review(store, other.id, artifact.id, audit, "approved")).toThrow("不属于当前工程");
		// An unknown artifact is refused rather than recorded.
		expect(() => review(store, engine.id, "art-missing", audit, "approved")).toThrow("不存在");
		expect(store.listReviews(engine.id)).toEqual([]);
	});

	test("a cancelled assignment takes no further submission", () => {
		const store = storeAt();
		const engine = run(store);
		const { web, assignment } = team(store, engine.id);
		store.updateAssignment(assignment.id, { status: "cancelled" });
		expect(() => submit(store, engine.id, assignment.id, web, "迟到")).toThrow("已取消");
	});

	test("only the owner of an assignment submits work for it, and a new owner starts from assigned", () => {
		const store = storeAt();
		const engine = run(store);
		const { audit, assignment } = team(store, engine.id);
		const recon = member(store, engine.id, "executor", "recon");
		expect(() => submit(store, engine.id, assignment.id, recon, "替别人交")).toThrow(
			"只有分工负责人 @web 可以提交成果",
		);
		expect(() => submit(store, engine.id, assignment.id, audit, "验证者代交")).toThrow(
			"只有分工负责人 @web 可以提交成果",
		);
		expect(store.listArtifacts(engine.id)).toEqual([]);

		// Work in progress belongs to the member who was doing it; other changes leave the status alone.
		store.updateAssignment(assignment.id, { status: "in_progress" });
		expect(store.updateAssignment(assignment.id, { criteria: ["新标准"] })?.status).toBe("in_progress");
		expect(store.updateAssignment(assignment.id, { ownerMemberId: recon.id, ownerName: recon.name })).toMatchObject({
			ownerName: "recon",
			status: "assigned",
		});
		expect(submit(store, engine.id, assignment.id, recon, "换人后的 v1").artifact.version).toBe(1);
	});

	test("an exclusive resource has one holder until that holder gives it up", () => {
		const store = storeAt();
		const engine = run(store);
		const { web, audit, assignment } = team(store, engine.id);
		const taken = store.acquireResourceLock({
			engineId: engine.id,
			resourceKey: "Account:Admin",
			ownerMemberId: web.id,
			ownerName: web.name,
			assignmentId: assignment.id,
		});
		expect(taken.ok).toBe(true);
		if (!taken.ok) throw new Error("the lock was not taken");
		// Keys are compared without case.
		expect(taken.lock.resourceKey).toBe("account:admin");
		// The holder may take it again; nobody else may.
		expect(
			store.acquireResourceLock({
				engineId: engine.id,
				resourceKey: "account:admin",
				ownerMemberId: web.id,
				ownerName: web.name,
			}).ok,
		).toBe(true);
		const blocked = store.acquireResourceLock({
			engineId: engine.id,
			resourceKey: "account:admin",
			ownerMemberId: audit.id,
			ownerName: audit.name,
		});
		expect(blocked).toEqual({ ok: false, holder: taken.lock });
		// Another member cannot release it, and the holder can.
		expect(store.releaseResourceLock(engine.id, "account:admin", audit.id)).toBe(false);
		expect(store.releaseResourceLock(engine.id, "account:admin", web.id)).toBe(true);
		// Removing a member frees whatever it held.
		store.acquireResourceLock({
			engineId: engine.id,
			resourceKey: "device:1",
			ownerMemberId: web.id,
			ownerName: web.name,
		});
		store.releaseMemberLocks(web.id);
		expect(store.listResourceLocks(engine.id)).toEqual([]);
	});
});

describe("board objects and derived assignments", () => {
	test("a new run turns each target into an object, and object keys are normalized", () => {
		const store = storeAt();
		const engine = store.createEngine({
			projectId: "p1",
			projectName: "靶场",
			name: "对象工程",
			targets: [{ target: "10.0.0.5", note: "内网" }, { target: "Example.Test/" }],
			doctrines: ["pentest"],
			limits: LIMITS,
			gateMode: "auto",
			reportTemplate: TEMPLATE,
		});
		expect(engine.objects.map((item) => [item.label, item.ref, item.kind, item.source, item.note])).toEqual([
			["10.0.0.5", "10.0.0.5", "general", "target", "内网"],
			["Example.Test/", "Example.Test/", "general", "target", null],
		]);

		const first = store.createObject({
			engineId: engine.id,
			kind: " Service ",
			label: "Web API",
			ref: "HTTPS://Example.com/",
			note: "主站",
		});
		expect(first.created).toBe(true);
		expect(first.object).toMatchObject({
			kind: "service",
			label: "Web API",
			ref: "HTTPS://Example.com/",
			note: "主站",
			source: "manual",
		});
		// A different label with the same normalized ref is the same object.
		const sameRef = store.createObject({
			engineId: engine.id,
			label: "另一个名字",
			ref: " https://example.com ",
		});
		expect(sameRef).toEqual({ object: first.object, created: false });
		// Without a ref the label is the key: whitespace and case are ignored.
		const byLabel = store.createObject({ engineId: engine.id, kind: "dataset", label: "Data Set" });
		expect(byLabel.created).toBe(true);
		expect(store.createObject({ engineId: engine.id, label: " data   set " })).toEqual({
			object: byLabel.object,
			created: false,
		});

		const other = store.createObject({ engineId: engine.id, label: "other", ref: "other.example" });
		expect(other.created).toBe(true);
		expect(() => store.updateObject(other.object.id, { ref: "https://example.com/" })).toThrow(
			"已存在相同标识的对象",
		);
		expect(
			store.updateObject(other.object.id, {
				kind: "Host",
				label: " Other Host ",
				ref: " other.example/ ",
				note: "备用",
			}),
		).toMatchObject({ kind: "host", label: "Other Host", ref: "other.example/", note: "备用" });
		expect(store.updateObject("obj-missing", { label: "x" })).toBeUndefined();
	});

	test("an assignment links an object by id or target and records kind and derivation source", () => {
		const store = storeAt();
		const engine = run(store);
		const web = member(store, engine.id, "executor", "web");
		const audit = member(store, engine.id, "verifier", "audit");
		const repo = store.createObject({
			engineId: engine.id,
			kind: "repository",
			label: "Repo",
			ref: "git@example.com:app",
		});
		const explicit = store.createAssignment({
			engineId: engine.id,
			title: "源码审计",
			objective: "审计认证模块",
			target: null,
			objectId: repo.object.id,
			kind: " Audit ",
			ownerMemberId: web.id,
			ownerName: web.name,
			verifierMemberId: audit.id,
			verifierName: audit.name,
		});
		expect(explicit).toMatchObject({
			objectId: repo.object.id,
			kind: "audit",
			target: null,
			sourceArtifactId: null,
			sourceReviewId: null,
		});

		const auto = store.createAssignment({
			engineId: engine.id,
			title: "自动对象",
			objective: "验证入口",
			target: "https://auto.example/",
			ownerMemberId: web.id,
			ownerName: web.name,
		});
		if (!auto.objectId) throw new Error("自动对象未建立");
		expect(store.getObject(auto.objectId)).toMatchObject({
			label: "https://auto.example/",
			ref: "https://auto.example/",
			source: "assignment",
		});
		// The same target without a trailing slash reuses the object.
		const again = store.createAssignment({
			engineId: engine.id,
			title: "复用对象",
			objective: "另一个方向",
			target: "https://auto.example",
			ownerMemberId: web.id,
			ownerName: web.name,
		});
		expect(again.objectId).toBe(auto.objectId);

		const otherEngine = run(store, "别的工程");
		const foreignObject = store.createObject({ engineId: otherEngine.id, label: "foreign" });
		expect(() =>
			store.createAssignment({
				engineId: engine.id,
				title: "越界对象",
				objective: "o",
				target: null,
				objectId: foreignObject.object.id,
				ownerMemberId: web.id,
				ownerName: web.name,
			}),
		).toThrow("不存在或不属于当前工程");

		const submitted = store.submitArtifact({
			engineId: engine.id,
			assignmentId: auto.id,
			authorMemberId: web.id,
			authorName: web.name,
			summary: "发现一个问题",
			conclusion: "已复现",
			kind: "finding",
		});
		expect(submitted.artifact.kind).toBe("finding");
		const defaultKind = store.submitArtifact({
			engineId: engine.id,
			assignmentId: again.id,
			authorMemberId: web.id,
			authorName: web.name,
			summary: "记录",
			conclusion: "完成",
		});
		expect(defaultKind.artifact.kind).toBe("general");

		expect(() =>
			store.createAssignment({
				engineId: engine.id,
				title: "双来源",
				objective: "o",
				target: null,
				ownerMemberId: web.id,
				ownerName: web.name,
				sourceArtifactId: submitted.artifact.id,
				sourceReviewId: "rev-1",
			}),
		).toThrow("二选一");
		expect(() =>
			store.createAssignment({
				engineId: engine.id,
				title: "来源不存在",
				objective: "o",
				target: null,
				ownerMemberId: web.id,
				ownerName: web.name,
				sourceArtifactId: "art-missing",
			}),
		).toThrow("来源成果 art-missing 不存在或不属于当前工程");
	});

	test("a source can have at most three unsettled derived assignments, and settled ones free the slot", () => {
		const store = storeAt();
		const engine = run(store);
		const web = member(store, engine.id, "executor", "web");
		const audit = member(store, engine.id, "verifier", "audit");
		const source = store.createAssignment({
			engineId: engine.id,
			title: "来源分工",
			objective: "产出可派生的成果",
			target: null,
			ownerMemberId: web.id,
			ownerName: web.name,
			verifierMemberId: audit.id,
			verifierName: audit.name,
			requiresReview: false,
		});
		const artifact = store.submitArtifact({
			engineId: engine.id,
			assignmentId: source.id,
			authorMemberId: web.id,
			authorName: web.name,
			summary: "v1",
			conclusion: "结论",
		}).artifact;
		const review = store.submitReview({
			engineId: engine.id,
			artifactId: artifact.id,
			verifierMemberId: audit.id,
			verifierName: audit.name,
			verdict: "approved",
			summary: "通过",
		}).review;
		const derived = (options: { artifact?: string; review?: string; requiresReview?: boolean }) =>
			store.createAssignment({
				engineId: engine.id,
				title: "派生分工",
				objective: "跟进",
				target: null,
				ownerMemberId: web.id,
				ownerName: web.name,
				requiresReview: options.requiresReview ?? true,
				sourceArtifactId: options.artifact ?? null,
				sourceReviewId: options.review ?? null,
			});

		const first = derived({ artifact: artifact.id });
		const noReview = derived({ artifact: artifact.id, requiresReview: false });
		const third = derived({ artifact: artifact.id, requiresReview: false });
		store.submitArtifact({
			engineId: engine.id,
			assignmentId: noReview.id,
			authorMemberId: web.id,
			authorName: web.name,
			summary: "免复核提交即结案",
			conclusion: "完成",
		});
		// The review-free derived assignment is settled by its submission, so it no longer counts.
		const fourth = derived({ artifact: artifact.id });
		expect(fourth.sourceArtifactId).toBe(artifact.id);
		expect(() => derived({ artifact: artifact.id })).toThrow("同一成果未结案的派生分工已达上限（3 条）");
		// Cancelling one frees a slot again.
		store.updateAssignment(first.id, { status: "cancelled" });
		expect(derived({ artifact: artifact.id }).id).toBeTruthy();
		expect(third.id).toBeTruthy();

		const fromReview = derived({ review: review.id });
		derived({ review: review.id });
		derived({ review: review.id });
		expect(() => derived({ review: review.id })).toThrow("同一复核未结案的派生分工已达上限（3 条）");
		store.updateAssignment(fromReview.id, { status: "cancelled" });
		expect(derived({ review: review.id }).sourceReviewId).toBe(review.id);
	});

	test("an older swarm database gains the new columns and backfills objects idempotently", () => {
		const path = join(tempDir(), "engines.db");
		const first = storeAt(path);
		const engine = run(first);
		const web = member(first, engine.id, "executor", "web");
		const assignment = first.createAssignment({
			engineId: engine.id,
			title: "旧分工",
			objective: "旧目标",
			target: "https://example.com",
			ownerMemberId: web.id,
			ownerName: web.name,
		});
		const submitted = first.submitArtifact({
			engineId: engine.id,
			assignmentId: assignment.id,
			authorMemberId: web.id,
			authorName: web.name,
			summary: "旧成果",
			conclusion: "旧结论",
		});
		first.close();
		open.pop();

		// Strip what an earlier build did not have.
		const raw = openSqliteDatabase(path);
		raw.exec(`DROP TABLE swarm_objects;
			ALTER TABLE engines DROP COLUMN kind;
			ALTER TABLE engines DROP COLUMN brief;
			ALTER TABLE swarm_assignments DROP COLUMN object_id;
			ALTER TABLE swarm_assignments DROP COLUMN kind;
			ALTER TABLE swarm_assignments DROP COLUMN source_artifact_id;
			ALTER TABLE swarm_assignments DROP COLUMN source_review_id;
			ALTER TABLE swarm_artifacts DROP COLUMN kind;`);
		raw.close();

		const migrated = storeAt(path);
		expect(migrated.getEngine(engine.id)).toMatchObject({ kind: "engagement", brief: null });
		const objects = migrated.listObjects(engine.id);
		expect(objects.map((item) => [item.label, item.source])).toEqual([
			["10.0.0.5", "target"],
			["https://example.com", "assignment"],
		]);
		expect(migrated.getAssignment(assignment.id)).toMatchObject({
			objectId: objects[1]?.id,
			kind: "general",
			sourceArtifactId: null,
			sourceReviewId: null,
		});
		expect(migrated.getArtifact(submitted.artifact.id)?.kind).toBe("general");
		migrated.close();
		open.pop();

		const reopened = storeAt(path);
		expect(reopened.listObjects(engine.id).map((item) => item.id)).toEqual(objects.map((item) => item.id));
		expect(reopened.getAssignment(assignment.id)?.objectId).toBe(objects[1]?.id);
		// Renaming an object does not make the next restart recreate the old target key.
		const targetObject = objects[0];
		if (!targetObject) throw new Error("Missing target object");
		reopened.updateObject(targetObject.id, { label: "重命名目标", ref: "renamed.example" });
		reopened.close();
		open.pop();
		const afterRename = storeAt(path);
		expect(afterRename.listObjects(engine.id).map((item) => item.id)).toEqual(objects.map((item) => item.id));
		expect(afterRename.getObject(targetObject.id)).toMatchObject({ label: "重命名目标", ref: "renamed.example" });
	});

	test("a post reaches its own author only when self-notification is allowed", () => {
		const store = storeAt();
		const engine = run(store);
		const web = member(store, engine.id, "executor", "web");
		const base = {
			engineId: engine.id,
			authorMemberId: web.id,
			authorName: web.name,
			authorRole: "executor" as const,
			kind: "assignment" as const,
			body: "self",
			explicitMentions: [web.handle],
			extraRecipientIds: [web.id],
		};
		expect(recipients(store.createPostAndDeliveries(base))).toEqual([]);
		expect(recipients(store.createPostAndDeliveries({ ...base, allowSelfNotification: true }))).toEqual([web.id]);
	});
});

describe("what a restart leaves behind", () => {
	test("a member that was working comes back waiting, and its undelivered work is put back", () => {
		const store = storeAt();
		const engine = run(store);
		const web = member(store, engine.id, "executor", "web");
		const audit = member(store, engine.id, "verifier", "audit");
		post(store, engine.id, "@web 一", { author: null });
		const claimed = store.claimPendingDeliveries(web.id);
		post(store, engine.id, "@audit 一", { author: null });
		store.updateMember(web.id, { status: "working", stateReason: "working" });
		store.updateMember(audit.id, { status: "waiting", stateReason: "idle" });

		expect(store.interruptRunning()).toBe(1);

		const after = store.getMember(web.id);
		if (!after) throw new Error("member lost");
		expect([after.status, after.stateReason, after.stateDetail]).toEqual(["waiting", "paused", "服务重启中断"]);
		// The claim made before the crash no longer counts: the notification is pending again.
		expect(store.listPendingDeliveries(web.id).map((item) => item.id)).toEqual(
			claimed.deliveries.map((item) => item.id),
		);
		// The member that was merely waiting is untouched, with nothing to resume.
		expect(store.getMember(audit.id)?.stateReason).toBe("idle");
		expect(store.getMemberRuntimeState(audit.id)).toEqual({
			budgetBaseline: null,
			budgetStartedAt: null,
			errorStreak: 0,
			resumeKind: null,
			subagentUsage: { input: 0, output: 0, total: 0, cost: null },
		} satisfies SwarmMemberRuntimeState);
	});

	test("runtime bookkeeping survives reopening the database", () => {
		const dir = tempDir();
		const path = join(dir, "engines.db");
		const first = storeAt(path);
		const engine = run(first);
		const web = member(first, engine.id, "executor", "web");
		first.setMemberRuntimeState(web.id, {
			errorStreak: 3,
			resumeKind: "scheduled",
			budgetBaseline: { input: 1, output: 2, total: 3, cost: null },
			subagentUsage: { input: 40, output: 60, total: 100, cost: 0.5 },
		});
		first.close();
		open.pop();

		const reopened = storeAt(path);
		expect(reopened.getMemberRuntimeState(web.id)).toEqual({
			budgetBaseline: { input: 1, output: 2, total: 3, cost: null },
			budgetStartedAt: null,
			errorStreak: 3,
			resumeKind: "scheduled",
			subagentUsage: { input: 40, output: 60, total: 100, cost: 0.5 },
		} satisfies SwarmMemberRuntimeState);
		reopened.clearResumeKinds(engine.id);
		expect(reopened.getMemberRuntimeState(web.id).resumeKind).toBeNull();
		expect(reopened.getMemberRuntimeState("member-missing")).toEqual({
			budgetBaseline: null,
			budgetStartedAt: null,
			errorStreak: 0,
			resumeKind: null,
			subagentUsage: { input: 0, output: 0, total: 0, cost: null },
		} satisfies SwarmMemberRuntimeState);
	});
});
