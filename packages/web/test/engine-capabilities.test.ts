/**
 * Tool capabilities chosen when an engineering run is created.
 *
 * A member session mounts the Android toolset, the iOS toolset and the credential
 * tools only when its run was created with them, and the private local
 * blackboard unless its run turned `localBoard` off. The switches are fixed for
 * the run: a row written before they existed reads the three toolsets off and
 * localBoard on, a value that is not a boolean is refused at creation, and a
 * doctrine may suggest the defaults a new run starts with.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSessionEvent, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test, vi } from "vitest";
import { ASSET_TOOL_NAME_LIST } from "../src/asset-tool.ts";
import { CAPTURE_TOOL_NAMES, DROID_CAPTURE_TOOL_NAMES, HTTP_EVIDENCE_TOOL_NAMES } from "../src/capture-tool.ts";
import { CREDENTIAL_TOOL_NAMES } from "../src/credential-tool.ts";
import { listDoctrines, saveDoctrine } from "../src/doctrines.ts";
import { DROID_TOOL_NAMES } from "../src/droid-tool.ts";
import { type EngineHooks, EngineManager, type RuntimeAcquireMemberSession } from "../src/engine.ts";
import { EngineStore, normalizeCapabilities } from "../src/engine-store.ts";
import { IOS_TOOL_NAMES } from "../src/ios-tool.ts";
import type {
	SentinelEngine,
	SentinelEngineCapabilities,
	SentinelEngineCreateInput,
	SentinelEngineLimits,
	SentinelProjectInfo,
} from "../src/protocol.ts";
import { type MemberSessionOptions, SentinelRuntime } from "../src/sentinel-session.ts";
import { openSqliteDatabase } from "../src/sqlite.ts";
import type { SwarmMemberSession } from "../src/swarm-member-runner.ts";
import { WEBSEARCH_TOOL_NAMES } from "../src/websearch-tool.ts";
import { writeTestModel } from "./model-fixtures.ts";

const limits: SentinelEngineLimits = {
	concurrency: 1,
	roundLimit: 3,
	tokenLimit: null,
	timeLimitMin: null,
	maxRetries: 0,
};
const ALL_OFF: SentinelEngineCapabilities = {
	droid: false,
	ios: false,
	credentials: false,
	localBoard: true,
	hives: false,
};
const cleanups: (() => void)[] = [];

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

// ---------------------------------------------------------------------------
// Storage

test("capabilities round-trip through the store; omitted toolsets are off while localBoard defaults on", () => {
	const dir = tempDir("sentinel-capabilities-store-");
	const store = new EngineStore(join(dir, "engines.db"));
	cleanups.push(() => store.close());
	const base = {
		projectId: "p1",
		projectName: "P",
		targets: [{ target: "t" }],
		doctrines: [] as string[],
		limits,
		gateMode: "auto" as const,
	};

	const on = store.createEngine({
		...base,
		name: "开了两项",
		capabilities: { droid: true, ios: false, credentials: true, localBoard: true, hives: false },
	});
	expect(store.getEngine(on.id)?.capabilities).toEqual({
		droid: true,
		ios: false,
		credentials: true,
		localBoard: true,
		hives: false,
	});

	const off = store.createEngine({ ...base, name: "什么都没开" });
	expect(store.getEngine(off.id)?.capabilities).toEqual(ALL_OFF);

	vi.stubEnv("SENTINEL_SWARM_LOCAL_BOARD", "off");
	const envOff = store.createEngine({ ...base, name: "环境关闭小黑板" });
	expect(store.getEngine(envOff.id)?.capabilities).toEqual({ ...ALL_OFF, localBoard: false });
	const explicitOn = store.createEngine({
		...base,
		name: "显式开启小黑板",
		capabilities: { droid: false, ios: false, credentials: false, localBoard: true, hives: false },
	});
	expect(store.getEngine(explicitOn.id)?.capabilities).toEqual(ALL_OFF);
});

test("a database written before capabilities existed reads toolsets off and localBoard on", () => {
	const dir = tempDir("sentinel-capabilities-legacy-");
	const path = join(dir, "legacy.db");
	const legacy = openSqliteDatabase(path);
	legacy.exec(`CREATE TABLE engines (
		id TEXT PRIMARY KEY,
		project_id TEXT NOT NULL,
		project_name TEXT NOT NULL,
		name TEXT NOT NULL,
		status TEXT NOT NULL,
		pause_note TEXT,
		targets TEXT NOT NULL,
		doctrines TEXT NOT NULL,
		limits TEXT NOT NULL,
		gate_mode TEXT NOT NULL DEFAULT 'auto',
		created_at INTEGER NOT NULL,
		ended_at INTEGER,
		report TEXT
	)`);
	legacy
		.prepare(
			"INSERT INTO engines (id, project_id, project_name, name, status, targets, doctrines, limits, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
		)
		.run("engine-legacy", "p1", "旧项目", "旧工程", "paused", '[{"target":"t"}]', "[]", JSON.stringify(limits), 1);
	legacy.close();

	const migrated = new EngineStore(path);
	cleanups.push(() => migrated.close());
	// No device toolset and no credential tools is how every earlier run behaved.
	expect(migrated.getEngine("engine-legacy")?.capabilities).toEqual(ALL_OFF);
	expect(migrated.getEngine("engine-legacy")?.goal).toBeNull();
});

test("an engine row whose stored capabilities predate localBoard reads localBoard on", () => {
	const dir = tempDir("sentinel-capabilities-legacy-local-board-");
	const path = join(dir, "engines.db");
	const store = new EngineStore(path);
	const created = store.createEngine({
		projectId: "p1",
		projectName: "P",
		name: "旧行",
		targets: [{ target: "t" }],
		doctrines: [],
		limits,
		gateMode: "auto",
		capabilities: { droid: true, ios: false, credentials: true, localBoard: false, hives: false },
	});
	store.close();

	const raw = openSqliteDatabase(path);
	raw.prepare("UPDATE engines SET capabilities = ? WHERE id = ?").run(
		JSON.stringify({ droid: true, ios: false, credentials: true }),
		created.id,
	);
	raw.close();

	const reopened = new EngineStore(path);
	cleanups.push(() => reopened.close());
	vi.stubEnv("SENTINEL_SWARM_LOCAL_BOARD", "0");
	expect(reopened.getEngine(created.id)?.capabilities).toEqual({
		droid: true,
		ios: false,
		credentials: true,
		localBoard: true,
		hives: false,
	});
});

test("only a real boolean true turns a switch on", () => {
	const junk = {
		droid: "true",
		ios: 1,
		credentials: true,
		localBoard: "off",
	} as unknown as Partial<SentinelEngineCapabilities>;
	expect(normalizeCapabilities(junk)).toEqual({
		droid: false,
		ios: false,
		credentials: true,
		localBoard: true,
		hives: false,
	});
	expect(normalizeCapabilities(junk, { localBoardDefault: false })).toEqual({
		droid: false,
		ios: false,
		credentials: true,
		localBoard: false,
		hives: false,
	});
	expect(normalizeCapabilities({ localBoard: false })).toEqual({
		droid: false,
		ios: false,
		credentials: false,
		localBoard: false,
		hives: false,
	});
	expect(normalizeCapabilities(null)).toEqual(ALL_OFF);
	expect(normalizeCapabilities(undefined)).toEqual(ALL_OFF);
});

// ---------------------------------------------------------------------------
// Creation

const START = Date.now() + 60_000;

function project(dir: string): SentinelProjectInfo {
	return { id: "p-capabilities", name: "能力项目", cwd: dir };
}

function createInput(capabilities?: SentinelEngineCreateInput["capabilities"]): SentinelEngineCreateInput {
	return {
		name: "带能力的工程",
		targets: "10.0.0.1",
		reportTemplateId: "builtin-pentest",
		doctrines: ["attack-defense-web"],
		presetIds: [],
		presetOptional: true,
		limits,
		gateMode: "auto",
		// Scheduled, so no coordinator and no environment check are needed here.
		schedule: { timezone: "Asia/Shanghai", startAt: START + 60_000 },
		capabilities,
	};
}

function manager(dir: string): EngineManager {
	const hooks: EngineHooks = {
		onChange: () => {},
		onCoordinatorEvent: () => {},
		onMemberEvent: () => {},
		onPost: () => {},
	};
	return new EngineManager(dir, hooks, async () => {
		throw new Error("no session expected");
	});
}

test("a run keeps the capabilities it was created with, and a non-boolean switch is refused", async () => {
	const dir = tempDir("sentinel-capabilities-create-");
	const engines = manager(dir);
	cleanups.push(() => engines.dispose());

	const engine = await engines.createEngine(project(dir), createInput({ droid: true, ios: true, credentials: false }));
	expect(engines.getEngine(engine.id)?.capabilities).toEqual({
		droid: true,
		ios: true,
		credentials: false,
		localBoard: true,
		hives: false,
	});

	const plain = await engines.createEngine(project(dir), createInput());
	expect(engines.getEngine(plain.id)?.capabilities).toEqual(ALL_OFF);

	// A switch that is not a boolean is a malformed producer input, not "off".
	const malformed = { droid: "yes" } as unknown as SentinelEngineCreateInput["capabilities"];
	await expect(engines.createEngine(project(dir), createInput(malformed))).rejects.toThrow("工程能力开关格式错误");
	const malformedLocalBoard = { localBoard: "off" } as unknown as SentinelEngineCreateInput["capabilities"];
	await expect(engines.createEngine(project(dir), createInput(malformedLocalBoard))).rejects.toThrow(
		"工程能力开关格式错误",
	);
	expect(engines.listEngines()).toHaveLength(2);
});

test("localBoard can be turned off explicitly and honors the creation-time env fallback", async () => {
	const dir = tempDir("sentinel-capabilities-local-board-create-");
	const engines = manager(dir);
	cleanups.push(() => engines.dispose());

	const explicitOff = await engines.createEngine(project(dir), createInput({ localBoard: false }));
	expect(engines.getEngine(explicitOff.id)?.capabilities).toEqual({ ...ALL_OFF, localBoard: false });

	vi.stubEnv("SENTINEL_SWARM_LOCAL_BOARD", "off");
	const envOff = await engines.createEngine(project(dir), createInput());
	expect(engines.getEngine(envOff.id)?.capabilities).toEqual({ ...ALL_OFF, localBoard: false });

	// An explicit boolean wins over the env fallback.
	const explicitOn = await engines.createEngine(project(dir), createInput({ localBoard: true }));
	expect(engines.getEngine(explicitOn.id)?.capabilities).toEqual(ALL_OFF);

	vi.stubEnv("SENTINEL_SWARM_LOCAL_BOARD", "true");
	const envOn = await engines.createEngine(project(dir), createInput());
	expect(engines.getEngine(envOn.id)?.capabilities).toEqual(ALL_OFF);

	// Existing engines are never retroactively flipped by changing the env.
	vi.stubEnv("SENTINEL_SWARM_LOCAL_BOARD", "0");
	expect(engines.getEngine(envOn.id)?.capabilities.localBoard).toBe(true);
	expect(engines.getEngine(explicitOn.id)?.capabilities.localBoard).toBe(true);
	expect(engines.getEngine(explicitOff.id)?.capabilities.localBoard).toBe(false);
	expect(engines.getEngine(envOff.id)?.capabilities.localBoard).toBe(false);
});

// ---------------------------------------------------------------------------
// The member session

interface LiveEntry {
	engine: SentinelEngine;
}

/** Exercise the real scheduler and store without a provider. */
interface ManagerInternals {
	store: EngineStore;
	live: Map<string, LiveEntry>;
	schedule(): void;
}

function fakeSession() {
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	const emit = (event: AgentSessionEvent) => {
		for (const listener of listeners) listener(event);
	};
	const session: SwarmMemberSession = {
		isStreaming: false,
		isIdle: true,
		messages: [],
		prompt: vi.fn(async () => {
			session.isStreaming = true;
			session.isIdle = false;
		}),
		abort: vi.fn(async () => {
			session.isStreaming = false;
			session.isIdle = true;
			emit({ type: "agent_settled", aborted: true });
		}),
		subscribe: (listener) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		getSessionStats: () => ({ tokens: { input: 1, output: 2, total: 3 } }),
	};
	const sessionManager = { getSessionId: () => "fake-session" } as unknown as SessionManager;
	return { session, manager: sessionManager, release: vi.fn() };
}

test("a member is woken with the capabilities and the gate its run was created with", async () => {
	const dir = tempDir("sentinel-capabilities-member-");
	writeFileSync(
		join(dir, "projects.json"),
		JSON.stringify({
			projects: [{ id: "p1", name: "Test", container: "fake-container", workDir: dir, createdAt: "" }],
		}),
	);
	const seed = new EngineStore(join(dir, "engines.db"));
	const engine = seed.createEngine({
		projectId: "p1",
		projectName: "Test",
		name: "Capabilities",
		targets: [{ target: "example.test" }],
		doctrines: [],
		gateMode: "auto",
		limits,
		capabilities: { droid: true, ios: false, credentials: true, localBoard: true, hives: false },
	});
	seed.close();

	const fake = fakeSession();
	const acquire = vi.fn<RuntimeAcquireMemberSession>().mockResolvedValue(fake);
	const hooks: EngineHooks = {
		onChange: vi.fn(),
		onCoordinatorEvent: vi.fn(),
		onMemberEvent: vi.fn(),
		onPost: vi.fn(),
	};
	const engines = new EngineManager(dir, hooks, acquire);
	cleanups.push(() => engines.dispose());
	const internals = engines as unknown as ManagerInternals;
	const entry = internals.live.get(engine.id);
	if (!entry) throw new Error("Missing live engine");
	const recon = internals.store.createMember({
		engineId: engine.id,
		role: "executor",
		name: "recon",
		handle: "recon",
	});
	internals.store.createPostAndDeliveries({
		engineId: engine.id,
		authorMemberId: null,
		authorName: "operator",
		authorRole: "operator",
		kind: "message",
		body: "@recon 开始。",
	});
	// The manager brings a stored run back paused. Mark it running, as a resume
	// would, without opening a coordinator: only the member's wake is under test.
	internals.store.setEngineStatus(engine.id, "running", null, null);
	entry.engine = internals.store.getEngine(engine.id) ?? engine;
	internals.schedule();

	await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce());
	expect(acquire.mock.calls[0]?.[0]).toMatchObject({
		capabilities: { droid: true, ios: false, credentials: true, localBoard: true, hives: false },
		gateMode: "auto",
		engineId: engine.id,
		memberId: recon.id,
		memberRole: "executor",
	});
});

function setupRuntime(): { runtime: SentinelRuntime; options: MemberSessionOptions } {
	const dir = tempDir("sentinel-capabilities-session-");
	const cwd = join(dir, "work");
	mkdirSync(cwd);
	writeTestModel(dir, { baseUrl: "http://127.0.0.1:1/v1", apiKey: "test", modelId: "test" });
	const runtime = new SentinelRuntime({
		cwd,
		agentDir: dir,
		activeProject: { id: "p1", name: "Project", container: "test", cwd },
		hooks: {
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
		},
	});
	cleanups.push(() => runtime.dispose());
	return {
		runtime,
		options: {
			project: { id: "p1", name: "Project", container: "test", cwd },
			appendPrompt: "Member capabilities test role.",
			presetId: null,
			taskTitle: "@recon",
			engineId: "e1",
			memberId: "recon",
			memberRole: "executor",
			gateMode: "auto",
			memberSessionId: null,
			reopen: false,
			memberTools: [],
			onFinding: () => {},
		},
	};
}

test("a member session mounts only the toolsets its run's capabilities allow, and never spawns sub-agents", async () => {
	const { runtime, options } = setupRuntime();
	const mount = (names: readonly string[], active: string[]) => names.filter((name) => active.includes(name));

	const plain = await runtime.acquireMemberSession(options);
	const plainTools = plain.session.getActiveToolNames();
	expect(mount(DROID_TOOL_NAMES, plainTools)).toEqual([]);
	expect(mount(IOS_TOOL_NAMES, plainTools)).toEqual([]);
	expect(mount(CREDENTIAL_TOOL_NAMES, plainTools)).toEqual([]);
	// Capture tooling follows the mobile toolsets: a plain worker has neither
	// device tcpdump nor the HTTP evidence store mounted.
	expect(mount(CAPTURE_TOOL_NAMES, plainTools)).toEqual([]);
	expect(plain.session.getAllTools().map((tool) => tool.name)).not.toContain("droid_capture_start");
	// Members work under their own name; a sub-agent would be an unnamed, unsupervised worker.
	expect(plainTools).not.toContain("spawn_agent");
	plain.release();

	const vault = await runtime.acquireMemberSession({
		...options,
		memberId: "recon-vault",
		capabilities: { droid: false, ios: false, credentials: true, localBoard: true, hives: false },
	});
	expect(vault.session.getActiveToolNames()).toEqual(expect.arrayContaining([...CREDENTIAL_TOOL_NAMES]));
	expect(mount(DROID_TOOL_NAMES, vault.session.getActiveToolNames())).toEqual([]);
	expect(mount(IOS_TOOL_NAMES, vault.session.getActiveToolNames())).toEqual([]);
	expect(mount(CAPTURE_TOOL_NAMES, vault.session.getActiveToolNames())).toEqual([]);
	vault.release();

	const android = await runtime.acquireMemberSession({
		...options,
		memberId: "recon-android",
		capabilities: { droid: true, ios: false, credentials: false, localBoard: true, hives: false },
	});
	const androidTools = android.session.getActiveToolNames();
	expect(androidTools).toEqual(expect.arrayContaining([...DROID_CAPTURE_TOOL_NAMES, ...HTTP_EVIDENCE_TOOL_NAMES]));
	expect(androidTools).not.toContain("ios_capture_start");
	android.release();

	const ios = await runtime.acquireMemberSession({
		...options,
		memberId: "recon-ios",
		capabilities: { droid: false, ios: true, credentials: false, localBoard: true, hives: false },
	});
	const ioTools = ios.session.getActiveToolNames();
	expect(ioTools).toEqual(expect.arrayContaining([...HTTP_EVIDENCE_TOOL_NAMES, "ios_capture_start"]));
	expect(ioTools).not.toContain("droid_capture_start");
	ios.release();

	const mobile = await runtime.acquireMemberSession({
		...options,
		memberId: "recon-mobile",
		capabilities: { droid: true, ios: true, credentials: false, localBoard: true, hives: false },
	});
	const mobileTools = mobile.session.getActiveToolNames();
	expect(mobileTools).toEqual(expect.arrayContaining([...DROID_TOOL_NAMES, ...IOS_TOOL_NAMES]));
	expect(mount(CREDENTIAL_TOOL_NAMES, mobileTools)).toEqual([]);
	expect(mobileTools).toEqual(expect.arrayContaining([...DROID_CAPTURE_TOOL_NAMES, ...HTTP_EVIDENCE_TOOL_NAMES]));
	mobile.release();
});

// Regression test for #20: engineering workers need droid_capture_* when the
// run has the Android capability.
test("a member session mounts capture tools only when its run has a mobile capability", async () => {
	const { runtime, options } = setupRuntime();
	const mount = (names: readonly string[], active: string[]) => names.filter((name) => active.includes(name));

	const plain = await runtime.acquireMemberSession(options);
	expect(mount(CAPTURE_TOOL_NAMES, plain.session.getActiveToolNames())).toEqual([]);
	expect(plain.session.getAllTools().map((tool) => tool.name)).not.toContain("droid_capture_start");
	plain.release();

	const android = await runtime.acquireMemberSession({
		...options,
		memberId: "recon-android",
		capabilities: { droid: true, ios: false, credentials: false, localBoard: true, hives: false },
	});
	const androidTools = android.session.getActiveToolNames();
	expect(androidTools).toEqual(expect.arrayContaining([...DROID_CAPTURE_TOOL_NAMES, ...HTTP_EVIDENCE_TOOL_NAMES]));
	expect(androidTools).not.toContain("ios_capture_start");
	android.release();

	const ios = await runtime.acquireMemberSession({
		...options,
		memberId: "recon-ios",
		capabilities: { droid: false, ios: true, credentials: false, localBoard: true, hives: false },
	});
	const ioTools = ios.session.getActiveToolNames();
	expect(ioTools).toEqual(expect.arrayContaining([...HTTP_EVIDENCE_TOOL_NAMES, "ios_capture_start"]));
	expect(ioTools).not.toContain("droid_capture_start");
	ios.release();
});

// ---------------------------------------------------------------------------
// Doctrines: the hints and the defaults a new run starts with

test("every built-in doctrine carries both hints, and only the web playbook suggests a capability", () => {
	const dir = tempDir("sentinel-capabilities-doctrines-");
	const builtins = listDoctrines(dir).filter((doctrine) => doctrine.builtin);
	expect(builtins.length).toBeGreaterThan(0);
	for (const doctrine of builtins) {
		expect(doctrine.nameHint?.trim()).toBeTruthy();
		expect(doctrine.targetsHint?.trim()).toBeTruthy();
	}
	expect(builtins.find((doctrine) => doctrine.id === "attack-defense-web")?.defaultCapabilities).toEqual({
		credentials: true,
	});
	for (const doctrine of builtins.filter((item) => item.id !== "attack-defense-web"))
		expect(doctrine.defaultCapabilities).toBeUndefined();
});

test("the impersonation mapping doctrine asks for the organisation's identifiers and names only tools the members hold", () => {
	const doctrine = listDoctrines(tempDir("sentinel-capabilities-impersonation-")).find(
		(item) => item.id === "impersonation-mapping",
	);
	// The wizard's card and the doctrine page show the first line alone, so it says what the run does.
	expect(doctrine?.text.split("\n")[0]).toContain("仿冒");
	// The target list holds what identifies the organisation, not hosts to test.
	expect(doctrine?.targetsHint).toContain("公司全称");
	expect(doctrine?.targetsHint).toContain("官方域名");
	// The coordinator holds none of these; the text has to send it to the members that do.
	const tools = [...ASSET_TOOL_NAME_LIST, ...WEBSEARCH_TOOL_NAMES].sort();
	for (const tool of tools) expect(doctrine?.text).toContain(tool);
	// A name the text invents would send the coordinator looking for a tool that does not exist.
	const named = [...new Set(doctrine?.text.match(/\b[a-z]+_(?:search|extract)\b/g) ?? [])].sort();
	expect(named).toEqual(tools);
});

test("a custom doctrine keeps its hints and defaults, and clearing a hint removes it", () => {
	const dir = tempDir("sentinel-capabilities-custom-");
	const saved = saveDoctrine(dir, {
		name: "内网打点",
		text: "先打点，再横向。",
		nameHint: "如：内网一批 Web 目标",
		targetsHint: "10.0.0.1 这台是 Web 服务器",
		defaultCapabilities: { droid: true },
	});
	expect(saved.error).toBeUndefined();
	const id = saved.doctrine?.id ?? "";
	const stored = listDoctrines(dir).find((doctrine) => doctrine.id === id);
	expect(stored?.nameHint).toBe("如：内网一批 Web 目标");
	expect(stored?.targetsHint).toBe("10.0.0.1 这台是 Web 服务器");
	expect(stored?.defaultCapabilities).toEqual({ droid: true, ios: false, credentials: false, hives: false });

	const cleared = saveDoctrine(dir, {
		id,
		name: "内网打点",
		text: "先打点，再横向。",
		nameHint: "  ",
		targetsHint: "",
		defaultCapabilities: { credentials: true },
	});
	expect(cleared.doctrine?.nameHint).toBeUndefined();
	expect(cleared.doctrine?.targetsHint).toBeUndefined();
	expect(cleared.doctrine?.defaultCapabilities).toEqual({ droid: false, ios: false, credentials: true, hives: false });
	const reread = listDoctrines(dir).find((doctrine) => doctrine.id === id);
	expect(reread?.nameHint).toBeUndefined();
	expect(reread?.targetsHint).toBeUndefined();
	expect(reread?.defaultCapabilities).toEqual({ droid: false, ios: false, credentials: true, hives: false });
});

test("a hand-edited doctrines file keeps only string hints and boolean switches", () => {
	const dir = tempDir("sentinel-capabilities-handwritten-");
	writeFileSync(
		join(dir, "doctrines.json"),
		JSON.stringify({
			doctrines: [
				{
					id: "custom-1",
					name: "手改的思路",
					text: "内容",
					builtin: false,
					nameHint: 42,
					targetsHint: "   ",
					defaultCapabilities: { droid: "yes", ios: true, credentials: null },
				},
			],
		}),
	);
	const custom = listDoctrines(dir).find((doctrine) => doctrine.id === "custom-1");
	expect(custom?.nameHint).toBeUndefined();
	expect(custom?.targetsHint).toBeUndefined();
	expect(custom?.defaultCapabilities).toEqual({ droid: false, ios: true, credentials: false, hives: false });
});
