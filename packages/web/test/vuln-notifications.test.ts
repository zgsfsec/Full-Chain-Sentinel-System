import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import type {
	SentinelNotifyChannel,
	SentinelNotifyGroup,
	SentinelNotifyStatus,
	SentinelVulnSeverity,
} from "../src/protocol.ts";
import { VulnReviewer } from "../src/reviewer.ts";
import { SentinelRuntime } from "../src/sentinel-session.ts";
import { writeTestModel } from "./model-fixtures.ts";
import { fixturePoc } from "./vuln-poc-fixture.ts";

let root: string;
let runtime: SentinelRuntime;
let server: Server;
let deliveries: string[];
let statuses: SentinelNotifyStatus[];
const noop = () => {};

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "sentinel-reviewed-notify-"));
	const cwd = join(root, "work");
	mkdirSync(cwd);
	const project = { id: "p1", name: "通知测试", container: "fixture-reviewed-notify", cwd };
	writeFileSync(
		join(root, "projects.json"),
		JSON.stringify({ projects: [{ ...project, workDir: cwd, createdAt: "" }] }),
	);
	writeTestModel(root, { baseUrl: "http://127.0.0.1:9/v1", apiKey: "fixture", modelId: "fixture" }, "reviewer");
	deliveries = [];
	statuses = [];
	server = createServer(async (request, response) => {
		let body = "";
		for await (const chunk of request) body += String(chunk);
		deliveries.push(body);
		response.setHeader("content-type", "application/json");
		response.end(JSON.stringify({ errcode: 0, code: 0 }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("missing test webhook");
	runtime = new SentinelRuntime({
		cwd,
		agentDir: root,
		activeProject: project,
		hooks: {
			onSessionEvent: noop,
			onStateChange: noop,
			onSubagentEvent: noop,
			onNotifyStatus: (status) => statuses.push(status),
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
	runtime.saveNotifyConfig({
		groups: [
			{
				id: "group",
				name: "fixture",
				enabled: true,
				kinds: {
					runs: false,
					vulns: true,
					codeIntel: false,
					goals: false,
					engines: false,
					pocs: false,
					containerSecurity: false,
				},
				vulnSeverities: ["critical", "high", "medium", "low", "info"],
				targets: (["dingtalk", "feishu", "wecom"] as SentinelNotifyChannel[]).map((channel) => ({
					id: channel,
					name: channel,
					channel,
					enabled: true,
					webhook: `http://127.0.0.1:${address.port}/${channel}`,
					secret: "",
					keyword: "",
				})),
			},
		],
		summaryLimit: 2000,
	});
});

afterEach(async () => {
	runtime.dispose();
	await new Promise<void>((resolve) => server.close(() => resolve()));
	rmSync(root, { recursive: true, force: true });
});

test("all channels wait for a successful review and send the final rating at every severity", async () => {
	const store = runtime.vulnerabilityStore();
	for (const [severity, cvss] of [
		["critical", 9.8],
		["high", 8],
		["medium", 5],
		["low", 2],
		["info", 0],
	] as Array<[SentinelVulnSeverity, number]>) {
		const vuln = store.create({
			projectId: "p1",
			projectName: "通知测试",
			source: "主代理",
			title: `最终 ${severity}`,
			severity: "critical",
			cvss: 9.8,
			target: "example.test",
			description: "d",
			packet: "GET /",
			poc: fixturePoc,
		});
		const before = deliveries.length;
		runtime.notifyReviewedVuln(vuln);
		store.markReviewRunning(vuln.id);
		runtime.notifyReviewedVuln(store.get(vuln.id)!);
		store.markReviewFailed(vuln.id, "endpoint unavailable");
		runtime.notifyReviewedVuln(store.get(vuln.id)!);
		expect(deliveries).toHaveLength(before);
		store.requeueReview(vuln.id);
		store.skipReview(vuln.id);
		runtime.notifyReviewedVuln(store.get(vuln.id)!);
		expect(deliveries).toHaveLength(before);
		store.requeueReview(vuln.id, true);
		const final = store.applyReview(vuln.id, {
			severity,
			cvss,
			dubious: false,
			reason: "最终评审",
			model: "fixture",
		})!;
		runtime.notifyReviewedVuln(final);
		runtime.notifyReviewedVuln(final);
		await expect.poll(() => deliveries.length).toBe(before + 3);
		await expect.poll(() => statuses.at(-1)?.deliveries?.length).toBe(3);
		for (const body of deliveries.slice(before)) {
			expect(body).toContain(severity);
			expect(body).toContain(`CVSS ${cvss.toFixed(1)}`);
		}
		expect(statuses.at(-1)?.ok).toBe(true);
	}
});

test("a reviewed finding reaches only the groups that picked its final severity, not the agent's rating", async () => {
	// One group per robot of the fixture, told about different levels.
	const fixture = runtime.getNotifyConfig().groups[0]!;
	const pick = (
		id: string,
		channel: SentinelNotifyChannel,
		vulnSeverities: SentinelVulnSeverity[],
	): SentinelNotifyGroup => ({
		...fixture,
		id,
		name: id,
		vulnSeverities,
		targets: fixture.targets
			.filter((target) => target.channel === channel)
			.map((target) => ({ ...target, id, name: id })),
	});
	runtime.saveNotifyConfig({
		groups: [pick("highs", "dingtalk", ["critical", "high"]), pick("lows", "feishu", ["low", "info"])],
		summaryLimit: 2000,
	});
	const store = runtime.vulnerabilityStore();
	/** The group that should hear about this level; null when the review put it in a gap both groups left. */
	const expectations: Array<[SentinelVulnSeverity, number, string | null]> = [
		["critical", 9.8, "highs"],
		["high", 8, "highs"],
		["medium", 5, null],
		["low", 2, "lows"],
		["info", 0, "lows"],
	];
	for (const [severity, cvss, hears] of expectations) {
		// Submitted as critical every time: the reviewed rating is what the groups are matched against.
		const vuln = store.create({
			projectId: "p1",
			projectName: "通知测试",
			source: "主代理",
			title: `最终 ${severity}`,
			severity: "critical",
			cvss: 9.8,
			target: "example.test",
			description: "d",
			packet: "GET /",
			poc: fixturePoc,
		});
		const before = deliveries.length;
		const final = store.applyReview(vuln.id, {
			severity,
			cvss,
			dubious: false,
			reason: "最终评审",
			model: "fixture",
		})!;
		runtime.notifyReviewedVuln(final);
		if (hears) {
			await expect.poll(() => statuses.at(-1)?.deliveries?.[0]?.groupId).toBe(hears);
			await expect.poll(() => deliveries.length).toBe(before + 1);
			expect(deliveries[before]).toContain(`CVSS ${cvss.toFixed(1)}`);
		}
		// A level nobody picked sends nothing at all. That is checked here, and the next iteration
		// then waits for exactly one more delivery, so a straggler would fail there as well.
		expect(deliveries).toHaveLength(before + (hears ? 1 : 0));
	}
});

test("reviewer callbacks remain silent while running or failed, including failed re-reviews", async () => {
	const store = runtime.vulnerabilityStore();
	const vuln = store.create({
		projectId: "p1",
		projectName: "通知测试",
		source: "主代理",
		title: "异步评审",
		severity: "critical",
		cvss: 9.8,
		target: "example.test",
		description: "d",
		packet: "GET /",
		poc: fixturePoc,
	});
	let release = noop;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	const reviewer = new VulnReviewer(
		store,
		{
			onSettled: (value) => {
				if (value) runtime.notifyReviewedVuln(value);
			},
		},
		root,
	);
	reviewer.call = async () => {
		await held;
		return {
			metrics: { av: "N", ac: "L", pr: "N", ui: "N", s: "U", c: "N", i: "N", a: "N" },
			dubious: false,
			reason: "信息级",
		};
	};
	reviewer.enqueue(vuln.id);
	expect(store.get(vuln.id)?.review.state).toBe("running");
	expect(deliveries).toHaveLength(0);
	release();
	await expect.poll(() => deliveries.length).toBe(3);
	expect(store.get(vuln.id)).toMatchObject({ severity: "info", review: { state: "done" } });
	reviewer.call = async () => {
		throw new Error("review failed");
	};
	reviewer.requeue(vuln.id);
	await expect.poll(() => store.get(vuln.id)?.review.state).toBe("failed");
	expect(deliveries).toHaveLength(3);
});
