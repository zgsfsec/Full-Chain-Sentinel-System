/**
 * Runtime manager for the per-project container security watch.
 *
 * Each opted-in project runs one sidecar collector container (`sentinel-watch-<id>`)
 * sharing the host PID namespace with no network, holding only what it needs to read the work
 * container and to end one of its processes (WATCH_PRIVILEGES). This module
 * manages its lifecycle, writes the console's command journal before each exec,
 * polls samples, resolves target scope hostnames, runs the reconciliation engine,
 * stores alerts, dispatches push notifications, and executes control requests
 * (manual scan, extra evidence, verified process kill).
 *
 * It also asks the guard model about what the rules could not explain. Alerts wait in one
 * queue, are judged one at a time, and a hackback verdict raises the alert and may end the
 * process; an inspection screens the whole process tree between findings.
 */
import { createHash, randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	ANSWER_TOKENS,
	askGuard,
	type GuardCaller,
	type GuardModel,
	type GuardQuestion,
	readJsonObject,
	resolveGuardModel,
} from "./container-security-decision.ts";
import {
	corroborated,
	JUDGE_PROMPT,
	type JudgeInput,
	judgeNarrative,
	protectedProcess,
	SCREEN_CHUNK,
	SCREEN_PROMPT,
	SCREEN_THRESHOLD,
	screenEntry,
	screenInput,
	screenScoresFrom,
	unaskedEndpoint,
	verdictFrom,
} from "./container-security-judge.ts";
import {
	type ContainerSample,
	type Decision,
	type Finding,
	type ProcessEvidence,
	type ProcessRecord,
	type ProcessView,
	type ReconcileState,
	type RuleId,
	reconcile,
	type Scope,
	TRUSTED_HOSTS,
} from "./container-security-reconcile.ts";
import { CONTAINER_SECURITY_SENSOR } from "./container-security-sensor.ts";
import {
	CONTAINER_SECURITY_RULES,
	type ContainerSecurityAiAction,
	type ContainerSecurityAiKind,
	type ContainerSecurityAiStatus,
	type ContainerSecurityAiTrigger,
	type ContainerSecurityAiVerdict,
	type ContainerSecurityAlert,
	type ContainerSecurityAlertList,
	type ContainerSecurityConfig,
	type ContainerSecurityControlResult,
	type ContainerSecurityInspection,
	type ContainerSecurityInspectionFinding,
	type ContainerSecurityInspectionList,
	type ContainerSecurityInspectionLogEntry,
	type ContainerSecurityInspectionTrigger,
	type ContainerSecurityJudgeInput,
	type ContainerSecurityJudgeResult,
	type ContainerSecurityProcessItem,
	type ContainerSecurityProcessList,
	type ContainerSecurityProcessSnapshot,
	type ContainerSecuritySensorStatus,
	type ContainerSecurityStatus,
	type ContainerSecurityWatchState,
} from "./container-security-types.ts";
import type { ConsoleExecEvent } from "./docker.ts";
import { containerPrefix, onConsoleExec, runDocker, SENTINEL_IMAGE } from "./docker.ts";
import { withGatewayLock } from "./gateway.ts";

const DEFAULT_CONFIG: ContainerSecurityConfig = {
	enabled: false,
	intervalSeconds: 15,
	slowIntervalSeconds: 600,
	disabledRules: [],
	allowlist: { executables: [], addresses: [], domains: [] },
	scopeAddresses: [],
	aiEnabled: true,
	aiAutoKill: true,
	aiAlertThreshold: 0.4,
	aiKillThreshold: 0.8,
	aiInspectionSeconds: 900,
};

const VALID_RULES = new Set<string>(CONTAINER_SECURITY_RULES);
/**
 * Privileges of the collector container.
 *
 * SYS_PTRACE reads the processes of the work container: without it even a process of the collector's
 * own user is closed. DAC_READ_SEARCH reads the files and processes of other users inside the work
 * container. KILL signals a process of another user there: a process may signal one of its own user only,
 * so an implant started as another user outlived its verdict (seen on the real collector: the root beacon
 * was ended, the one of uid 1000 stayed with "Operation not permitted"). Docker's default AppArmor profile
 * admits only processes of its own label, and the ones `docker exec` starts carry a stacked label (Ubuntu
 * 26.04, Docker 29: `docker-default//&:unconfined`): every console command looked of unknown origin and a
 * beacon's connection was invisible. Unconfined, the collector reads them; where the host has no AppArmor
 * the option is ignored. The collector signals a process only after checking that it belongs to the work
 * container.
 */
const WATCH_PRIVILEGES = [
	"--cap-drop",
	"ALL",
	"--cap-add",
	"SYS_PTRACE",
	"--cap-add",
	"DAC_READ_SEARCH",
	"--cap-add",
	"KILL",
	"--security-opt",
	"no-new-privileges",
	"--security-opt",
	"apparmor=unconfined",
] as const;
/** Identifies the sensor and the privileges it runs with: a sidecar of another hash is replaced. */
const SENSOR_HASH = createHash("sha256")
	.update(CONTAINER_SECURITY_SENSOR)
	.update(WATCH_PRIVILEGES.join(" "))
	.digest("hex");
const MAX_ALERTS = 500;
/** Finished inspections kept per project: about five days at the default interval. */
const MAX_INSPECTIONS = 500;
/** The order the inspection log lists what it judged in full: implants first, then suspects, then the rest. */
const FINDING_RANK: Record<ContainerSecurityAiKind, number> = { hackback: 0, suspicious: 1, benign: 2 };
const MAX_COMMANDS = 2000;
const MAX_CONSOLE_WRITES = 500;
/** Longer than the longest slow interval, so a console write is still on record when the next scan sees the file. */
const CONSOLE_WRITE_TTL_MS = 8 * 24 * 60 * 60_000;
const DNS_TTL_MS = 5 * 60_000;
const DNS_TIMEOUT_MS = 2_000;
const POLL_INTERVAL_MS = 1_500;
const HOST_IN_TEXT = /(?:[a-z0-9-]+\.)+[a-z]{2,}/gi;
/** The same account asked again within this time reuses the answer. */
const VERDICT_TTL_MS = 30 * 60_000;
const VERDICT_CACHE_LIMIT = 500;
/** A model that failed may answer the next call: a quota, a timeout or a busy endpoint. Two minutes, no longer. */
const PAUSE_MS = 2 * 60_000;
const RESUME_CHECK_MS = 60_000;
/** The first inspection waits for the process list to settle; 0 means none is scheduled. */
const INSPECTION_FIRST_DELAY_MS = 30_000;
const INSPECTION_JUDGED_LIMIT = 8;
const OUT_OF_SCOPE_LIMIT = 50;
const CHAIN_LIMIT = 8;
/** At most this many processes are ended for one verdict. */
const KILL_LIMIT = 32;
/** The queue and an inspection may conclude the same thing about one process: it is pushed once in this time. */
const ANNOUNCE_WINDOW_MS = 60_000;
const TARGET_LIMIT = 12;

type ConsoleWriteListener = (projectId: string, containerPath: string) => void;
const consoleWriteListeners = new Set<ConsoleWriteListener>();

/** Notify container security watches when a host-side file tool writes under `/work`. */
export function recordConsoleFileWrite(projectId: string | null | undefined, containerPath: string | undefined): void {
	if (!projectId || !containerPath || !containerPath.startsWith("/work/")) return;
	for (const listener of consoleWriteListeners) {
		try {
			listener(projectId, containerPath);
		} catch {
			// A security-journal subscriber must never break file writes.
		}
	}
}

export class ContainerSecurityError extends Error {
	readonly status: number;

	constructor(message: string, status = 400) {
		super(message);
		this.status = status;
	}
}

export function containerSecurityDir(agentDir: string, projectId: string): string {
	if (!/^[a-zA-Z0-9_-]{1,80}$/.test(projectId)) throw new ContainerSecurityError("项目 ID 无效。");
	return join(agentDir, "container-security", projectId);
}

export function watchContainerName(projectId: string): string {
	return `${containerPrefix()}watch-${projectId}`;
}

export function watchContainerOwner(agentDir: string, projectId: string): string {
	return createHash("sha256")
		.update(resolve(containerSecurityDir(agentDir, projectId)))
		.digest("hex");
}

/** Write JSON through a temporary file. Files the collector reads are world-readable: it is another user on Linux. */
function writeJsonAtomic(path: string, value: unknown, mode = 0o600): void {
	writeFileSync(`${path}.tmp`, JSON.stringify(value), { mode });
	renameSync(`${path}.tmp`, path);
}

function normalizeStringList(value: unknown, label: string, maxItems = 100, maxLength = 256): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > maxItems) {
		throw new ContainerSecurityError(`${label}最多 ${maxItems} 条。`);
	}
	const out: string[] = [];
	const seen = new Set<string>();
	for (const entry of value) {
		if (typeof entry !== "string") throw new ContainerSecurityError(`${label}格式错误。`);
		const trimmed = entry.trim();
		if (!trimmed) continue;
		if (trimmed.length > maxLength || /[\r\n\0]/.test(trimmed)) {
			throw new ContainerSecurityError(`${label}包含无效字符或过长。`);
		}
		if (!seen.has(trimmed)) {
			seen.add(trimmed);
			out.push(trimmed);
		}
	}
	return out;
}

function validateIpOrCidr(value: string): boolean {
	const [address, mask, extra] = value.split("/");
	const family = isIP(address);
	if (!family || address.includes("%") || extra !== undefined) return false;
	if (mask === undefined) return true;
	return /^\d{1,3}$/.test(mask) && Number(mask) <= (family === 4 ? 32 : 128);
}

export function validateContainerSecurityConfig(
	value: unknown,
	base: ContainerSecurityConfig = DEFAULT_CONFIG,
): ContainerSecurityConfig {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new ContainerSecurityError("容器安全监控配置格式错误。");
	}
	const raw = value as Record<string, unknown>;
	const enabled = raw.enabled === undefined ? base.enabled : raw.enabled;
	if (typeof enabled !== "boolean") throw new ContainerSecurityError("监控开关应为布尔值。");

	const intervalSeconds = raw.intervalSeconds === undefined ? base.intervalSeconds : raw.intervalSeconds;
	if (
		typeof intervalSeconds !== "number" ||
		!Number.isInteger(intervalSeconds) ||
		intervalSeconds < 5 ||
		intervalSeconds > 86400
	) {
		throw new ContainerSecurityError("检查间隔应为 5–86400 秒的整数。");
	}

	const slowIntervalSeconds =
		raw.slowIntervalSeconds === undefined ? base.slowIntervalSeconds : raw.slowIntervalSeconds;
	if (
		typeof slowIntervalSeconds !== "number" ||
		!Number.isInteger(slowIntervalSeconds) ||
		slowIntervalSeconds < 30 ||
		slowIntervalSeconds > 604800
	) {
		throw new ContainerSecurityError("文件扫描间隔应为 30–604800 秒的整数。");
	}

	let disabledRules: RuleId[] = [...base.disabledRules];
	if (raw.disabledRules !== undefined) {
		const list = normalizeStringList(raw.disabledRules, "关闭规则列表", CONTAINER_SECURITY_RULES.length, 64);
		for (const item of list) {
			if (!VALID_RULES.has(item)) throw new ContainerSecurityError(`未知规则：${item}`);
		}
		disabledRules = list as RuleId[];
	}

	let allowlist = structuredClone(base.allowlist);
	if (raw.allowlist !== undefined) {
		if (!raw.allowlist || typeof raw.allowlist !== "object" || Array.isArray(raw.allowlist)) {
			throw new ContainerSecurityError("白名单配置格式错误。");
		}
		const rawAllow = raw.allowlist as Record<string, unknown>;
		const executables =
			rawAllow.executables === undefined
				? allowlist.executables
				: normalizeStringList(rawAllow.executables, "可执行文件白名单", 100, 512);
		for (const item of executables) {
			if (!item.startsWith("/")) throw new ContainerSecurityError("可执行文件白名单必须以 / 开头。");
		}
		const addresses =
			rawAllow.addresses === undefined
				? allowlist.addresses
				: normalizeStringList(rawAllow.addresses, "地址白名单", 100, 128);
		for (const item of addresses) {
			if (!validateIpOrCidr(item)) throw new ContainerSecurityError(`地址白名单格式无效：${item}`);
		}
		const domains =
			rawAllow.domains === undefined
				? allowlist.domains
				: normalizeStringList(rawAllow.domains, "域名白名单", 100, 253).map((item) => item.toLowerCase());
		allowlist = { executables, addresses, domains };
	}

	const scopeAddresses =
		raw.scopeAddresses === undefined
			? [...base.scopeAddresses]
			: normalizeStringList(raw.scopeAddresses, "目标范围列表", 100, 253);

	const aiEnabled = raw.aiEnabled === undefined ? base.aiEnabled : raw.aiEnabled;
	if (typeof aiEnabled !== "boolean") throw new ContainerSecurityError("AI 判定开关应为布尔值。");
	const aiAutoKill = raw.aiAutoKill === undefined ? base.aiAutoKill : raw.aiAutoKill;
	if (typeof aiAutoKill !== "boolean") throw new ContainerSecurityError("自动结束进程开关应为布尔值。");
	const aiAlertThreshold = confidence(raw.aiAlertThreshold, base.aiAlertThreshold, "AI 告警阈值");
	const aiKillThreshold = confidence(raw.aiKillThreshold, base.aiKillThreshold, "AI 自动结束阈值");
	if (aiKillThreshold < aiAlertThreshold) throw new ContainerSecurityError("自动结束阈值不能低于 AI 告警阈值。");
	const aiInspectionSeconds =
		raw.aiInspectionSeconds === undefined ? base.aiInspectionSeconds : raw.aiInspectionSeconds;
	if (
		typeof aiInspectionSeconds !== "number" ||
		!Number.isInteger(aiInspectionSeconds) ||
		(aiInspectionSeconds !== 0 && (aiInspectionSeconds < 60 || aiInspectionSeconds > 86400))
	) {
		throw new ContainerSecurityError("AI 巡检间隔应为 0（关闭）或 60–86400 秒的整数。");
	}

	return {
		enabled,
		intervalSeconds,
		slowIntervalSeconds,
		disabledRules,
		allowlist,
		scopeAddresses,
		aiEnabled,
		aiAutoKill,
		aiAlertThreshold,
		aiKillThreshold,
		aiInspectionSeconds,
	};
}

function confidence(value: unknown, fallback: number, label: string): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0.05 || value > 1) {
		throw new ContainerSecurityError(`${label}应为 0.05–1 之间的数。`);
	}
	return value;
}

export function readContainerSecurityConfig(agentDir: string, projectId: string): ContainerSecurityConfig {
	const path = join(containerSecurityDir(agentDir, projectId), "config.json");
	if (!existsSync(path)) return structuredClone(DEFAULT_CONFIG);
	try {
		return validateContainerSecurityConfig(JSON.parse(readFileSync(path, "utf8")));
	} catch {
		return structuredClone(DEFAULT_CONFIG);
	}
}

export function writeContainerSecurityConfig(
	agentDir: string,
	projectId: string,
	config: ContainerSecurityConfig,
): void {
	const dir = containerSecurityDir(agentDir, projectId);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeJsonAtomic(join(dir, "config.json"), config);
}

function readAlertsFile(agentDir: string, projectId: string): ContainerSecurityAlert[] {
	const path = join(containerSecurityDir(agentDir, projectId), "alerts.json");
	if (!existsSync(path)) return [];
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		return Array.isArray(parsed) ? (parsed as ContainerSecurityAlert[]) : [];
	} catch {
		return [];
	}
}

function writeAlertsFile(agentDir: string, projectId: string, alerts: ContainerSecurityAlert[]): void {
	const dir = containerSecurityDir(agentDir, projectId);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeJsonAtomic(join(dir, "alerts.json"), alerts.slice(-MAX_ALERTS));
}

/** The finished inspections of a project, oldest first, as the log file keeps them. */
function readInspectionsFile(agentDir: string, projectId: string): ContainerSecurityInspectionLogEntry[] {
	const path = join(containerSecurityDir(agentDir, projectId), "inspections.json");
	if (!existsSync(path)) return [];
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		return Array.isArray(parsed) ? (parsed as ContainerSecurityInspectionLogEntry[]) : [];
	} catch {
		return [];
	}
}

/** One finished inspection joins the log of its project; the oldest beyond the limit are dropped. */
function appendInspection(agentDir: string, projectId: string, entry: ContainerSecurityInspectionLogEntry): void {
	const dir = containerSecurityDir(agentDir, projectId);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeJsonAtomic(
		join(dir, "inspections.json"),
		[...readInspectionsFile(agentDir, projectId), entry].slice(-MAX_INSPECTIONS),
	);
}

function ensureSensorLayout(
	agentDir: string,
	projectId: string,
	config: ContainerSecurityConfig,
): {
	sensorDir: string;
	dataDir: string;
} {
	const root = containerSecurityDir(agentDir, projectId);
	const sensorDir = join(root, "sensor");
	const dataDir = join(root, "data");
	mkdirSync(sensorDir, { recursive: true, mode: 0o755 });
	// The collector runs as root without CAP_DAC_OVERRIDE. On a Linux engine it is
	// another user for these directories, so each one grants what it does there:
	// it writes its samples into the data directory, and both sides create and
	// remove files in the control directory. The project directory above is 0700,
	// which keeps everyone else out.
	const directories: [string, number][] = [
		["", 0o733],
		["control", 0o777],
		["reference", 0o733],
		[join("reference", "prev"), 0o733],
	];
	for (const [sub, mode] of directories) {
		const path = join(dataDir, sub);
		mkdirSync(path, { recursive: true, mode });
		try {
			chmodSync(path, mode);
		} catch {
			// Some filesystems do not support chmod.
		}
	}
	const sensorPath = join(sensorDir, "sensor.py");
	if (!existsSync(sensorPath) || readFileSync(sensorPath, "utf8") !== CONTAINER_SECURITY_SENSOR) {
		writeFileSync(`${sensorPath}.tmp`, CONTAINER_SECURITY_SENSOR, { mode: 0o644 });
		renameSync(`${sensorPath}.tmp`, sensorPath);
	}
	writeJsonAtomic(
		join(dataDir, "config.json"),
		{
			intervalSeconds: config.intervalSeconds,
			slowIntervalSeconds: config.slowIntervalSeconds,
		},
		0o644,
	);
	return { sensorDir, dataDir };
}

/** Stop or remove a project's watch sidecar, only if owned by this console data dir. */
export async function stopContainerSecurityRuntime(
	agentDir: string,
	projectId: string,
	remove = false,
	docker: typeof runDocker = runDocker,
): Promise<void> {
	const name = watchContainerName(projectId);
	const state = await docker(["inspect", "--format", '{{index .Config.Labels "sentinel.watch.owner"}}', name], {
		timeoutMs: 15000,
	});
	if (state.code !== 0 || state.stdout.trim() !== watchContainerOwner(agentDir, projectId)) return;
	await docker(remove ? ["rm", "-f", name] : ["stop", "--time", "5", name], { timeoutMs: 30000 });
}

/** Ensure a project's watch sidecar matches its current config and work container. */
export async function ensureContainerSecurityRuntime(
	agentDir: string,
	project: { id: string; container: string },
	docker: typeof runDocker = runDocker,
): Promise<{ running: boolean; error?: string }> {
	const config = readContainerSecurityConfig(agentDir, project.id);
	if (!config.enabled) {
		await stopContainerSecurityRuntime(agentDir, project.id, true, docker);
		return { running: false };
	}
	const { sensorDir, dataDir } = ensureSensorLayout(agentDir, project.id, config);
	const work = await docker(["inspect", "--format", "{{.State.Running}}", project.container], {
		timeoutMs: 15000,
	});
	const workIdResult =
		work.code === 0 && work.stdout.trim() === "true"
			? await docker(["inspect", "--format", "{{.Id}}", project.container], { timeoutMs: 15000 })
			: null;
	const workId = workIdResult?.code === 0 ? workIdResult.stdout.trim() : "";
	if (!workId) {
		writeJsonAtomic(join(dataDir, "target.json"), { containerId: "" }, 0o644);
		return { running: false };
	}
	writeJsonAtomic(join(dataDir, "target.json"), { containerId: workId }, 0o644);

	const name = watchContainerName(project.id);
	const owner = watchContainerOwner(agentDir, project.id);
	const sidecar = await docker(
		[
			"inspect",
			"--format",
			'{{.State.Running}} {{index .Config.Labels "sentinel.watch.hash"}} {{index .Config.Labels "sentinel.watch.owner"}}',
			name,
		],
		{ timeoutMs: 15000 },
	);
	if (sidecar.code === 0 && sidecar.stdout.trim() === `true ${SENSOR_HASH} ${owner}`) {
		return { running: true };
	}
	if (sidecar.code === 0) {
		if (!sidecar.stdout.trim().endsWith(` ${owner}`)) {
			return { running: false, error: "容器安全监控容器名被其他实例占用，请检查 Docker。" };
		}
		const removed = await docker(["rm", "-f", name], { timeoutMs: 30000 });
		if (removed.code !== 0) {
			return { running: false, error: `无法更新容器安全监控容器：${removed.stderr.trim().slice(-500)}` };
		}
	}
	const started = await docker(
		[
			"run",
			"-d",
			"--init",
			"--name",
			name,
			"--label",
			`sentinel.watch.owner=${owner}`,
			"--label",
			`sentinel.watch.hash=${SENSOR_HASH}`,
			"--pid",
			"host",
			"--network",
			"none",
			...WATCH_PRIVILEGES,
			"--cgroupns=host",
			"--pids-limit",
			"64",
			"--log-opt",
			"max-size=10m",
			"--log-opt",
			"max-file=2",
			"-v",
			`${sensorDir}:/sensor:ro`,
			"-v",
			`${dataDir}:/data`,
			"--entrypoint",
			"python3",
			SENTINEL_IMAGE,
			"-I",
			"/sensor/sensor.py",
			"--data",
			"/data",
		],
		{ timeoutMs: 60000 },
	);
	if (started.code !== 0) {
		return { running: false, error: `容器安全监控启动失败：${started.stderr.trim().slice(-500)}` };
	}
	return { running: true };
}

/** Extract IP/CIDR or hostname from a target string (IP, CIDR, host, host:port, or URL). */
export function parseScopeEntry(raw: string): { address?: string; host?: string } {
	const trimmed = raw.trim();
	if (!trimmed) return {};
	if (validateIpOrCidr(trimmed)) return { address: trimmed };
	let candidate = trimmed;
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
		try {
			candidate = new URL(candidate).hostname;
		} catch {
			return {};
		}
	} else {
		candidate = candidate.split("/")[0] ?? "";
		if (candidate.startsWith("[")) {
			const end = candidate.indexOf("]");
			if (end > 1) candidate = candidate.slice(1, end);
		} else {
			const colon = candidate.indexOf(":");
			if (colon > 0 && candidate.indexOf(":", colon + 1) === -1) candidate = candidate.slice(0, colon);
		}
	}
	candidate = candidate.trim().replace(/\.$/, "").toLowerCase();
	if (!candidate) return {};
	if (isIP(candidate)) return { address: candidate };
	if (/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(candidate) && candidate.includes(".")) {
		return { host: candidate };
	}
	return {};
}

async function defaultResolveHost(host: string): Promise<string[]> {
	const lookup = dnsLookup(host, { all: true }).then(
		(entries) => entries.map((item) => item.address),
		() => [] as string[],
	);
	const timeout = delay(DNS_TIMEOUT_MS).then(() => [] as string[]);
	return Promise.race([lookup, timeout]);
}

function readSensorStatus(dataDir: string): ContainerSecuritySensorStatus | null {
	const path = join(dataDir, "status.json");
	if (!existsSync(path)) return null;
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<ContainerSecuritySensorStatus>;
		if (typeof raw.state !== "string") return null;
		return {
			state: raw.state,
			at: typeof raw.at === "number" ? raw.at : 0,
			fastTickMs: typeof raw.fastTickMs === "number" ? raw.fastTickMs : 0,
			lastSampleAt: typeof raw.lastSampleAt === "number" ? raw.lastSampleAt : 0,
			nextSampleAt: typeof raw.nextSampleAt === "number" ? raw.nextSampleAt : 0,
			lastTrigger: typeof raw.lastTrigger === "string" ? raw.lastTrigger : null,
			processes: typeof raw.processes === "number" ? raw.processes : 0,
			listing: typeof raw.listing === "string" ? raw.listing : "scan",
			unreadable: typeof raw.unreadable === "number" ? raw.unreadable : 0,
			error: typeof raw.error === "string" ? raw.error : "",
		};
	} catch {
		return null;
	}
}

function toProcessItem(view: ProcessView, verdict?: ContainerSecurityAiVerdict): ContainerSecurityProcessItem {
	const { record, decision } = view;
	return {
		key: view.key,
		hostPid: record.hostPid,
		start: record.start,
		pid: record.pid,
		ppidHost: record.ppidHost,
		comm: record.comm,
		argv: record.argv,
		exe: record.exe,
		exeDeleted: record.exeDeleted,
		cwd: record.cwd,
		uid: record.uid,
		firstSeenAt: record.firstSeenAt,
		state: record.state ?? null,
		sockets: record.sockets ?? [],
		status: decision.status,
		rule: decision.rule,
		root: decision.root,
		source: decision.source,
		originId: decision.originId,
		namedBy: decision.namedBy,
		reasons: decision.reasons,
		...(verdict ? { ai: verdict } : {}),
	};
}

function describeProcess(record: ProcessRecord | undefined, fallback: string): string {
	if (!record) return fallback;
	const text = record.argv.join(" ").trim();
	return (text || record.exe || record.comm || fallback).slice(0, 240);
}

/** Remote ends of the established connections of a process, each listed once. */
function establishedOf(record: ProcessRecord): string[] {
	return [...new Set((record.sockets ?? []).filter((socket) => socket.state === "01").map((socket) => socket.remote))];
}

interface ProjectWatchMemory {
	lastSeq: number;
	lastMtimeMs: number;
	sampledAt: number | null;
	state: ReconcileState | null;
	processes: ProcessView[];
	/** Keys of the processes in the latest sample. */
	alive: Set<string>;
	/** Target addresses and hostnames as they were entered, for the model's account. */
	targets: string[];
	/** The scope of the latest sample: what an address outside of it is judged against. */
	scope: Scope | null;
	listeners: { proto: string; local: string }[];
	evidence: Record<string, ProcessEvidence>;
	/** Endpoints of each live process that the out_of_scope rule judged unasked for. */
	outOfScope: Record<string, string[]>;
	/** The latest verdict on each live process and the account it was given. */
	verdicts: Record<string, { fingerprint: string; verdict: ContainerSecurityAiVerdict }>;
	lastError: string | null;
	commands: Record<string, { command?: string; cwd?: string; endedAt?: number; source?: "terminal" }>;
	commandOrder: string[];
	consoleWrites: { path: string; at: number }[];
	inspection: ContainerSecurityInspection | null;
	/** When the next inspection is due; 0 until the first sample is reconciled. */
	nextInspectionAt: number;
	inspectionRun: Promise<void> | null;
	/** The inspection alert of a process and the account it was raised on. */
	inspectionAlerts: Record<string, { alertId: string; fingerprint: string }>;
	/** Judging a process and acting on the verdict run one at a time per project. */
	judgeLock: Promise<void> | null;
	/** When a hackback verdict on a process was last pushed, by process key. */
	announced: Map<string, number>;
	aiError: string | null;
	aiPausedUntil: number | null;
}

interface JudgmentJob {
	projectId: string;
	alertId: string;
	trigger: ContainerSecurityAiTrigger;
}

/** A verdict as recorded on an alert: the alert, the verdict with what held the response back, and what was done to the process. */
interface RecordedVerdict {
	alertId: string;
	verdict: ContainerSecurityAiVerdict;
	action?: ContainerSecurityAiAction;
}

export interface ContainerSecurityProjectRef {
	id: string;
	name: string;
	container: string;
	workDir: string;
}

export interface ContainerSecurityManagerDeps {
	listProjects(): ContainerSecurityProjectRef[];
	projectTargets?(projectId: string): string[];
	/** Delivers one alert. Resolves to true only when a message reached an enabled channel; only then is the alert marked as notified. */
	notify?(project: ContainerSecurityProjectRef, alert: ContainerSecurityAlert): unknown;
	onAlert?(project: ContainerSecurityProjectRef, alert: ContainerSecurityAlert, sample: ContainerSample): void;
	docker?: typeof runDocker;
	resolveHost?: (host: string) => Promise<string[]>;
	pollIntervalMs?: number;
	/** Asks the guard model. Tests replace it; the real one is the model behind the `guard` role. */
	decide?: GuardCaller;
}

export class ContainerSecurityManager {
	private readonly agentDir: string;
	private readonly deps: ContainerSecurityManagerDeps;
	private readonly docker: typeof runDocker;
	private readonly resolveHost: (host: string) => Promise<string[]>;
	private readonly memory = new Map<string, ProjectWatchMemory>();
	private readonly dnsCache = new Map<string, { addresses: string[]; expiresAt: number }>();
	/** Verdicts by the account they were given: the same situation is not asked twice. */
	private readonly verdictCache = new Map<string, { verdict: ContainerSecurityAiVerdict; at: number }>();
	/** The guard model last used. Another one may answer where it failed, and old verdicts are not its. */
	private guardIdent: string | null = null;
	private readonly unsubscribeExec: () => void;
	private readonly writeListener: ConsoleWriteListener;
	private pollTimer: NodeJS.Timeout | undefined;
	private resumeTimer: NodeJS.Timeout | undefined;
	/** Alerts waiting for the model, oldest first. */
	private judgeQueue: JudgmentJob[] = [];
	private judging = false;
	private polling = false;
	private disposed = false;

	constructor(agentDir: string, deps: ContainerSecurityManagerDeps) {
		this.agentDir = agentDir;
		this.deps = deps;
		this.docker = deps.docker ?? runDocker;
		this.resolveHost = deps.resolveHost ?? defaultResolveHost;
		this.unsubscribeExec = onConsoleExec((record) => this.handleConsoleExec(record));
		this.writeListener = (projectId, containerPath) => this.recordConsoleWrite(projectId, containerPath);
		consoleWriteListeners.add(this.writeListener);
		const interval = deps.pollIntervalMs ?? POLL_INTERVAL_MS;
		if (interval > 0) {
			this.pollTimer = setInterval(() => {
				void this.pollAll();
			}, interval);
			this.pollTimer.unref();
		}
	}

	dispose(): void {
		this.disposed = true;
		this.unsubscribeExec();
		consoleWriteListeners.delete(this.writeListener);
		if (this.pollTimer) {
			clearInterval(this.pollTimer);
			this.pollTimer = undefined;
		}
		if (this.resumeTimer) {
			clearTimeout(this.resumeTimer);
			this.resumeTimer = undefined;
		}
		this.judgeQueue = [];
	}

	private getMemory(projectId: string): ProjectWatchMemory {
		let entry = this.memory.get(projectId);
		if (!entry) {
			entry = {
				lastSeq: 0,
				lastMtimeMs: 0,
				sampledAt: null,
				state: null,
				processes: [],
				alive: new Set(),
				targets: [],
				scope: null,
				listeners: [],
				evidence: {},
				outOfScope: {},
				verdicts: {},
				lastError: null,
				commands: {},
				commandOrder: [],
				consoleWrites: [],
				inspection: null,
				nextInspectionAt: 0,
				inspectionRun: null,
				inspectionAlerts: {},
				judgeLock: null,
				announced: new Map(),
				aiError: null,
				aiPausedUntil: null,
			};
			this.memory.set(projectId, entry);
		}
		return entry;
	}

	/** Forget the sample of a project whose watch went off; its alerts stay. */
	private resetMemory(projectId: string): void {
		const mem = this.getMemory(projectId);
		mem.state = null;
		mem.processes = [];
		mem.alive = new Set();
		mem.targets = [];
		mem.scope = null;
		mem.listeners = [];
		mem.lastSeq = 0;
		mem.lastMtimeMs = 0;
		mem.lastError = null;
		mem.outOfScope = {};
		mem.verdicts = {};
		mem.inspection = null;
		mem.nextInspectionAt = 0;
		mem.inspectionAlerts = {};
		mem.announced = new Map();
		mem.aiError = null;
		mem.aiPausedUntil = null;
		this.judgeQueue = this.judgeQueue.filter((job) => job.projectId !== projectId);
	}

	private projectById(projectId: string): ContainerSecurityProjectRef {
		const project = this.deps.listProjects().find((item) => item.id === projectId);
		if (!project) throw new ContainerSecurityError("项目不存在。", 404);
		return project;
	}

	/** Called synchronously at the start and the end of every work-container `docker exec`. */
	private handleConsoleExec(event: ConsoleExecEvent): void {
		if (this.disposed) return;
		const project = this.deps.listProjects().find((item) => item.container === event.container);
		if (!project) return;
		const mem = this.getMemory(project.id);
		if (event.type === "start") {
			const entry =
				event.kind === "terminal"
					? { source: "terminal" as const }
					: { command: event.command ?? "", ...(event.cwd ? { cwd: event.cwd } : {}) };
			if (!(event.id in mem.commands)) {
				mem.commandOrder.push(event.id);
			}
			mem.commands[event.id] = entry;
			while (mem.commandOrder.length > MAX_COMMANDS) {
				const dropped = mem.commandOrder.shift();
				if (dropped) delete mem.commands[dropped];
			}
		} else {
			const entry = mem.commands[event.id];
			if (!entry || entry.source === "terminal") return;
			entry.endedAt = event.endedAt;
		}
		// Nothing is journaled for a project whose watch is off.
		if (!readContainerSecurityConfig(this.agentDir, project.id).enabled) return;
		const dataDir = join(containerSecurityDir(this.agentDir, project.id), "data");
		mkdirSync(dataDir, { recursive: true, mode: 0o733 });
		try {
			writeJsonAtomic(join(dataDir, "commands.json"), mem.commands, 0o644);
		} catch {
			// Never block container exec if the journal file cannot be updated.
		}
	}

	/** Record a host-side console write to a `/work/...` path so slow scans do not false-alert. */
	recordConsoleWrite(projectId: string, containerPath: string): void {
		if (this.disposed || !containerPath.startsWith("/work/")) return;
		const mem = this.getMemory(projectId);
		const now = Date.now();
		mem.consoleWrites.push({ path: containerPath, at: now });
		// Kept longer than the longest slow interval, since a scan may come a week later.
		const cutoff = now - CONSOLE_WRITE_TTL_MS;
		while (
			mem.consoleWrites.length > MAX_CONSOLE_WRITES ||
			(mem.consoleWrites.length > 0 && (mem.consoleWrites[0]?.at ?? 0) < cutoff)
		) {
			mem.consoleWrites.shift();
		}
	}

	/** Flush any buffered commands into `data/commands.json` when monitoring starts. */
	private flushCommands(projectId: string): void {
		const mem = this.memory.get(projectId);
		if (!mem || mem.commandOrder.length === 0) return;
		const dataDir = join(containerSecurityDir(this.agentDir, projectId), "data");
		if (!existsSync(dataDir)) return;
		try {
			writeJsonAtomic(join(dataDir, "commands.json"), mem.commands, 0o644);
		} catch {
			// Best effort.
		}
	}

	private async lookupCached(host: string): Promise<string[]> {
		const key = host.toLowerCase();
		const now = Date.now();
		const cached = this.dnsCache.get(key);
		if (cached && cached.expiresAt > now) return cached.addresses;
		const addresses = await this.resolveHost(key);
		this.dnsCache.set(key, { addresses, expiresAt: now + DNS_TTL_MS });
		return addresses;
	}

	private async buildScope(
		projectId: string,
		config: ContainerSecurityConfig,
		sample: ContainerSample,
	): Promise<Scope> {
		const addresses = new Set<string>();
		const targetHosts = new Set<string>();
		const resolveNames = new Set<string>();

		const rawTargets = [...config.scopeAddresses, ...(this.deps.projectTargets?.(projectId) ?? [])];
		this.getMemory(projectId).targets = rawTargets.slice(0, TARGET_LIMIT);
		for (const item of rawTargets) {
			const parsed = parseScopeEntry(item);
			if (parsed.address) addresses.add(parsed.address);
			if (parsed.host) targetHosts.add(parsed.host);
		}
		for (const addr of config.allowlist.addresses) addresses.add(addr);

		const hasRemoteSockets = sample.processes.some((record) =>
			(record.sockets ?? []).some((socket) => socket.remote && !socket.remote.startsWith("0.0.0.0:")),
		);
		if (hasRemoteSockets) {
			for (const domain of TRUSTED_HOSTS) resolveNames.add(domain);
			for (const domain of config.allowlist.domains) resolveNames.add(domain);
			for (const record of sample.processes) {
				const typed = record.origin?.typed;
				if (!typed) continue;
				for (const command of typed.commands) {
					for (const word of [command.w, ...command.a]) {
						for (const match of word.matchAll(HOST_IN_TEXT)) {
							resolveNames.add(match[0].toLowerCase());
						}
					}
				}
			}
		}

		const resolved: Record<string, string[]> = {};
		const hostsToLookup = [...new Set([...targetHosts, ...resolveNames])];
		if (hostsToLookup.length > 0) {
			const entries = await Promise.all(
				hostsToLookup.map(async (host) => [host, await this.lookupCached(host)] as const),
			);
			for (const [host, ips] of entries) {
				if (ips.length === 0) continue;
				if (targetHosts.has(host)) {
					for (const ip of ips) addresses.add(ip);
				}
				if (resolveNames.has(host)) {
					resolved[host] = ips;
				}
			}
		}
		return { addresses: [...addresses], resolved };
	}

	/** Poll every enabled project once. Re-entrant calls are coalesced. */
	async pollAll(): Promise<void> {
		if (this.disposed || this.polling) return;
		this.polling = true;
		try {
			for (const project of this.deps.listProjects()) {
				if (this.disposed) break;
				const config = readContainerSecurityConfig(this.agentDir, project.id);
				if (!config.enabled) continue;
				await this.pollProject(project, config);
			}
		} finally {
			this.polling = false;
		}
	}

	/** Read any new sample for one project and run the reconciliation engine. */
	async pollProject(project: ContainerSecurityProjectRef, config?: ContainerSecurityConfig): Promise<boolean> {
		const activeConfig = config ?? readContainerSecurityConfig(this.agentDir, project.id);
		if (!activeConfig.enabled) return false;
		const dataDir = join(containerSecurityDir(this.agentDir, project.id), "data");
		const latestPath = join(dataDir, "latest.json");
		if (!existsSync(latestPath)) return false;

		const mem = this.getMemory(project.id);
		// Another model behind the guard role than the last one used may answer where that one failed, or end a pause.
		if (this.judgeQueue.length > 0 || mem.aiPausedUntil !== null || mem.aiError !== null) this.guard(activeConfig);
		let mtimeMs = 0;
		try {
			mtimeMs = statSync(latestPath).mtimeMs;
		} catch {
			return false;
		}
		if (mtimeMs === mem.lastMtimeMs && mem.lastSeq > 0) return false;

		let sample: ContainerSample;
		try {
			sample = JSON.parse(readFileSync(latestPath, "utf8")) as ContainerSample;
		} catch {
			return false;
		}
		if (typeof sample.seq !== "number" || (sample.seq <= mem.lastSeq && mem.state?.bootId === sample.bootId)) {
			mem.lastMtimeMs = mtimeMs;
			return false;
		}

		const scope = await this.buildScope(project.id, activeConfig, sample);
		const cutoff = Date.now() - CONSOLE_WRITE_TTL_MS;
		const consoleWrites = mem.consoleWrites.filter((item) => item.at >= cutoff);
		const endedCommands = Object.fromEntries(
			Object.entries(mem.commands).flatMap(([id, entry]) =>
				typeof entry.endedAt === "number" ? [[id, entry.endedAt] as const] : [],
			),
		);
		const result = reconcile(sample, mem.state, {
			disabledRules: activeConfig.disabledRules,
			allowlist: activeConfig.allowlist,
			scope,
			consoleWrites,
			endedCommands,
		});

		mem.lastSeq = sample.seq;
		mem.lastMtimeMs = mtimeMs;
		mem.sampledAt = sample.sampledAt;
		mem.state = result.state;
		mem.processes = result.processes;
		mem.alive = new Set(result.state.alive);
		mem.listeners = sample.listeners ?? [];
		mem.scope = scope;
		mem.lastError = null;

		const keyByHostPid = new Map<string, string>();
		for (const view of result.processes) keyByHostPid.set(String(view.record.hostPid), view.key);
		for (const [pidText, ev] of Object.entries(sample.evidence ?? {})) {
			const key = keyByHostPid.get(pidText) ?? pidText;
			mem.evidence[key] = ev;
		}
		// Trim what is kept per process to the processes still on record, so memory stays bounded.
		for (const key of Object.keys(mem.evidence)) {
			if (!result.state.known[key]) delete mem.evidence[key];
		}
		for (const key of Object.keys(mem.outOfScope)) {
			if (!result.state.known[key]) delete mem.outOfScope[key];
		}
		for (const key of Object.keys(mem.verdicts)) {
			if (!mem.alive.has(key)) delete mem.verdicts[key];
		}
		for (const [key, at] of mem.announced) {
			if (Date.now() - at > ANNOUNCE_WINDOW_MS) mem.announced.delete(key);
		}
		// What the rule judges once per endpoint adds up to the addresses of a process nobody asked for.
		for (const finding of result.findings) {
			if (finding.rule !== "out_of_scope") continue;
			mem.outOfScope[finding.subject] = [
				...new Set([...(mem.outOfScope[finding.subject] ?? []), ...finding.connections]),
			].slice(-OUT_OF_SCOPE_LIMIT);
		}

		const created: ContainerSecurityAlert[] = [];
		if (result.findings.length > 0) {
			const alerts = readAlertsFile(this.agentDir, project.id);
			for (const finding of result.findings) {
				const alert = this.buildAlert(project.id, finding, result.state, mem.alive, mem.evidence);
				// A finding about a command names the exec id; the operator reads the text the console ran.
				const typed = finding.subject.startsWith("command ")
					? mem.commands[finding.subject.slice("command ".length)]
					: undefined;
				if (typed?.command) {
					alert.subjectText = typed.command.slice(0, 240);
					for (const reason of alert.reasons) {
						if (reason.code === "command_ended") reason.detail = typed.command.slice(0, 500);
					}
				}
				alerts.push(alert);
				created.push(alert);
			}
			writeAlertsFile(this.agentDir, project.id, alerts);
			for (const alert of created) {
				if (alert.push) this.push(project, alert);
				this.deps.onAlert?.(project, alert, sample);
			}
		}
		// Every alert about processes goes to the model. A high one is already on its way to the operator.
		if (this.guard(activeConfig)) {
			for (const alert of created) {
				if (alert.processes.length > 0) {
					this.judgeQueue.push({
						projectId: project.id,
						alertId: alert.id,
						trigger: alert.push ? "alert" : "finding",
					});
				}
			}
			if (this.judgeQueue.length > 0) void this.drainJudgments();
			if (mem.nextInspectionAt === 0) mem.nextInspectionAt = Date.now() + INSPECTION_FIRST_DELAY_MS;
			this.maybeInspect(project, activeConfig);
		}
		return true;
	}

	/** Deliver one alert; it is marked as notified only when a message reached a channel. */
	private push(project: ContainerSecurityProjectRef, alert: ContainerSecurityAlert): void {
		if (!this.deps.notify) return;
		void Promise.resolve(this.deps.notify(project, alert))
			.then((delivered) => {
				if (delivered === true) this.markNotified(project.id, alert.id);
			})
			.catch((error: unknown) => {
				console.error("[container-security] notify failed:", error);
			});
	}

	private snapshot(key: string, state: ReconcileState, alive: Set<string>): ContainerSecurityProcessSnapshot {
		const record = state.known[key];
		return {
			key,
			hostPid: record?.hostPid ?? 0,
			start: record?.start ?? 0,
			pid: record?.pid ?? 0,
			comm: record?.comm ?? "",
			argv: record?.argv ?? [],
			exe: record?.exe ?? null,
			alive: alive.has(key),
		};
	}

	private buildAlert(
		projectId: string,
		finding: Finding,
		state: ReconcileState,
		alive: Set<string>,
		evidenceMap: Record<string, ProcessEvidence>,
	): ContainerSecurityAlert {
		const subjectRecord = state.known[finding.subject];
		const subjectText = describeProcess(subjectRecord, finding.subject);
		const evidence: Record<string, ProcessEvidence> = {};
		for (const key of finding.processes) {
			if (evidenceMap[key]) evidence[key] = evidenceMap[key];
		}
		return {
			id: randomUUID(),
			projectId,
			rule: finding.rule,
			severity: finding.severity,
			push: finding.push,
			subject: finding.subject,
			subjectText,
			processes: finding.processes.map((key) => this.snapshot(key, state, alive)),
			reasons: finding.reasons,
			connections: finding.connections,
			at: finding.at,
			acknowledged: false,
			acknowledgedAt: null,
			notified: false,
			...(Object.keys(evidence).length > 0 ? { evidence } : {}),
		};
	}

	private markNotified(projectId: string, alertId: string): void {
		const alerts = readAlertsFile(this.agentDir, projectId);
		const target = alerts.find((item) => item.id === alertId);
		if (!target || target.notified) return;
		target.notified = true;
		writeAlertsFile(this.agentDir, projectId, alerts);
	}

	/** Ensure enabled project watches are running (called on startup or project start). */
	async ensureProjectWatch(project: ContainerSecurityProjectRef): Promise<void> {
		const config = readContainerSecurityConfig(this.agentDir, project.id);
		if (!config.enabled) return;
		this.flushCommands(project.id);
		const result = await ensureContainerSecurityRuntime(this.agentDir, project, this.docker);
		const mem = this.getMemory(project.id);
		mem.lastError = result.error ?? null;
	}

	async status(projectId: string): Promise<ContainerSecurityStatus> {
		const project = this.projectById(projectId);
		const config = readContainerSecurityConfig(this.agentDir, project.id);
		await this.pollProject(project, config);
		const mem = this.getMemory(project.id);
		const alerts = readAlertsFile(this.agentDir, project.id);
		const unacknowledgedAlerts = alerts.filter((item) => !item.acknowledged).length;
		const highAlerts = alerts.filter((item) => !item.acknowledged && item.severity === "high").length;
		const ai = this.aiStatus(project.id, config, mem);

		if (!config.enabled) {
			return {
				projectId: project.id,
				config,
				state: "disabled",
				detail: "未开启容器安全监控",
				sensor: null,
				sampledAt: mem.sampledAt,
				processCount: 0,
				unacknowledgedAlerts,
				highAlerts,
				lastError: null,
				ai,
				inspection: null,
				inspectionRunning: mem.inspectionRun !== null,
			};
		}

		const dataDir = join(containerSecurityDir(this.agentDir, project.id), "data");
		const sensor = readSensorStatus(dataDir);
		const work = await this.docker(["inspect", "--format", "{{.State.Running}}", project.container], {
			timeoutMs: 15000,
		});
		if (work.code !== 0 || work.stdout.trim() !== "true") {
			return {
				projectId: project.id,
				config,
				state: "stopped",
				detail: "项目工作容器未运行，启动容器后自动恢复监控",
				sensor,
				sampledAt: mem.sampledAt,
				processCount: 0,
				unacknowledgedAlerts,
				highAlerts,
				lastError: mem.lastError,
				ai,
				inspection: mem.inspection,
				inspectionRunning: mem.inspectionRun !== null,
			};
		}

		const watch = await this.docker(["inspect", "--format", "{{.State.Running}}", watchContainerName(project.id)], {
			timeoutMs: 15000,
		});
		let state: ContainerSecurityWatchState = "running";
		let detail = "容器安全监控运行中";
		if (mem.lastError) {
			state = "error";
			detail = mem.lastError;
		} else if (watch.code !== 0 || watch.stdout.trim() !== "true") {
			state = "error";
			detail = "监控采集容器未运行，请保存配置或重启项目容器";
		} else if (!sensor || sensor.state === "no_target" || mem.sampledAt === null) {
			state = "starting";
			detail = "采集器已启动，正在建立进程基线";
		} else if (sensor.state === "error") {
			state = "error";
			detail = sensor.error || "采集器上报错误";
		} else if (sensor.unreadable > 0) {
			state = "error";
			detail = `采集器没有权限读取 ${sensor.unreadable} 个进程的环境变量，认不出控制台执行过的命令；检查宿主机 Docker 的安全模块设置`;
		}

		return {
			projectId: project.id,
			config,
			state,
			detail,
			sensor,
			sampledAt: mem.sampledAt,
			processCount: mem.processes.length,
			unacknowledgedAlerts,
			highAlerts,
			lastError: mem.lastError ?? (sensor?.error || null),
			ai,
			inspection: mem.inspection,
			inspectionRunning: mem.inspectionRun !== null,
		};
	}

	async saveConfig(projectId: string, raw: unknown): Promise<ContainerSecurityStatus> {
		const project = this.projectById(projectId);
		return withGatewayLock(`${this.agentDir}:${project.id}`, async () => {
			const previous = readContainerSecurityConfig(this.agentDir, project.id);
			const next = validateContainerSecurityConfig(raw, previous);
			writeContainerSecurityConfig(this.agentDir, project.id, next);
			if (!next.enabled) {
				this.resetMemory(project.id);
				await stopContainerSecurityRuntime(this.agentDir, project.id, true, this.docker);
			} else {
				const started = await ensureContainerSecurityRuntime(this.agentDir, project, this.docker);
				this.flushCommands(project.id);
				this.getMemory(project.id).lastError = started.error ?? null;
			}
			return this.status(project.id);
		});
	}

	async listProcesses(projectId: string): Promise<ContainerSecurityProcessList> {
		const project = this.projectById(projectId);
		const config = readContainerSecurityConfig(this.agentDir, project.id);
		await this.pollProject(project, config);
		const mem = this.getMemory(project.id);
		return {
			projectId: project.id,
			sampledAt: mem.sampledAt,
			listeners: mem.listeners,
			processes: mem.processes.map((view) => toProcessItem(view, mem.verdicts[view.key]?.verdict)),
			evidence: mem.evidence,
		};
	}

	async listAlerts(projectId: string): Promise<ContainerSecurityAlertList> {
		const project = this.projectById(projectId);
		const config = readContainerSecurityConfig(this.agentDir, project.id);
		await this.pollProject(project, config);
		const alerts = readAlertsFile(this.agentDir, project.id);
		return {
			projectId: project.id,
			alerts: [...alerts].reverse(),
		};
	}

	/** The finished inspections of a project, newest first. The log stays when the watch is turned off. */
	async listInspections(projectId: string): Promise<ContainerSecurityInspectionList> {
		const project = this.projectById(projectId);
		return {
			projectId: project.id,
			inspections: [...readInspectionsFile(this.agentDir, project.id)].reverse(),
		};
	}

	acknowledgeAlerts(projectId: string, input: { alertId?: string; all?: boolean }): ContainerSecurityAlertList {
		const project = this.projectById(projectId);
		const alerts = readAlertsFile(this.agentDir, project.id);
		const now = Date.now();
		if (input.all === true) {
			for (const alert of alerts) {
				if (!alert.acknowledged) {
					alert.acknowledged = true;
					alert.acknowledgedAt = now;
				}
			}
			writeAlertsFile(this.agentDir, project.id, alerts);
		} else if (typeof input.alertId === "string" && input.alertId.trim()) {
			const target = alerts.find((item) => item.id === input.alertId);
			if (!target) throw new ContainerSecurityError("告警记录不存在。", 404);
			target.acknowledged = true;
			target.acknowledgedAt = now;
			writeAlertsFile(this.agentDir, project.id, alerts);
		} else {
			throw new ContainerSecurityError("请指定要确认的告警 ID 或选择全部确认。");
		}
		return { projectId: project.id, alerts: [...alerts].reverse() };
	}

	// ---- AI judgment ----

	/**
	 * The guard model for a project whose watch and AI are on, or null when none resolves behind the role.
	 * Another model than the last one used may answer where that one failed: the pause ends, old verdicts are not
	 * its, and what waited is asked of it now.
	 */
	private guard(config: ContainerSecurityConfig): GuardModel | null {
		if (!config.enabled || !config.aiEnabled) return null;
		const guard = resolveGuardModel(this.agentDir);
		if (!guard) return null;
		if (this.guardIdent !== guard.ident) {
			this.guardIdent = guard.ident;
			this.verdictCache.clear();
			let paused = false;
			for (const mem of this.memory.values()) {
				paused ||= mem.aiPausedUntil !== null;
				mem.aiPausedUntil = null;
				mem.aiError = null;
			}
			if (paused) void this.drainJudgments();
		}
		return guard;
	}

	/** One question to the guard model, within the deadline. */
	private ask(guard: GuardModel, question: GuardQuestion): Promise<string> {
		return askGuard(this.deps.decide ?? guard.ask, question);
	}

	private aiStatus(
		projectId: string,
		config: ContainerSecurityConfig,
		mem: ProjectWatchMemory,
	): ContainerSecurityAiStatus {
		const guard = resolveGuardModel(this.agentDir);
		return {
			configured: guard !== null,
			enabled: config.enabled && config.aiEnabled,
			model: guard?.label ?? "",
			pending: this.judgeQueue.filter((job) => job.projectId === projectId).length,
			lastError: mem.aiError,
			pausedUntil: mem.aiPausedUntil !== null && mem.aiPausedUntil > Date.now() ? mem.aiPausedUntil : null,
		};
	}

	private alertsOf(projectId: string): ContainerSecurityAlert[] {
		return readAlertsFile(this.agentDir, projectId).reverse();
	}

	/** Ask the model about one alert or one process now. A verdict asked for by hand never ends a process. */
	async judgeNow(
		projectId: string,
		input: Omit<ContainerSecurityJudgeInput, "projectId">,
	): Promise<ContainerSecurityJudgeResult> {
		const project = this.projectById(projectId);
		const config = readContainerSecurityConfig(this.agentDir, project.id);
		if (!config.enabled) throw new ContainerSecurityError("当前项目未开启容器安全监控。", 409);
		const guard = this.guard(config);
		if (!guard) {
			throw new ContainerSecurityError("AI 判定没有启用，或没有给容器守护分配模型。", 409);
		}
		if (typeof input.alertId === "string" && input.alertId) {
			return this.judgeAlert({ projectId: project.id, alertId: input.alertId, trigger: "manual" });
		}
		if (typeof input.hostPid !== "number" || typeof input.start !== "number") {
			throw new ContainerSecurityError("请指定告警 ID 或进程标识。");
		}
		await this.pollProject(project, config);
		const mem = this.getMemory(project.id);
		const key = `${input.hostPid}:${input.start}`;
		const subject = this.judgeInput(key, mem);
		if (!subject) throw new ContainerSecurityError("这个进程已经不在最新采样里。", 404);
		try {
			return await this.judged(project.id, async () => {
				const { fingerprint, verdict } = await this.verdictFor(project, config, guard, subject, "manual", mem);
				// An alert not yet acknowledged for the process carries the verdict; otherwise it gets its own.
				const existing = this.alertOf(project.id, key);
				const recorded = existing
					? await this.respond(project, config, existing, subject, verdict)
					: await this.raiseInspectionAlert(project, config, subject, fingerprint, verdict);
				const shown = recorded?.verdict ?? verdict;
				mem.verdicts[key] = { fingerprint, verdict: shown };
				return { ok: true, key, verdict: shown, alerts: this.alertsOf(project.id) };
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			mem.aiError = message;
			return { ok: false, key, error: message, alerts: this.alertsOf(project.id) };
		}
	}

	/**
	 * Start an inspection of the whole process tree now and answer at once. The inspection asks the model several
	 * times and may take a minute: it runs on its own, `inspectionRunning` says while it does, and the next status
	 * read carries its result.
	 */
	async inspectNow(projectId: string): Promise<ContainerSecurityStatus> {
		const project = this.projectById(projectId);
		const config = readContainerSecurityConfig(this.agentDir, project.id);
		if (!this.guard(config)) {
			throw new ContainerSecurityError("AI 判定没有启用，或没有给容器守护分配模型。", 409);
		}
		await this.pollProject(project, config);
		this.runInspection(project, config, "manual").catch((error: unknown) => {
			console.error("[container-security] inspection failed:", error);
		});
		return this.status(project.id);
	}

	/** Resolves when no judgment or inspection is running, when the queue is paused, or after a bounded wait. */
	async settled(): Promise<void> {
		const deadline = Date.now() + 30_000;
		for (;;) {
			const head = this.judgeQueue[0];
			const paused = head ? (this.getMemory(head.projectId).aiPausedUntil ?? 0) > Date.now() : false;
			if ((!this.judging && !head) || paused || Date.now() > deadline) break;
			await delay(10);
		}
		for (const mem of this.memory.values()) {
			if (mem.inspectionRun) await mem.inspectionRun;
		}
	}

	/** Judge the queued alerts one at a time. A paused project waits at the head of the queue. */
	private async drainJudgments(): Promise<void> {
		if (this.judging || this.disposed) return;
		this.judging = true;
		try {
			while (this.judgeQueue.length > 0 && !this.disposed) {
				const job = this.judgeQueue[0];
				if (!job) break;
				const wait = (this.getMemory(job.projectId).aiPausedUntil ?? 0) - Date.now();
				if (wait > 0) {
					this.scheduleResume(Math.min(wait, RESUME_CHECK_MS));
					break;
				}
				this.judgeQueue.shift();
				try {
					await this.judgeAlert(job);
				} catch (error) {
					console.error("[container-security] judgment failed:", error);
				}
			}
		} finally {
			this.judging = false;
		}
	}

	private scheduleResume(delayMs: number): void {
		if (this.resumeTimer || this.disposed) return;
		this.resumeTimer = setTimeout(() => {
			this.resumeTimer = undefined;
			void this.drainJudgments();
		}, delayMs + 100);
		this.resumeTimer.unref();
	}

	/**
	 * Run one judgment and what follows it alone. The queue and an inspection may both get to the same
	 * process: run at once, each tries to end it, and one records a failure that is only the other's success.
	 */
	private judged<T>(projectId: string, work: () => Promise<T>): Promise<T> {
		const mem = this.getMemory(projectId);
		const run = (mem.judgeLock ?? Promise.resolve()).then(work, work);
		mem.judgeLock = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	/** The alert a verdict on a process belongs to: one not yet acknowledged that names the process. */
	private alertOf(projectId: string, key: string): ContainerSecurityAlert | undefined {
		return readAlertsFile(this.agentDir, projectId).find(
			(alert) => !alert.acknowledged && alert.processes.some((proc) => proc.key === key),
		);
	}

	private async judgeAlert(job: JudgmentJob): Promise<ContainerSecurityJudgeResult> {
		const project = this.projectById(job.projectId);
		const config = readContainerSecurityConfig(this.agentDir, project.id);
		const guard = this.guard(config);
		if (!guard) {
			return {
				ok: false,
				key: null,
				error: "AI 判定没有启用，或没有给容器守护分配模型。",
				alerts: this.alertsOf(project.id),
			};
		}
		const mem = this.getMemory(project.id);
		const alert = readAlertsFile(this.agentDir, project.id).find((item) => item.id === job.alertId);
		if (!alert) return { ok: false, key: null, error: "告警记录不存在。", alerts: this.alertsOf(project.id) };
		// The process the alert is about: its subject when that is a process, else the first one still running.
		const subject = mem.state?.known[alert.subject]
			? alert.subject
			: (alert.processes.find((proc) => mem.alive.has(proc.key)) ?? alert.processes[0])?.key;
		const input = subject ? this.judgeInput(subject, mem) : null;
		if (!input) {
			const error = "这个进程的记录已经不在最新采样里，无法判定。";
			this.saveAlert(project.id, alert.id, { aiError: error });
			return { ok: false, key: null, error, alerts: this.alertsOf(project.id) };
		}
		try {
			return await this.judged(project.id, async () => {
				const { fingerprint, verdict } = await this.verdictFor(project, config, guard, input, job.trigger, mem);
				const recorded = await this.respond(project, config, alert, input, verdict);
				mem.verdicts[input.key] = { fingerprint, verdict: recorded.verdict };
				return { ok: true, key: input.key, verdict: recorded.verdict, alerts: this.alertsOf(project.id) };
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			// A failure by hand is the operator's own to see; it says nothing about the next queued call.
			if (job.trigger !== "manual") this.noteAiFailure(mem, error);
			mem.aiError = message;
			this.saveAlert(project.id, alert.id, { aiError: message });
			return { ok: false, key: input.key, error: message, alerts: this.alertsOf(project.id) };
		}
	}

	/** What the console knows about one process, in the terms the judge asks about. */
	private judgeInput(key: string, mem: ProjectWatchMemory): JudgeInput | null {
		const state = mem.state;
		const view = mem.processes.find((item) => item.key === key);
		const record = state?.known[key] ?? view?.record;
		if (!record) return null;
		const decision: Decision | null = state?.decided[key] ?? view?.decision ?? null;
		const chain: ProcessRecord[] = [];
		const seen = new Set<string>([key]);
		let parent =
			state && record.ppidStart !== null ? state.known[`${record.ppidHost}:${record.ppidStart}`] : undefined;
		while (
			parent &&
			parent.pid !== 1 &&
			!seen.has(`${parent.hostPid}:${parent.start}`) &&
			chain.length < CHAIN_LIMIT
		) {
			chain.unshift(parent);
			seen.add(`${parent.hostPid}:${parent.start}`);
			parent =
				state && parent.ppidStart !== null ? state.known[`${parent.ppidHost}:${parent.ppidStart}`] : undefined;
		}
		let parentGone = false;
		const parentKey = record.ppidStart === null ? null : `${record.ppidHost}:${record.ppidStart}`;
		if (parentKey !== null && parentKey !== key) {
			const parentRecord = state?.known[parentKey];
			parentGone = parentRecord !== undefined && parentRecord.pid !== 1 && !mem.alive.has(parentKey);
		}
		// The console command behind the process is the one it or its nearest ancestor was started by.
		const origin = [record, ...[...chain].reverse()].find((item) => item.origin?.id)?.origin?.id;
		const command = origin ? mem.commands[origin] : undefined;
		// A tree the rules flagged is reported by its root. What the root started, and the addresses those went to,
		// is part of what the root does: the rule itself does not judge a process inside such a tree again.
		const flagged =
			decision?.status === "gray" || decision?.status === "suspicious" || decision?.status === "inherited";
		const started = flagged ? this.descendantsOf(key, mem) : [];
		return {
			key,
			record,
			decision,
			chain,
			related: started.map((item) => ({ command: describeProcess(item, ""), connections: establishedOf(item) })),
			command: command?.command ?? null,
			commandEndedAt: command?.endedAt ?? null,
			parentGone,
			alive: mem.alive.has(key),
			evidence: mem.evidence[key],
			targets: mem.targets,
			outOfScope: [
				...new Set([
					...(mem.outOfScope[key] ?? []),
					...[record, ...started]
						.flatMap(establishedOf)
						.filter((endpoint) => unaskedEndpoint(endpoint, mem.scope)),
				]),
			].slice(-OUT_OF_SCOPE_LIMIT),
		};
	}

	/** Live children of each process on record, by the key of their parent. */
	private childrenOf(mem: ProjectWatchMemory): Map<string, ProcessRecord[]> {
		const children = new Map<string, ProcessRecord[]>();
		if (!mem.state) return children;
		for (const record of Object.values(mem.state.known)) {
			if (record.ppidStart === null) continue;
			const parentKey = `${record.ppidHost}:${record.ppidStart}`;
			children.set(parentKey, [...(children.get(parentKey) ?? []), record]);
		}
		return children;
	}

	/** What a process started, and what that started, that is still running; the nearest first. */
	private descendantsOf(key: string, mem: ProjectWatchMemory, limit = CHAIN_LIMIT): ProcessRecord[] {
		const children = this.childrenOf(mem);
		const out: ProcessRecord[] = [];
		const seen = new Set<string>([key]);
		const queue = [key];
		while (queue.length > 0 && out.length < limit) {
			const current = queue.shift();
			if (current === undefined) break;
			for (const child of children.get(current) ?? []) {
				const childKey = `${child.hostPid}:${child.start}`;
				if (seen.has(childKey) || !mem.alive.has(childKey)) continue;
				seen.add(childKey);
				out.push(child);
				queue.push(childKey);
			}
		}
		return out;
	}

	/**
	 * The verdict on one process: the answer to the same account within half an hour, or one call. A live process
	 * without evidence is asked for it first, so the model reads the script and the memory maps when there are any.
	 */
	private async verdictFor(
		project: ContainerSecurityProjectRef,
		config: ContainerSecurityConfig,
		guard: GuardModel,
		input: JudgeInput,
		trigger: ContainerSecurityAiTrigger,
		mem: ProjectWatchMemory,
	): Promise<{ fingerprint: string; verdict: ContainerSecurityAiVerdict }> {
		if (!input.evidence && input.alive) {
			try {
				await this.requestEvidence(project.id, [{ hostPid: input.record.hostPid, start: input.record.start }]);
			} catch {
				// The judgment goes on with what is already known.
			}
			input = { ...input, evidence: mem.evidence[input.key] };
		}
		const { fingerprint, content } = judgeNarrative(input);
		const cached = trigger === "manual" ? undefined : this.verdictCache.get(fingerprint);
		if (cached && Date.now() - cached.at < VERDICT_TTL_MS) {
			return { fingerprint, verdict: { ...cached.verdict, trigger } };
		}
		const answer = readJsonObject(
			await this.ask(guard, { system: JUDGE_PROMPT, input: content, maxTokens: ANSWER_TOKENS }),
		);
		const verdict = verdictFrom(answer, {
			alertThreshold: config.aiAlertThreshold,
			at: Date.now(),
			trigger,
		});
		this.verdictCache.set(fingerprint, { verdict, at: Date.now() });
		while (this.verdictCache.size > VERDICT_CACHE_LIMIT) {
			const oldest = this.verdictCache.keys().next().value;
			if (oldest === undefined) break;
			this.verdictCache.delete(oldest);
		}
		return { fingerprint, verdict };
	}

	/**
	 * Record a verdict on an alert. A hackback makes the alert high and pushes it, and ends the process when
	 * nothing holds that back. A high alert whose rule went out before the model's word is pushed again with the
	 * hackback verdict, once: it carries the reason and the advice. Returns the verdict as recorded on the alert,
	 * with what held the response back and what was done to the process. `announce` pushes a new alert that
	 * needs no raising.
	 */
	private async respond(
		project: ContainerSecurityProjectRef,
		config: ContainerSecurityConfig,
		alert: ContainerSecurityAlert,
		input: JudgeInput,
		verdict: ContainerSecurityAiVerdict,
		announce = false,
	): Promise<RecordedVerdict> {
		// Read again: another judgment may have acted on the alert while this one waited for its turn.
		const current = readAlertsFile(this.agentDir, project.id).find((item) => item.id === alert.id) ?? alert;
		const mem = this.getMemory(project.id);
		const held = verdict.kind === "hackback" ? this.autoKillHold(config, input, verdict) : undefined;
		const recorded: ContainerSecurityAiVerdict = held === undefined ? verdict : { ...verdict, held };
		let upgraded = false;
		let acted = false;
		const before = current.ai;
		current.aiError = undefined;
		current.ai = recorded;
		if (verdict.kind === "hackback" && current.severity !== "high") {
			current.severity = "high";
			current.push = true;
			upgraded = true;
		}
		if (verdict.kind === "hackback" && held === undefined && !current.aiAction) {
			const action = await this.autoKill(project, input);
			if (action) {
				current.aiAction = action;
				acted = true;
			}
		}
		// Only these fields are written: the operator may have acknowledged the alert while the model was thinking.
		this.saveAlert(project.id, current.id, {
			ai: current.ai,
			aiError: undefined,
			severity: current.severity,
			push: current.push,
			aiAction: current.aiAction,
		});
		// A high alert that went out without the model's word gets it now, once.
		const withAdvice = verdict.kind === "hackback" && current.push && before?.kind !== "hackback";
		if (acted || upgraded || withAdvice || (announce && current.push)) {
			// The queue and an inspection may conclude the same thing about one process: it is pushed once.
			const last = mem.announced.get(input.key);
			if (acted || last === undefined || Date.now() - last > ANNOUNCE_WINDOW_MS) {
				mem.announced.set(input.key, Date.now());
				this.push(project, current);
			}
		}
		return { alertId: current.id, verdict: recorded, ...(current.aiAction ? { action: current.aiAction } : {}) };
	}

	/** Why the console does not end the process itself, or undefined when it does. */
	private autoKillHold(
		config: ContainerSecurityConfig,
		input: JudgeInput,
		verdict: ContainerSecurityAiVerdict,
	): NonNullable<ContainerSecurityAiVerdict["held"]> | undefined {
		if (!config.aiAutoKill) return "disabled";
		if (verdict.score < config.aiKillThreshold) return "below_threshold";
		const reason = protectedProcess(input);
		if (reason) return reason;
		if (!input.alive) return "not_running";
		if (!corroborated(input)) return "uncorroborated";
		return verdict.trigger === "manual" ? "manual" : undefined;
	}

	/**
	 * The process and what it started that is still running. The console's own commands name none of them: the
	 * operator's tools are not touched, whatever runs under them.
	 */
	private killTargets(
		projectId: string,
		subject: JudgeInput,
	): { key: string; hostPid: number; start: number; pid: number }[] {
		const mem = this.getMemory(projectId);
		if (!mem.state || !mem.alive.has(subject.key)) return [];
		const target = (key: string, record: ProcessRecord) => ({
			key,
			hostPid: record.hostPid,
			start: record.start,
			pid: record.pid,
		});
		const targets = [target(subject.key, subject.record)];
		for (const item of this.descendantsOf(subject.key, mem, KILL_LIMIT)) {
			const key = `${item.hostPid}:${item.start}`;
			const input = this.judgeInput(key, mem);
			if (input && protectedProcess(input) === null) targets.push(target(key, item));
		}
		return targets;
	}

	private async autoKill(
		project: ContainerSecurityProjectRef,
		input: JudgeInput,
	): Promise<ContainerSecurityAiAction | null> {
		const targets = this.killTargets(project.id, input);
		if (targets.length === 0) return null;
		const action: ContainerSecurityAiAction = { at: Date.now(), killed: [] };
		const failures: string[] = [];
		for (const item of targets) {
			try {
				const result = await this.killProcess(project.id, {
					hostPid: item.hostPid,
					start: item.start,
					signal: "KILL",
				});
				if (result.ok) action.killed.push(item.pid);
				else failures.push(`pid ${item.pid}：${result.error ?? "采集器没有响应"}`);
			} catch (error) {
				failures.push(`pid ${item.pid}：${error instanceof Error ? error.message : String(error)}`);
			}
		}
		if (failures.length > 0) action.error = failures.join("；").slice(0, 400);
		// The collector samples on its own schedule; ask for the list as it is now.
		void this.triggerScan(project.id).catch(() => undefined);
		return action;
	}

	/** Replace fields of one stored alert. Other fields stay as they are on disk. */
	private saveAlert(projectId: string, alertId: string, patch: Partial<ContainerSecurityAlert>): void {
		const alerts = readAlertsFile(this.agentDir, projectId);
		const target = alerts.find((item) => item.id === alertId);
		if (!target) return;
		Object.assign(target, patch);
		writeAlertsFile(this.agentDir, projectId, alerts);
	}

	/**
	 * What an inspection or a manual analysis makes of a process. One process is reported once: an alert the
	 * rules raised for it, or the inspection's own, carries the verdict as long as the operator has not
	 * acknowledged it; one they have is left alone until the account changes, when a new alert is raised.
	 * Returns the verdict as recorded, or null when nothing was: a benign verdict, or one an acknowledged
	 * alert says already.
	 */
	private async raiseInspectionAlert(
		project: ContainerSecurityProjectRef,
		config: ContainerSecurityConfig,
		input: JudgeInput,
		fingerprint: string,
		verdict: ContainerSecurityAiVerdict,
	): Promise<RecordedVerdict | null> {
		if (verdict.kind === "benign") return null;
		const mem = this.getMemory(project.id);
		const known = mem.inspectionAlerts[input.key];
		const raised = known
			? readAlertsFile(this.agentDir, project.id).find((alert) => alert.id === known.alertId)
			: undefined;
		const open = raised && !raised.acknowledged ? raised : this.alertOf(project.id, input.key);
		if (open) {
			mem.inspectionAlerts[input.key] = { alertId: open.id, fingerprint };
			return this.respond(project, config, open, input, verdict);
		}
		if (raised && known?.fingerprint === fingerprint) return null;
		if (!mem.state) return null;
		const alert: ContainerSecurityAlert = {
			id: randomUUID(),
			projectId: project.id,
			rule: "ai_verdict",
			severity: verdict.kind === "hackback" ? "high" : "medium",
			push: verdict.kind === "hackback",
			subject: input.key,
			subjectText: describeProcess(input.record, input.key),
			processes: [this.snapshot(input.key, mem.state, mem.alive)],
			reasons: [
				{
					code: verdict.kind === "hackback" ? "ai_hackback" : "ai_suspicious",
					detail: `置信度 ${verdict.score.toFixed(2)}`,
				},
			],
			connections: [
				...new Set(
					(input.record.sockets ?? []).filter((socket) => socket.state === "01").map((socket) => socket.remote),
				),
			],
			at: Date.now(),
			acknowledged: false,
			acknowledgedAt: null,
			notified: false,
			...(input.evidence ? { evidence: { [input.key]: input.evidence } } : {}),
		};
		const alerts = readAlertsFile(this.agentDir, project.id);
		alerts.push(alert);
		writeAlertsFile(this.agentDir, project.id, alerts);
		mem.inspectionAlerts[input.key] = { alertId: alert.id, fingerprint };
		return this.respond(project, config, alert, input, verdict, true);
	}

	private runInspection(
		project: ContainerSecurityProjectRef,
		config: ContainerSecurityConfig,
		trigger: ContainerSecurityInspectionTrigger,
	): Promise<void> {
		const mem = this.getMemory(project.id);
		if (mem.inspectionRun) return mem.inspectionRun;
		const run = this.inspect(project, config, trigger).finally(() => {
			mem.inspectionRun = null;
		});
		mem.inspectionRun = run;
		return run;
	}

	private maybeInspect(project: ContainerSecurityProjectRef, config: ContainerSecurityConfig): void {
		const mem = this.getMemory(project.id);
		if (
			config.aiInspectionSeconds <= 0 ||
			mem.nextInspectionAt <= 0 ||
			Date.now() < mem.nextInspectionAt ||
			mem.inspectionRun
		) {
			return;
		}
		void this.runInspection(project, config, "scheduled").catch((error: unknown) => {
			console.error("[container-security] inspection failed:", error);
		});
	}

	/**
	 * One inspection. The collector samples first: a process started since the last sample is otherwise not
	 * in the list, and the inspection reports clean while it runs. Every process of that sample is then
	 * screened, fifty to a call; the ones the screen flags are judged in full, and only those verdicts
	 * raise an alert or end a process. What was judged in full goes into the inspection log with what became
	 * of it, the processes it cleared included.
	 */
	private async inspect(
		project: ContainerSecurityProjectRef,
		config: ContainerSecurityConfig,
		trigger: ContainerSecurityInspectionTrigger,
	): Promise<void> {
		const guard = this.guard(config);
		if (!guard) return;
		// A collector that does not answer leaves the last sample: it is what there is.
		await this.triggerScan(project.id).catch(() => undefined);
		const mem = this.getMemory(project.id);
		if (mem.processes.length === 0) return;
		const at = Date.now();
		mem.nextInspectionAt = at + Math.max(60, config.aiInspectionSeconds) * 1000;
		const inspection: ContainerSecurityInspection = {
			at,
			state: "clean",
			screened: 0,
			judged: 0,
			candidates: [],
			hackbacks: [],
			suspects: [],
		};
		const findings: ContainerSecurityInspectionFinding[] = [];
		try {
			const inputs = mem.processes.flatMap((view) => {
				const input = this.judgeInput(view.key, mem);
				return input ? [input] : [];
			});
			const entries = inputs.map(screenEntry);
			const scores: { key: string; score: number }[] = [];
			for (let offset = 0; offset < entries.length; offset += SCREEN_CHUNK) {
				const chunk = entries.slice(offset, offset + SCREEN_CHUNK);
				const input = screenInput(mem.targets, this.recentCommands(mem), chunk);
				const answer = readJsonObject(
					await this.ask(guard, { system: SCREEN_PROMPT, input, maxTokens: ANSWER_TOKENS }),
				);
				scores.push(...screenScoresFrom(answer, chunk));
			}
			inspection.screened = entries.length;
			inspection.candidates = scores
				.filter((score) => score.score >= SCREEN_THRESHOLD)
				.sort((left, right) => right.score - left.score);
			const byKey = new Map(inputs.map((input) => [input.key, input] as const));
			for (const candidate of inspection.candidates.slice(0, INSPECTION_JUDGED_LIMIT)) {
				const input = byKey.get(candidate.key);
				if (!input) continue;
				await this.judged(project.id, async () => {
					const { fingerprint, verdict } = await this.verdictFor(project, config, guard, input, "inspection", mem);
					inspection.judged++;
					if (verdict.kind === "hackback") inspection.hackbacks.push(input.key);
					else if (verdict.kind === "suspicious") inspection.suspects.push(input.key);
					const recorded = await this.raiseInspectionAlert(project, config, input, fingerprint, verdict);
					mem.verdicts[input.key] = { fingerprint, verdict: recorded?.verdict ?? verdict };
					findings.push({
						key: input.key,
						pid: input.record.pid,
						command: describeProcess(input.record, input.key),
						alertId: recorded?.alertId ?? null,
						verdict: recorded?.verdict ?? verdict,
						...(recorded?.action ? { action: recorded.action } : {}),
					});
				});
			}
			inspection.state = inspection.hackbacks.length + inspection.suspects.length > 0 ? "suspect" : "clean";
			mem.aiError = null;
		} catch (error) {
			this.noteAiFailure(mem, error);
			inspection.state = "error";
			inspection.error = error instanceof Error ? error.message : String(error);
		}
		// The log is written before the status reports the inspection, so a page that sees the one finds the other.
		try {
			appendInspection(this.agentDir, project.id, {
				at,
				trigger,
				state: inspection.state,
				screened: inspection.screened,
				judged: inspection.judged,
				durationMs: Date.now() - at,
				model: guard.label,
				findings: findings.sort(
					(left, right) =>
						FINDING_RANK[left.verdict.kind] - FINDING_RANK[right.verdict.kind] ||
						right.verdict.score - left.verdict.score,
				),
				...(inspection.error ? { error: inspection.error } : {}),
			});
		} catch (error) {
			// The verdicts were given and acted on: a log that cannot be written must not hide them.
			console.error("[container-security] inspection log failed:", error);
		}
		mem.inspection = inspection;
	}

	/** The last commands the console ran, newest first, as the screen's context. */
	private recentCommands(mem: ProjectWatchMemory): string[] {
		return mem.commandOrder
			.flatMap((id) => {
				const command = mem.commands[id]?.command;
				return command ? [command] : [];
			})
			.slice(-8)
			.reverse();
	}

	private noteAiFailure(mem: ProjectWatchMemory, error: unknown): void {
		mem.aiError = error instanceof Error ? error.message : String(error);
		mem.aiPausedUntil = Date.now() + PAUSE_MS;
	}

	private async sendControl(
		projectId: string,
		kind: "scan" | "evidence" | "kill",
		args: Record<string, unknown>,
		timeoutMs: number,
	): Promise<ContainerSecurityControlResult> {
		const project = this.projectById(projectId);
		const config = readContainerSecurityConfig(this.agentDir, project.id);
		if (!config.enabled) throw new ContainerSecurityError("当前项目未开启容器安全监控。", 409);
		const controlDir = join(containerSecurityDir(this.agentDir, project.id), "data", "control");
		mkdirSync(controlDir, { recursive: true, mode: 0o777 });
		const requestId = randomUUID();
		const reqPath = join(controlDir, `${kind}-${requestId}.json`);
		const donePath = join(controlDir, `done-${requestId}.json`);
		writeJsonAtomic(reqPath, { args }, 0o644);

		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (existsSync(donePath)) {
				try {
					const raw = JSON.parse(readFileSync(donePath, "utf8")) as ContainerSecurityControlResult;
					rmSync(donePath, { force: true });
					if (kind === "scan" || kind === "evidence") {
						await this.pollProject(project, config);
					}
					return {
						ok: Boolean(raw.ok),
						...(typeof raw.sampledAt === "number" ? { sampledAt: raw.sampledAt } : {}),
						...(typeof raw.error === "string" && raw.error ? { error: raw.error } : {}),
					};
				} catch {
					// Wait for the sensor to finish replacing the file.
				}
			}
			await delay(100);
		}
		rmSync(reqPath, { force: true });
		return { ok: false, error: "采集器未在规定时间内响应，请确认监控容器运行正常。" };
	}

	triggerScan(projectId: string, slow = false): Promise<ContainerSecurityControlResult> {
		return this.sendControl(projectId, "scan", { slow: Boolean(slow) }, 15_000);
	}

	requestEvidence(
		projectId: string,
		processes: { hostPid: number; start: number }[],
	): Promise<ContainerSecurityControlResult> {
		if (!Array.isArray(processes) || processes.length === 0 || processes.length > 50) {
			throw new ContainerSecurityError("请提供 1–50 个有效进程标识。");
		}
		for (const item of processes) {
			if (
				!item ||
				typeof item.hostPid !== "number" ||
				!Number.isInteger(item.hostPid) ||
				item.hostPid <= 0 ||
				typeof item.start !== "number" ||
				!Number.isInteger(item.start) ||
				item.start < 0
			) {
				throw new ContainerSecurityError("进程标识无效。");
			}
		}
		return this.sendControl(projectId, "evidence", { processes }, 15_000);
	}

	killProcess(
		projectId: string,
		input: { hostPid: number; start: number; signal?: "KILL" | "TERM" },
	): Promise<ContainerSecurityControlResult> {
		if (
			typeof input.hostPid !== "number" ||
			!Number.isInteger(input.hostPid) ||
			input.hostPid <= 0 ||
			typeof input.start !== "number" ||
			!Number.isInteger(input.start) ||
			input.start < 0
		) {
			throw new ContainerSecurityError("进程标识无效。");
		}
		if (input.signal !== undefined && input.signal !== "KILL" && input.signal !== "TERM") {
			throw new ContainerSecurityError("信号只支持 KILL 或 TERM。");
		}
		return this.sendControl(
			projectId,
			"kill",
			{ hostPid: input.hostPid, start: input.start, signal: input.signal ?? "KILL" },
			8_000,
		);
	}
}
