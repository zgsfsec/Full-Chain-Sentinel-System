/**
 * The storage layer of multi-hive partitioning: hives, hive-scoped members,
 * posts, objects, assignments, artifacts, reviews and locks.
 *
 * Pinned here:
 * - each hive has a monotonic seq, unique case-insensitive handle, own Goal and close record;
 * - a member belongs to one hive, and the coordinator is visible in every hive;
 * - mentions and extra recipients of a hive post never reach another hive, while an
 *   engine-level post only reaches the coordinator;
 * - object dedupe is per hive, and assignments/artifacts/reviews/locks carry and
 *   validate their hive; resource locks remain mutually exclusive engine-wide.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { EngineStore } from "../src/engine-store.ts";
import type { SentinelEngine, SentinelEngineLimits, SentinelSwarmMember } from "../src/protocol.ts";
import { openSqliteDatabase } from "../src/sqlite.ts";
import { createTeamGoal } from "../src/swarm-goal.ts";

const LIMITS: SentinelEngineLimits = {
	concurrency: 2,
	roundLimit: 3,
	tokenLimit: null,
	timeLimitMin: null,
	maxRetries: 0,
};

const open: EngineStore[] = [];
const dirs: string[] = [];

afterEach(() => {
	for (const store of open.splice(0).reverse()) store.close();
	for (const dir of dirs.splice(0).reverse()) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "sentinel-swarm-hive-store-"));
	dirs.push(dir);
	return dir;
}

function openStore(path = join(tempDir(), "engines.db")): EngineStore {
	const store = new EngineStore(path);
	open.push(store);
	return store;
}

function hiveRun(store: EngineStore, name = "多蜂巢工程"): SentinelEngine {
	return store.createEngine({
		projectId: "p1",
		projectName: "靶场",
		name,
		targets: [{ target: "10.0.0.5" }],
		doctrines: [],
		limits: LIMITS,
		gateMode: "auto",
		capabilities: { droid: false, ios: false, credentials: false, localBoard: true, hives: true },
	});
}

function coordinatorOf(store: EngineStore, engineId: string): SentinelSwarmMember {
	const coordinator = store.listMembers(engineId).find((member) => member.role === "coordinator");
	if (!coordinator) throw new Error("Missing coordinator");
	return coordinator;
}

describe("hive rows", () => {
	test("hives are created in order with unique names, own Goal and close record", () => {
		const store = openStore();
		const engine = hiveRun(store);
		expect(store.getEngine(engine.id)?.capabilities.hives).toBe(true);
		expect(store.getEngine(engine.id)?.hives).toEqual([]);
		expect(store.listHives(engine.id)).toEqual([]);

		const web = store.createHive({ engineId: engine.id, name: " Web 入口 ", description: " 主站 " });
		expect(web).toMatchObject({
			engineId: engine.id,
			seq: 1,
			name: "Web 入口",
			handle: "web-入口",
			description: "主站",
			status: "open",
			goal: null,
			closedAt: null,
			closeNote: null,
		});
		const pwn = store.createHive({ engineId: engine.id, name: "PWN" });
		expect(pwn.seq).toBe(2);
		expect(pwn.handle).toBe("pwn");
		expect(pwn.description).toBeNull();

		expect(() => store.createHive({ engineId: engine.id, name: "web 入口" })).toThrow("已存在同名蜂巢「Web 入口」");
		expect(() => store.createHive({ engineId: engine.id, name: "  " })).toThrow("蜂巢名称不能为空");
		expect(() => store.createHive({ engineId: engine.id, name: "x".repeat(49) })).toThrow(
			"蜂巢名称不能超过 48 个字符",
		);
		expect(() => store.createHive({ engineId: engine.id, name: "!!!" })).toThrow(
			"蜂巢名称必须包含字母、数字或中文字符",
		);

		expect(store.findHive(engine.id, web.id)?.id).toBe(web.id);
		expect(store.findHive(engine.id, "WEB 入口")?.id).toBe(web.id);
		expect(store.findHive(engine.id, "#pwn")?.id).toBe(pwn.id);
		expect(store.findHive(engine.id, "missing")).toBeUndefined();

		const goal = createTeamGoal({
			id: "goal-web",
			objective: "把 Web 打进后台",
			criteria: ["拿到后台截图"],
			at: 100,
		});
		expect(store.setHiveGoal(web.id, goal)?.goal?.objective).toBe("把 Web 打进后台");

		const closed = store.closeHive(web.id, "  Web 已交付  ");
		expect(closed).toMatchObject({ status: "closed", closeNote: "Web 已交付" });
		expect(closed?.closedAt).not.toBeNull();
		expect(store.closeHive(web.id)?.closedAt).toBe(closed?.closedAt);
		expect(store.closeHive("hive-missing")).toBeUndefined();

		const hydrated = store.getEngine(engine.id);
		expect(hydrated?.hives?.map((hive) => [hive.name, hive.seq, hive.status, hive.goal?.id ?? null])).toEqual([
			["Web 入口", 1, "closed", "goal-web"],
			["PWN", 2, "open", null],
		]);
		expect(store.listHives(engine.id).map((hive) => hive.id)).toEqual([web.id, pwn.id]);
	});

	test("drops hive columns into an older database and reads old rows as engine-level", () => {
		const path = join(tempDir(), "engines.db");
		const seed = openStore(path);
		const engine = seed.createEngine({
			projectId: "p1",
			projectName: "靶场",
			name: "旧库",
			targets: [{ target: "10.0.0.5" }],
			doctrines: [],
			limits: LIMITS,
			gateMode: "auto",
			capabilities: { droid: false, ios: false, credentials: false, localBoard: true, hives: false },
		});
		const oldMember = seed.createMember({ engineId: engine.id, role: "executor", name: "recon", handle: "recon" });
		const oldPost = seed.createPostAndDeliveries({
			engineId: engine.id,
			authorMemberId: null,
			authorName: "operator",
			authorRole: "operator",
			kind: "message",
			body: "旧消息",
		}).post;
		seed.close();
		open.splice(open.indexOf(seed), 1);

		const tables = [
			"swarm_members",
			"swarm_objects",
			"swarm_posts",
			"swarm_assignments",
			"swarm_artifacts",
			"swarm_reviews",
			"swarm_resource_locks",
		];
		const raw = openSqliteDatabase(path);
		for (const table of tables) {
			raw.exec(`DROP INDEX IF EXISTS idx_${table}_engine_hive`);
			raw.exec(`ALTER TABLE ${table} DROP COLUMN hive_id`);
		}
		raw.exec("DROP TABLE swarm_hives");
		raw.close();

		const migrated = openStore(path);
		expect(migrated.getEngine(engine.id)?.hives).toEqual([]);
		expect(migrated.getMember(oldMember.id)?.hiveId ?? null).toBeNull();
		const posts = migrated.listPosts(engine.id);
		expect(posts).toHaveLength(1);
		expect(posts[0]?.id).toBe(oldPost.id);
		expect(posts[0]?.hiveId ?? null).toBeNull();
		expect(migrated.countPosts(engine.id, null)).toBe(1);
		const hive = migrated.createHive({ engineId: engine.id, name: "新的蜂巢" });
		expect(migrated.listHives(engine.id).map((item) => item.id)).toEqual([hive.id]);
	});
});

describe("hive membership and posts", () => {
	test("members are bound to one hive while the coordinator is visible in every hive", () => {
		const store = openStore();
		const engine = hiveRun(store);
		const web = store.createHive({ engineId: engine.id, name: "web" });
		const pwn = store.createHive({ engineId: engine.id, name: "pwn" });
		const coordinator = coordinatorOf(store, engine.id);
		expect(coordinator.hiveId ?? null).toBeNull();

		const web1 = store.createMember({
			engineId: engine.id,
			hiveId: web.id,
			role: "executor",
			name: "web1",
			handle: "web1",
		});
		const pwn1 = store.createMember({
			engineId: engine.id,
			hiveId: pwn.id,
			role: "executor",
			name: "pwn1",
			handle: "pwn1",
		});
		expect(web1.hiveId).toBe(web.id);
		expect(pwn1.hiveId).toBe(pwn.id);
		expect(() =>
			store.createMember({
				engineId: engine.id,
				hiveId: "hive-other-engine",
				role: "executor",
				name: "ghost",
				handle: "ghost",
			}),
		).toThrow("不存在或不属于当前工程");

		expect(store.listMembersForHive(engine.id, web.id).map((item) => item.name)).toEqual(["coordinator", "web1"]);
		expect(store.listMembersForHive(engine.id, pwn.id).map((item) => item.name)).toEqual(["coordinator", "pwn1"]);
		expect(store.listMembers(engine.id).map((item) => item.name)).toEqual(["coordinator", "web1", "pwn1"]);
	});

	test("hive posts resolve mentions only inside the hive; engine-level posts only wake the coordinator", () => {
		const store = openStore();
		const engine = hiveRun(store);
		const web = store.createHive({ engineId: engine.id, name: "web" });
		const pwn = store.createHive({ engineId: engine.id, name: "pwn" });
		const coordinator = coordinatorOf(store, engine.id);
		const web1 = store.createMember({
			engineId: engine.id,
			hiveId: web.id,
			role: "executor",
			name: "web1",
			handle: "web1",
		});
		const web2 = store.createMember({
			engineId: engine.id,
			hiveId: web.id,
			role: "executor",
			name: "web2",
			handle: "web2",
		});
		const pwn1 = store.createMember({
			engineId: engine.id,
			hiveId: pwn.id,
			role: "executor",
			name: "pwn1",
			handle: "pwn1",
		});

		const global = store.createPostAndDeliveries({
			engineId: engine.id,
			authorMemberId: null,
			authorName: "operator",
			authorRole: "operator",
			kind: "message",
			body: "@all 全局说明",
		});
		expect(global.post.hiveId).toBeNull();
		expect(global.post.mentions).toEqual([{ raw: "@all", kind: "all", target: "all", memberIds: [coordinator.id] }]);
		expect(global.deliveries.map((item) => item.recipientMemberId)).toEqual([coordinator.id]);

		const broadcast = store.createPostAndDeliveries({
			engineId: engine.id,
			hiveId: web.id,
			authorMemberId: web1.id,
			authorName: "web1",
			authorRole: "executor",
			kind: "message",
			body: "@all 本巢广播",
		});
		expect(broadcast.post.hiveId).toBe(web.id);
		expect(broadcast.post.mentions).toEqual([
			{ raw: "@all", kind: "all", target: "all", memberIds: [coordinator.id, web2.id] },
		]);
		expect(broadcast.deliveries.map((item) => item.recipientMemberId).sort()).toEqual(
			[coordinator.id, web2.id].sort(),
		);

		const crossMention = store.createPostAndDeliveries({
			engineId: engine.id,
			hiveId: web.id,
			authorMemberId: coordinator.id,
			authorName: "coordinator",
			authorRole: "coordinator",
			kind: "message",
			body: "请 @pwn1 看一下 web 的问题",
			mentionText: "",
			explicitMentions: ["pwn1"],
			extraRecipientIds: [pwn1.id, web1.id],
		});
		expect(crossMention.post.mentions).toEqual([]);
		expect(crossMention.deliveries.map((item) => item.recipientMemberId)).toEqual([web1.id]);
		expect(store.countPosts(engine.id, web.id)).toBe(2);
		expect(store.countPosts(engine.id, pwn.id)).toBe(0);
		expect(store.countPosts(engine.id, null)).toBe(1);
		expect(store.countPosts(engine.id)).toBe(3);
		expect(store.listPosts(engine.id, { hiveId: web.id }).map((post) => post.id)).toEqual([
			broadcast.post.id,
			crossMention.post.id,
		]);
		expect(store.listPosts(engine.id, { hiveId: null }).map((post) => post.id)).toEqual([global.post.id]);
		expect(store.listPosts(engine.id)).toHaveLength(3);

		const pwnPost = store.createPostAndDeliveries({
			engineId: engine.id,
			hiveId: pwn.id,
			authorMemberId: pwn1.id,
			authorName: "pwn1",
			authorRole: "executor",
			kind: "message",
			body: "@coordinator 拿到 shell",
		});
		expect(pwnPost.deliveries.map((item) => item.recipientMemberId)).toEqual([coordinator.id]);
		expect(pwnPost.post.mentions).toEqual([
			{ raw: "@coordinator", kind: "member", target: "coordinator", memberIds: [coordinator.id] },
		]);
		expect(store.listPosts(engine.id, { hiveId: pwn.id }).map((post) => post.id)).toEqual([pwnPost.post.id]);
	});
});

describe("hive-scoped objects, work records and locks", () => {
	test("objects dedupe per hive and records keep their hive while locks stay engine-wide", () => {
		const store = openStore();
		const engine = hiveRun(store);
		const web = store.createHive({ engineId: engine.id, name: "web" });
		const pwn = store.createHive({ engineId: engine.id, name: "pwn" });
		const web1 = store.createMember({
			engineId: engine.id,
			hiveId: web.id,
			role: "executor",
			name: "web1",
			handle: "web1",
		});
		const webVerifier = store.createMember({
			engineId: engine.id,
			hiveId: web.id,
			role: "verifier",
			name: "web-check",
			handle: "web-check",
		});
		const pwn1 = store.createMember({
			engineId: engine.id,
			hiveId: pwn.id,
			role: "executor",
			name: "pwn1",
			handle: "pwn1",
		});
		const pwnVerifier = store.createMember({
			engineId: engine.id,
			hiveId: pwn.id,
			role: "verifier",
			name: "pwn-check",
			handle: "pwn-check",
		});

		// The same label/ref is two separate objects in two hives.
		const webObject = store.createObject({
			engineId: engine.id,
			hiveId: web.id,
			kind: "host",
			label: "入口",
			ref: "https://example.test/",
			source: "tool",
		});
		const pwnObject = store.createObject({
			engineId: engine.id,
			hiveId: pwn.id,
			kind: "host",
			label: "入口",
			ref: "https://example.test/",
			source: "tool",
		});
		expect(webObject.created).toBe(true);
		expect(pwnObject.created).toBe(true);
		expect(webObject.object.id).not.toBe(pwnObject.object.id);
		expect(webObject.object.hiveId).toBe(web.id);
		const again = store.createObject({
			engineId: engine.id,
			hiveId: web.id,
			kind: "host",
			label: "入口",
			ref: "https://example.test",
			source: "tool",
		});
		expect(again).toMatchObject({ created: false, object: { id: webObject.object.id } });
		expect(store.listObjects(engine.id, { hiveId: web.id }).map((item) => item.id)).toEqual([webObject.object.id]);
		expect(store.listObjects(engine.id, { hiveId: pwn.id }).map((item) => item.id)).toEqual([pwnObject.object.id]);
		expect(store.listObjects(engine.id)).toHaveLength(2);

		// A hive assignment cannot bind the other hive's object.
		expect(() =>
			store.createAssignment({
				engineId: engine.id,
				hiveId: web.id,
				title: "跨巢对象",
				objective: "o",
				target: null,
				objectId: pwnObject.object.id,
				ownerMemberId: web1.id,
				ownerName: web1.name,
				verifierMemberId: webVerifier.id,
				verifierName: webVerifier.name,
			}),
		).toThrow("不属于该蜂巢，禁止跨蜂巢绑定分工");

		const assignment = store.createAssignment({
			engineId: engine.id,
			hiveId: web.id,
			title: "Web 入口排查",
			objective: "o",
			target: "https://example.test",
			objectId: webObject.object.id,
			ownerMemberId: web1.id,
			ownerName: web1.name,
			verifierMemberId: webVerifier.id,
			verifierName: webVerifier.name,
			requiresReview: true,
		});
		expect(assignment.hiveId).toBe(web.id);
		const pwnAssignment = store.createAssignment({
			engineId: engine.id,
			hiveId: pwn.id,
			title: "PWN 排查",
			objective: "o",
			target: "https://example.test",
			objectId: pwnObject.object.id,
			ownerMemberId: pwn1.id,
			ownerName: pwn1.name,
			verifierMemberId: pwnVerifier.id,
			verifierName: pwnVerifier.name,
			requiresReview: true,
		});

		// Cross-hive artifact submission and review are refused.
		expect(() =>
			store.submitArtifact({
				engineId: engine.id,
				assignmentId: pwnAssignment.id,
				authorMemberId: web1.id,
				authorName: web1.name,
				summary: "s",
				conclusion: "c",
			}),
		).toThrow("只有分工负责人 @pwn1 可以提交成果");
		const pwnArtifact = store.submitArtifact({
			engineId: engine.id,
			assignmentId: pwnAssignment.id,
			authorMemberId: pwn1.id,
			authorName: pwn1.name,
			summary: "s",
			conclusion: "c",
		}).artifact;
		expect(pwnArtifact.hiveId).toBe(pwn.id);
		expect(() =>
			store.submitReview({
				engineId: engine.id,
				artifactId: pwnArtifact.id,
				verifierMemberId: webVerifier.id,
				verifierName: webVerifier.name,
				verdict: "approved",
				summary: "ok",
			}),
		).toThrow("复核成员必须属于成果所在蜂巢");
		const review = store.submitReview({
			engineId: engine.id,
			artifactId: pwnArtifact.id,
			verifierMemberId: pwnVerifier.id,
			verifierName: pwnVerifier.name,
			verdict: "approved",
			summary: "ok",
		}).review;
		expect(review.hiveId).toBe(pwn.id);

		const webArtifact = store.submitArtifact({
			engineId: engine.id,
			assignmentId: assignment.id,
			authorMemberId: web1.id,
			authorName: web1.name,
			summary: "s",
			conclusion: "c",
		}).artifact;
		expect(webArtifact.hiveId).toBe(web.id);
		expect(store.listArtifacts(engine.id, { hiveId: web.id }).map((item) => item.id)).toEqual([webArtifact.id]);
		expect(store.listReviews(engine.id, { hiveId: pwn.id }).map((item) => item.id)).toEqual([review.id]);
		expect(store.listReviews(engine.id, { hiveId: web.id })).toEqual([]);
		expect(store.listAssignments(engine.id, { hiveId: pwn.id }).map((item) => item.id)).toEqual([pwnAssignment.id]);

		// Derivation crosses hives: refused.
		expect(() =>
			store.createAssignment({
				engineId: engine.id,
				hiveId: web.id,
				title: "跨巢派生",
				objective: "o",
				target: null,
				ownerMemberId: web1.id,
				ownerName: web1.name,
				sourceArtifactId: pwnArtifact.id,
			}),
		).toThrow("不属于该蜂巢，禁止跨蜂巢派生分工");

		// The lock records its hive, but exclusion still spans the engine.
		const webLock = store.acquireResourceLock({
			engineId: engine.id,
			hiveId: web.id,
			resourceKey: "account:admin",
			ownerMemberId: web1.id,
			ownerName: web1.name,
			assignmentId: assignment.id,
		});
		expect(webLock).toMatchObject({ ok: true, lock: { hiveId: web.id } });
		const pwnLock = store.acquireResourceLock({
			engineId: engine.id,
			hiveId: pwn.id,
			resourceKey: "account:admin",
			ownerMemberId: pwn1.id,
			ownerName: pwn1.name,
			assignmentId: pwnAssignment.id,
		});
		expect(pwnLock).toMatchObject({ ok: false, holder: { ownerMemberId: web1.id } });
		expect(store.listResourceLocks(engine.id, { hiveId: web.id }).map((lock) => lock.resourceKey)).toEqual([
			"account:admin",
		]);
		expect(store.listResourceLocks(engine.id, { hiveId: pwn.id })).toEqual([]);
		expect(() =>
			store.acquireResourceLock({
				engineId: engine.id,
				hiveId: "hive-missing",
				resourceKey: "account:other",
				ownerMemberId: web1.id,
				ownerName: web1.name,
			}),
		).toThrow("蜂巢 hive-missing 不存在或不属于当前工程");
	});
});
