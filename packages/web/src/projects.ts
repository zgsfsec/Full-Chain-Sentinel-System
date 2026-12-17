/**
 * Project registry. A project owns a host-side work directory, sessions,
 * approvals and records; tool execution happens in the executor it links to.
 *
 * The work directory is one short-hash subdirectory of the shared projects root
 * (`~/.sentinel/projects/<hash>`), mounted as `/work/<hash>` only in containers
 * of executors linked to the project. That keeps project data owned by the
 * project while isolating it from executors that do not link it.
 *
 * Records written before executors existed keep their legacy fields and are
 * treated as their own single container environment until the startup
 * migration turns them into one executor each.
 */

import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getSessionDirPath } from "@earendil-works/pi-coding-agent";
import { applyProjectContainerHosts, deleteProjectHostEntries } from "./container-hosts.ts";
import { readContainerNetwork } from "./container-network.ts";
import {
	containerSecurityDir,
	ensureContainerSecurityRuntime,
	stopContainerSecurityRuntime,
} from "./container-security.ts";
import {
	containerNameFor,
	createContainer,
	ensureContainer,
	hasImage,
	projectsRoot,
	projectWorkDirFor,
	removeContainer,
	runDocker,
	SENTINEL_IMAGE,
	stopContainer,
	workDirNameFor,
} from "./docker.ts";
import {
	addExecutor,
	changeExecutorProxy,
	clearProxyFromExecutors,
	ensureExecutorReady,
	executorProjectCount,
	findExecutor,
	isLocalExecutor,
	LOCAL_EXECUTOR_ID,
	listExecutors,
	readExecutorRecords,
	recordExecutorEgressIp,
	recordLocalExecutorEgressIp,
	recreateExecutor,
	refreshExecutorGateways,
	removeExecutor,
	removeExecutorContainer,
	type SentinelExecutor,
	type SentinelExecutorRecord,
	setExecutorProxy,
	startExecutor,
	stopExecutor,
	syncExecutorWorkMounts,
	writeExecutorRecords,
} from "./executors.ts";
import { ensureGateway, projectGatewayDir, withGatewayLock } from "./gateway.ts";
import { t } from "./i18n.ts";
import { installProjectMitmCa } from "./mitm-certificate.ts";
import {
	containWorker,
	networkSecurityStatus,
	readNetworkSecurity,
	requireSecureWorker,
	validateNetworkSecurity,
	writeNetworkSecurity,
} from "./network-security.ts";
import type { NetworkSecurityStatus } from "./network-security-types.ts";
import type { ProjectEgressIp } from "./project-egress-types.ts";
import type { SentinelExecutorKind, SentinelProxySettings } from "./protocol.ts";
import {
	AUTO_NODE_TAG,
	projectOpenVpnAuthPath,
	projectOpenVpnConfigPath,
	projectOpenVpnHookPath,
	projectOpenVpnPushedDnsPath,
	projectProxyConfigPath,
	projectResolvConfPath,
	projectWireGuardConfigPath,
	proxyEnabled,
	resolveProjectProxy,
} from "./proxy.ts";
import {
	checkSidecar,
	ensureOpenVpnRunning,
	ensureSingboxRunning,
	ensureWireGuardRunning,
	readPushedDnsWhenReady,
	removeSingboxContainer,
	singboxContainerNameFor,
	stopSingboxContainer,
	writeProjectOpenVpnFiles,
	writeProjectProxyConfig,
	writeProjectResolvConf,
	writeProjectWireGuardConfig,
} from "./singbox.ts";
import { ensureTrafficRuntime, installTrafficCa, stopTrafficRuntime, trafficDirectory } from "./traffic-runtime.ts";

export interface SentinelProjectRecord {
	id: string;
	name: string;
	/** Executor (Docker environment) running this project's tools. */
	executorId?: string;
	/** Host directory mounted at /work/<workDirName> in the executor. */
	workDir: string;
	/** Short hash directory name under the shared work root. */
	workDirName?: string;
	createdAt: string;
	/** Legacy fields, only present on records written before executors existed. */
	container?: string;
	egressIp?: ProjectEgressIp;
	manualStop?: boolean;
	proxyId?: string | null;
	proxyNode?: string;
	gateway?: boolean;
}

export interface SentinelProject extends SentinelProjectRecord {
	/** Docker container running the toolbox image (resolved from the executor). */
	container: string;
	executorName?: string;
	/** Whether this project runs in a container or directly on the host. */
	executorKind?: SentinelExecutorKind;
}

interface ProjectsFile {
	projects: SentinelProject[];
	lastActiveProjectId?: string;
}

interface RawProjectsFile {
	projects: SentinelProjectRecord[];
	lastActiveProjectId?: string;
}

function projectsPath(agentDir: string): string {
	return `${agentDir}/projects.json`;
}

function readRawProjects(agentDir: string): RawProjectsFile {
	const path = projectsPath(agentDir);
	if (!existsSync(path)) return { projects: [] };
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8")) as RawProjectsFile;
		if (!Array.isArray(parsed.projects)) return { projects: [] };
		return parsed;
	} catch {
		return { projects: [] };
	}
}

function writeRawProjects(agentDir: string, file: RawProjectsFile): void {
	const path = projectsPath(agentDir);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify({ ...file, projects: file.projects.map(toRecord) }, null, "\t")}\n`, {
		mode: 0o600,
	});
}

function toRecord(record: SentinelProjectRecord): SentinelProjectRecord {
	const out: SentinelProjectRecord = {
		id: record.id,
		name: record.name,
		createdAt: record.createdAt,
		workDir: record.workDir,
	};
	if (record.executorId) {
		out.executorId = record.executorId;
		if (record.workDirName) out.workDirName = record.workDirName;
		return out;
	}
	if (record.container !== undefined) out.container = record.container;
	if (record.egressIp !== undefined) out.egressIp = record.egressIp;
	if (record.manualStop !== undefined) out.manualStop = record.manualStop;
	if (record.proxyId !== undefined) out.proxyId = record.proxyId;
	if (record.proxyNode !== undefined) out.proxyNode = record.proxyNode;
	if (record.gateway !== undefined) out.gateway = record.gateway;
	return out;
}

function hydrateProject(record: SentinelProjectRecord, executors: Map<string, SentinelExecutor>): SentinelProject {
	const project: SentinelProject = { ...record, container: record.container ?? "", executorKind: "container" };
	if (!record.executorId) return project;
	const executor = executors.get(record.executorId);
	if (record.executorId === LOCAL_EXECUTOR_ID || (executor && isLocalExecutor(executor))) {
		project.container = "";
		project.executorName = executor?.name ?? t("本机");
		project.executorKind = "local";
		delete project.egressIp;
		delete project.manualStop;
		delete project.proxyId;
		delete project.proxyNode;
		delete project.gateway;
		if (executor?.egressIp !== undefined) project.egressIp = executor.egressIp;
		return project;
	}
	project.container = containerNameFor(record.executorId);
	delete project.egressIp;
	delete project.manualStop;
	delete project.proxyId;
	delete project.proxyNode;
	delete project.gateway;
	if (executor) {
		project.executorName = executor.name;
		if (executor.egressIp !== undefined) project.egressIp = executor.egressIp;
		if (executor.manualStop) project.manualStop = true;
		if (executor.proxyId !== undefined) project.proxyId = executor.proxyId;
		if (executor.proxyNode !== undefined) project.proxyNode = executor.proxyNode;
		if (executor.gateway !== undefined) project.gateway = executor.gateway;
	}
	return project;
}

function executorMap(agentDir: string): Map<string, SentinelExecutor> {
	return new Map(listExecutors(agentDir).map((executor) => [executor.id, executor]));
}

/** All projects, hydrated with the container and network settings of their executor. */
export function listProjects(agentDir: string): ProjectsFile {
	const raw = readRawProjects(agentDir);
	const executors = executorMap(agentDir);
	return {
		projects: raw.projects.map((project) => hydrateProject(project, executors)),
		...(raw.lastActiveProjectId !== undefined ? { lastActiveProjectId: raw.lastActiveProjectId } : {}),
	};
}

function projectById(agentDir: string, id: string): SentinelProject | undefined {
	return listProjects(agentDir).projects.find((project) => project.id === id);
}

/** The key under which the executable environment's state is stored. */
export function projectOwnerId(project: { id: string; executorId?: string }): string {
	return project.executorId ?? project.id;
}

/**
 * One executable environment as the auxiliary runtimes (traffic, MITM,
 * container-security) and executor APIs address it: an executor shared by
 * projects, or a legacy project that still owns its own container.
 */
export interface OwnerTarget {
	id: string;
	name: string;
	kind: SentinelExecutorKind;
	container: string;
	workDir: string;
	gateway?: boolean;
	manualStop?: boolean;
	proxyId?: string | null;
	proxyNode?: string;
	egressIp?: ProjectEgressIp;
	/** Gateway/proxy sidecar container name of this environment. */
	sidecarName: string;
	/** The projects currently linked to this environment, oldest first. */
	projects: SentinelProject[];
}

function ownerTargetFromProject(agentDir: string, project: SentinelProject, all: SentinelProject[]): OwnerTarget {
	const id = projectOwnerId(project);
	const owner = projectOwner(agentDir, project);
	return {
		id,
		name: owner.name,
		kind: owner.kind,
		container: owner.container,
		workDir: project.workDir,
		sidecarName: singboxContainerNameFor(id),
		...(owner.gateway !== undefined ? { gateway: owner.gateway } : {}),
		...(owner.manualStop !== undefined ? { manualStop: owner.manualStop } : {}),
		...(owner.proxyId !== undefined ? { proxyId: owner.proxyId } : {}),
		...(owner.proxyNode !== undefined ? { proxyNode: owner.proxyNode } : {}),
		...(owner.egressIp !== undefined ? { egressIp: owner.egressIp } : {}),
		projects: all.filter((entry) => projectOwnerId(entry) === id),
	};
}

/** Every container-backed environment: executors (with or without projects) plus legacy project containers. */
export function listOwnerTargets(agentDir: string): OwnerTarget[] {
	const projects = listProjects(agentDir).projects;
	const targets = new Map<string, OwnerTarget>();
	for (const project of projects) {
		if (project.executorKind === "local") continue;
		const id = projectOwnerId(project);
		if (targets.has(id)) continue;
		targets.set(id, ownerTargetFromProject(agentDir, project, projects));
	}
	for (const executor of listExecutors(agentDir)) {
		if (executor.kind === "local") continue;
		if (targets.has(executor.id)) continue;
		targets.set(executor.id, {
			id: executor.id,
			name: executor.name,
			kind: executor.kind,
			container: executor.container,
			workDir: "",
			sidecarName: singboxContainerNameFor(executor.id),
			...(executor.gateway !== undefined ? { gateway: executor.gateway } : {}),
			...(executor.manualStop !== undefined ? { manualStop: executor.manualStop } : {}),
			...(executor.proxyId !== undefined ? { proxyId: executor.proxyId } : {}),
			...(executor.proxyNode !== undefined ? { proxyNode: executor.proxyNode } : {}),
			...(executor.egressIp !== undefined ? { egressIp: executor.egressIp } : {}),
			projects: [],
		});
	}
	return [...targets.values()];
}

/** Accept a project id or an executor/owner id and return the environment it runs in. */
export function resolveOwnerTarget(agentDir: string, id: string): OwnerTarget | undefined {
	const projects = listProjects(agentDir).projects;
	const project = projects.find((entry) => entry.id === id);
	if (project) return ownerTargetFromProject(agentDir, project, projects);
	const executor = findExecutor(agentDir, id);
	if (!executor) return undefined;
	return {
		id: executor.id,
		name: executor.name,
		kind: executor.kind,
		container: executor.container,
		workDir: "",
		sidecarName: singboxContainerNameFor(executor.id),
		...(executor.gateway !== undefined ? { gateway: executor.gateway } : {}),
		...(executor.manualStop !== undefined ? { manualStop: executor.manualStop } : {}),
		...(executor.proxyId !== undefined ? { proxyId: executor.proxyId } : {}),
		...(executor.proxyNode !== undefined ? { proxyNode: executor.proxyNode } : {}),
		...(executor.egressIp !== undefined ? { egressIp: executor.egressIp } : {}),
		projects: projects.filter((entry) => projectOwnerId(entry) === executor.id),
	};
}

/** The project's work directory as seen inside its executor container. */
export function projectContainerRoot(project: Pick<SentinelProject, "workDirName">): string {
	return project.workDirName ? `/work/${project.workDirName}` : "/work";
}

/** The executor-shaped record describing the environment a project runs in. */
export function projectOwner(agentDir: string, project: SentinelProject): SentinelExecutor {
	if (project.executorId) {
		const executor = findExecutor(agentDir, project.executorId);
		if (executor) return executor;
		return {
			id: project.executorId,
			name: project.executorName ?? project.name,
			createdAt: project.createdAt,
			container: project.container || containerNameFor(project.executorId),
			kind: project.executorKind ?? (project.executorId === LOCAL_EXECUTOR_ID ? "local" : "container"),
			proxyId: project.proxyId,
			proxyNode: project.proxyNode,
			gateway: project.gateway,
			manualStop: project.manualStop,
			egressIp: project.egressIp,
		};
	}
	return {
		id: project.id,
		name: project.name,
		createdAt: project.createdAt,
		container: project.container,
		kind: project.executorKind ?? "container",
		proxyId: project.proxyId,
		proxyNode: project.proxyNode,
		gateway: project.gateway,
		manualStop: project.manualStop,
		egressIp: project.egressIp,
	};
}

/** Security intent is persisted even when a legacy container must remain paused. */
export function saveProjectNetworkSecurity(
	agentDir: string,
	id: string,
	value: unknown,
	assertAccess: () => void = () => {},
): Promise<NetworkSecurityStatus> {
	const config = validateNetworkSecurity(value);
	const expected =
		value && typeof value === "object" && "expectedConfig" in value && value.expectedConfig !== undefined
			? validateNetworkSecurity(value.expectedConfig)
			: undefined;
	return updateProjectNetworkSecurity(
		agentDir,
		id,
		(current) => {
			if (expected && JSON.stringify(current) !== JSON.stringify(expected))
				throw new Error("白名单已变更，请刷新后重试");
			return config;
		},
		assertAccess,
	);
}

/** Compute additions while holding the owner lock so concurrent agents cannot lose rules. */
export function updateProjectNetworkSecurity(
	agentDir: string,
	id: string,
	update: (current: ReturnType<typeof readNetworkSecurity>) => ReturnType<typeof readNetworkSecurity>,
	assertAccess: () => void = () => {},
): Promise<NetworkSecurityStatus> {
	return withGatewayLock(`${agentDir}:${id}`, async () => {
		assertAccess();
		const owner = resolveOwnerTarget(agentDir, id);
		if (!owner) throw new Error("项目不存在");
		const ownerId = owner.id;
		const previous = readNetworkSecurity(agentDir, ownerId);
		const config = validateNetworkSecurity(update(previous));
		const networkModeChanged = (config.mode === "allowlist") !== (previous.mode === "allowlist");
		const state = await runDocker(["inspect", "-f", "{{.State.Running}} {{.State.Paused}}", owner.container], {
			timeoutMs: 15000,
		});
		assertAccess();
		writeNetworkSecurity(agentDir, ownerId, config);
		const running = state.code === 0 && state.stdout.startsWith("true");
		const resume = running && state.stdout.trim() === "true false";
		const worker = { id: ownerId, container: owner.container, gateway: owner.gateway };
		try {
			if (running && (config.enabled || previous.enabled || networkModeChanged))
				await containWorker(owner.container);
			if (running && networkModeChanged) {
				await containWorker(owner.container);
				throw new Error("出网模式已保存，请在项目页重建容器以应用独立网关；/work 保留，容器内安装会清除");
			}
			await requireSecureWorker(agentDir, worker);
			if (running && owner.gateway) {
				const ready = await ensureGateway(agentDir, owner, projectProxySettings(agentDir, owner));
				if (!ready.ok) throw new Error(ready.error ?? "网关安全规则应用失败");
			}
			await requireSecureWorker(agentDir, worker);
			if (resume && (config.enabled || previous.enabled)) {
				const resumed = await runDocker(["unpause", owner.container], { timeoutMs: 15000 });
				if (resumed.code !== 0) throw new Error("安全规则已更新，容器恢复失败，请检查项目状态");
			}
			if (running && config.mode === "allowlist") await ensureTrafficRuntime(agentDir, worker, owner.sidecarName);
			return await networkSecurityStatus(agentDir, worker);
		} catch (error) {
			if (running) await containWorker(owner.container);
			return {
				projectId: id,
				config,
				state: "blocked",
				detail: error instanceof Error ? error.message : String(error),
			};
		}
	});
}

/** Change the display name while keeping the project's directory, executor and container. */
export function renameProject(
	agentDir: string,
	id: string,
	input: string,
): Promise<{ project?: SentinelProject; error?: string }> {
	const project = projectById(agentDir, id);
	const lockId = project ? projectOwnerId(project) : id;
	return withGatewayLock(`${agentDir}:${lockId}`, async () => {
		const file = readRawProjects(agentDir);
		const record = file.projects.find((entry) => entry.id === id);
		if (!record) return { error: t("项目不存在") };
		const name = input.trim();
		if (!name) return { error: t("项目名称不能为空") };
		if (file.projects.some((entry) => entry.id !== id && entry.name === name)) {
			return { error: t("已存在同名项目") };
		}
		const previousName = record.name;
		record.name = name;
		writeRawProjects(agentDir, file);
		const executors = readExecutorRecords(agentDir);
		const auto = executors.executors.find((entry) => entry.id === id && entry.auto && entry.name === previousName);
		if (auto && !executors.executors.some((entry) => entry.id !== id && entry.name === name)) {
			auto.name = name;
			writeExecutorRecords(agentDir, executors);
		}
		return { project: projectById(agentDir, id) };
	});
}

export function recordProjectEgressIp(agentDir: string, id: string, result: ProjectEgressIp): void {
	const project = projectById(agentDir, id);
	if (!project) throw new Error(t("项目不存在"));
	if (project.executorKind === "local" || project.executorId === LOCAL_EXECUTOR_ID) {
		recordLocalExecutorEgressIp(agentDir, result);
		return;
	}
	if (project.executorId) {
		recordExecutorEgressIp(agentDir, project.executorId, result);
		return;
	}
	recordOwnerEgressIp(agentDir, id, result);
}

/** Record an exit measured from an environment, addressed by owner id or legacy project id. */
export function recordOwnerEgressIp(agentDir: string, ownerId: string, result: ProjectEgressIp): void {
	if (ownerId === LOCAL_EXECUTOR_ID) {
		recordLocalExecutorEgressIp(agentDir, result);
		return;
	}
	if (findExecutor(agentDir, ownerId)) {
		recordExecutorEgressIp(agentDir, ownerId, result);
		return;
	}
	const file = readRawProjects(agentDir);
	const record = file.projects.find((entry) => entry.id === ownerId);
	if (!record) throw new Error(t("项目不存在"));
	record.egressIp = result;
	writeRawProjects(agentDir, file);
}

/**
 * The proxy one project's executor is created with, or null when it runs without
 * one. A profile that no longer exists resolves to null.
 */
export function projectProxySettings(
	agentDir: string,
	project: { executorId?: string; proxyId?: string | null; proxyNode?: string },
): SentinelProxySettings | null {
	if (project.executorId === LOCAL_EXECUTOR_ID) return null;
	const source = project.executorId ? (findExecutor(agentDir, project.executorId) ?? project) : project;
	const settings = resolveProjectProxy(agentDir, source.proxyId);
	if (!settings || settings.mode !== "subscription" || !source.proxyNode) return settings;
	if (source.proxyNode !== AUTO_NODE_TAG && !settings.nodes.some((node) => node.tag === source.proxyNode))
		return settings;
	return { ...settings, nodeTag: source.proxyNode };
}

/** The sidecar container name of a project's executor, whether or not one exists yet. */
export function projectSidecarName(project: { id: string; executorId?: string }): string {
	if (project.executorId === LOCAL_EXECUTOR_ID) return "";
	return singboxContainerNameFor(projectOwnerId(project));
}

async function prepareSidecar(
	agentDir: string,
	project: SentinelProject,
): Promise<
	{ ok: true; sidecar?: string; configPath?: string; resolvConfPath?: string } | { ok: false; error: string }
> {
	const settings = projectProxySettings(agentDir, project);
	if (project.gateway) {
		const ready = await ensureGateway(agentDir, projectOwner(agentDir, project), settings);
		return ready.ok
			? { ok: true, sidecar: ready.sidecar, resolvConfPath: ready.resolvConfPath }
			: { ok: false, error: ready.error ?? t("网关启动失败") };
	}
	if (!proxyEnabled(settings)) return { ok: true };
	const sidecar = projectSidecarName(project);
	const ownerId = projectOwnerId(project);
	if (settings.mode === "wireguard") {
		const written = writeProjectWireGuardConfig(agentDir, ownerId, settings.wireguard);
		if (!written.ok) return { ok: false, error: t("代理配置无法生成：{error}", { error: written.error }) };
		const resolver = writeProjectResolvConf(agentDir, ownerId, written.dns);
		if (!resolver.ok) return { ok: false, error: t("隧道 DNS 无法写入：{error}", { error: resolver.error }) };
		const up = await ensureWireGuardRunning(sidecar, written.path, SENTINEL_IMAGE, settings.wireguard.killSwitch);
		if (!up.ok) {
			return { ok: false, error: t("代理容器启动失败：{error}", { error: up.error ?? "" }) };
		}
		return { ok: true, sidecar, configPath: written.path, resolvConfPath: resolver.path };
	}
	if (settings.mode === "openvpn") {
		const written = writeProjectOpenVpnFiles(agentDir, ownerId, settings.openvpn);
		if (!written.ok) return { ok: false, error: t("代理配置无法生成：{error}", { error: written.error }) };
		const up = await ensureOpenVpnRunning(sidecar, written.files, SENTINEL_IMAGE);
		if (!up.ok) return { ok: false, error: t("代理容器启动失败：{error}", { error: up.error ?? "" }) };
		const dns = written.dns.length > 0 ? written.dns : await readPushedDnsWhenReady(written.files.pushedDnsPath);
		if (dns.length === 0) return { ok: true, sidecar, configPath: written.files.configPath };
		const resolver = writeProjectResolvConf(agentDir, ownerId, dns.join(", "));
		if (!resolver.ok) return { ok: false, error: t("隧道 DNS 无法写入：{error}", { error: resolver.error }) };
		return { ok: true, sidecar, configPath: written.files.configPath, resolvConfPath: resolver.path };
	}
	const written = await writeProjectProxyConfig(agentDir, ownerId, settings);
	if (!written.ok) return { ok: false, error: t("代理配置无法生成：{error}", { error: written.error }) };
	const up = await ensureSingboxRunning(sidecar, written.path, settings.image);
	if (!up.ok) {
		return { ok: false, error: t("代理容器启动失败：{error}", { error: up.error ?? "" }) };
	}
	return { ok: true, sidecar, configPath: written.path };
}

async function bringProjectContainerUp(
	agentDir: string,
	project: SentinelProject,
): Promise<{ ok: boolean; created: boolean; error?: string }> {
	try {
		await requireSecureWorker(agentDir, project);
	} catch (error) {
		return { ok: false, created: false, error: error instanceof Error ? error.message : String(error) };
	}
	const prepared = await prepareSidecar(agentDir, project);
	if (!prepared.ok) return { ok: false, created: false, error: prepared.error };
	const network = readContainerNetwork(agentDir);
	if (project.gateway && prepared.sidecar) {
		const config = readNetworkSecurity(agentDir, projectOwnerId(project));
		const health = config.mode === "allowlist" ? null : await checkSidecar(project.container, prepared.sidecar, "");
		if (health?.exists && (!health.joined || health.netnsStale)) {
			const stopped = await stopContainer(project.container);
			if (!stopped.ok) return { ok: false, created: false, error: stopped.error };
		}
		return ensureContainer(
			project.container,
			project.workDir,
			network,
			prepared.sidecar,
			prepared.resolvConfPath,
			config.mode === "allowlist" ? "allowlist" : config.enabled,
		);
	}
	if (!prepared.sidecar || !prepared.configPath) {
		return ensureContainer(project.container, project.workDir, network, undefined, prepared.resolvConfPath);
	}
	let sidecar = prepared.sidecar;
	const health = await checkSidecar(project.container, sidecar, prepared.configPath);
	const rebuild = !health.exists || health.netnsStale;
	if (rebuild && health.configStale) {
		const dropped = await removeSingboxContainer(sidecar);
		if (!dropped.ok) return { ok: false, created: false, error: dropped.error };
		const again = await prepareSidecar(agentDir, project);
		if (!again.ok) return { ok: false, created: false, error: again.error };
		sidecar = again.sidecar ?? sidecar;
	} else if (rebuild) {
		const removed = await removeContainer(project.container);
		if (!removed.ok) return { ok: false, created: false, error: removed.error };
	}
	return ensureContainer(project.container, project.workDir, network, sidecar, prepared.resolvConfPath);
}

/** Legacy container bring-up kept for records that predate executors. */
async function bringProjectUpLegacy(
	agentDir: string,
	project: SentinelProject,
	resumePaused = false,
): Promise<{ ok: boolean; created: boolean; error?: string }> {
	const ready = await bringProjectContainerUp(agentDir, project);
	if (!ready.ok) return ready;
	try {
		const state = await runDocker(["inspect", "-f", "{{.State.Running}} {{.State.Paused}}", project.container], {
			timeoutMs: 15000,
		});
		if (state.code !== 0) throw new Error("无法验证容器运行状态");
		if (state.stdout.trim() === "true true") {
			if (!resumePaused) throw new Error("容器已暂停，请在项目页显式启动或重建");
			const resumed = await runDocker(["unpause", project.container], { timeoutMs: 15000 });
			if (resumed.code !== 0) throw new Error("容器恢复失败，请检查 Docker 状态");
		}
		const owner = projectOwner(agentDir, project);
		await installProjectMitmCa(agentDir, owner);
		const hosts = await applyProjectContainerHosts(agentDir, owner);
		if (!hosts.ok) console.error("[container-hosts]", owner.container, hosts.error);
		if (readNetworkSecurity(agentDir, owner.id).mode === "allowlist")
			await ensureTrafficRuntime(agentDir, owner, projectSidecarName(project));
		await installTrafficCa(agentDir, owner);
		await ensureContainerSecurityRuntime(agentDir, owner).catch((error: unknown) =>
			console.error("[container-security]", error),
		);
		return ready;
	} catch (error) {
		return { ...ready, ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

/** Register a project: creates its work directory and links (or creates) its executor. */
export async function addProject(
	agentDir: string,
	input: { name: string; proxyId?: string | null; proxyNode?: string; executorId?: string },
): Promise<{ project?: SentinelProject; error?: string }> {
	const name = input.name.trim();
	if (!name) return { error: t("项目名称不能为空") };
	const raw = readRawProjects(agentDir);
	if (raw.projects.some((project) => project.name === name)) {
		return { error: t("已存在同名项目") };
	}
	if (input.executorId !== LOCAL_EXECUTOR_ID && !(await hasImage())) {
		return { error: t("工具镜像尚未构建，请先构建镜像后再创建项目") };
	}
	const id = randomUUID();
	const taken = new Set(
		listProjects(agentDir)
			.projects.map((project) => project.workDirName)
			.filter(Boolean),
	);
	const dirName = workDirNameFor(id, taken as Set<string>);
	const workDir = projectWorkDirFor(dirName);
	let executor: SentinelExecutor | undefined;
	if (input.executorId) {
		executor = findExecutor(agentDir, input.executorId);
		if (!executor) return { error: t("执行器不存在") };
		if (executor.kind === "local") mkdirSync(workDir, { recursive: true, mode: 0o700 });
		else mkdirSync(workDir, { recursive: true });
	} else {
		mkdirSync(workDir, { recursive: true });
		const created = await addExecutor(
			agentDir,
			{
				id,
				name,
				auto: true,
				proxyId: input.proxyId,
				proxyNode: input.proxyNode,
			},
			{ workDir, workDirName: dirName },
		);
		if (created.error || !created.executor) return { error: created.error ?? t("执行器创建失败") };
		executor = created.executor;
	}
	const record: SentinelProjectRecord = {
		id,
		name,
		executorId: executor.id,
		workDir,
		workDirName: dirName,
		createdAt: new Date().toISOString(),
	};
	const latest = readRawProjects(agentDir);
	latest.projects.push(record);
	writeRawProjects(agentDir, latest);
	if (input.executorId && executor.kind !== "local") {
		const synced = await syncExecutorWorkMounts(agentDir, executor.id);
		if (!synced.ok) {
			const rollback = readRawProjects(agentDir);
			rollback.projects = rollback.projects.filter((project) => project.id !== id);
			writeRawProjects(agentDir, rollback);
			return { error: synced.error };
		}
	}
	return { project: projectById(agentDir, id) };
}

/** Replace a project's executor container, keeping the project and executor identities. */
export async function recreateProject(
	agentDir: string,
	id: string,
): Promise<{ project?: SentinelProject; error?: string }> {
	const project = projectById(agentDir, id);
	if (!project) return { error: t("项目不存在") };
	if (project.executorKind === "local") return { error: t("本机执行器不支持此操作") };
	if (project.executorId) {
		const count = executorProjectCount(agentDir, project.executorId);
		if (count > 1) return { error: t("该项目使用共享执行器，请在「执行器」页重建整个执行器") };
		const recreated = await recreateExecutor(agentDir, project.executorId);
		if (recreated.error) return { error: recreated.error };
		return { project: projectById(agentDir, id) };
	}
	return withGatewayLock(`${agentDir}:${id}`, () => recreateProjectLegacy(agentDir, id));
}

async function recreateProjectLegacy(
	agentDir: string,
	id: string,
): Promise<{ project?: SentinelProject; error?: string }> {
	const raw = readRawProjects(agentDir);
	const project = listProjects(agentDir).projects.find((entry) => entry.id === id);
	const record = raw.projects.find((entry) => entry.id === id);
	if (!project || !record) return { error: t("项目不存在") };
	if (!(await hasImage())) {
		return { error: t("工具镜像尚未构建，请先构建镜像后再重建容器") };
	}
	const removed = await removeContainer(project.container);
	if (!removed.ok) return { error: t("容器删除失败：{error}", { error: removed.error ?? "" }) };
	const sidecar = projectSidecarName(project);
	await stopTrafficRuntime(agentDir, project.id, true);
	await stopContainerSecurityRuntime(agentDir, project.id, true);
	const removedSidecar = await removeSingboxContainer(sidecar);
	if (!removedSidecar.ok) return { error: t("代理容器删除失败：{error}", { error: removedSidecar.error ?? "" }) };
	record.gateway = true;
	const prepared = await prepareSidecar(agentDir, project);
	if (!prepared.ok) return { error: prepared.error };
	const ownerId = projectOwnerId(project);
	const created = await createContainer(
		project.container,
		project.workDir,
		readContainerNetwork(agentDir),
		prepared.sidecar,
		prepared.resolvConfPath,
		readNetworkSecurity(agentDir, ownerId).mode === "allowlist"
			? "allowlist"
			: readNetworkSecurity(agentDir, ownerId).enabled,
	);
	if (!created.ok) return { error: t("容器重建失败：{error}", { error: created.error ?? "" }) };
	try {
		const owner = projectOwner(agentDir, project);
		await installProjectMitmCa(agentDir, owner);
		const hosts = await applyProjectContainerHosts(agentDir, owner);
		if (!hosts.ok) console.error("[container-hosts]", owner.container, hosts.error);
		if (readNetworkSecurity(agentDir, ownerId).mode === "allowlist")
			await ensureTrafficRuntime(agentDir, owner, projectSidecarName(project));
		await installTrafficCa(agentDir, owner);
		await ensureContainerSecurityRuntime(agentDir, owner).catch((error: unknown) =>
			console.error("[container-security]", error),
		);
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
	delete record.manualStop;
	writeRawProjects(agentDir, raw);
	return { project: projectById(agentDir, id) };
}

/**
 * Remove a project's container, or the project itself.
 *
 * A dedicated auto-created executor goes with its only project; a shared or
 * explicitly created executor stays. `container` keeps the registry entry and
 * everything on the host; `data` unregisters the project and deletes the data
 * the project alone owns.
 */
export async function removeProject(
	agentDir: string,
	id: string,
	scope: ProjectRemoveScope = "data",
): Promise<{ removed?: SentinelProject; error?: string }> {
	const project = projectById(agentDir, id);
	if (!project) return { error: t("项目不存在") };
	if (project.executorKind === "local") {
		if (scope === "container") return { error: t("本机执行器不支持此操作") };
		return removeProjectWithExecutor(agentDir, id, project);
	}
	if (project.executorId) {
		const count = executorProjectCount(agentDir, project.executorId);
		if (scope === "container") {
			if (count > 1) return { error: t("该项目使用共享执行器，无法单独删除容器；请到「执行器」页操作") };
			const removed = await removeExecutorContainer(agentDir, project.executorId);
			if (removed.error) return { error: removed.error };
			return { removed: projectById(agentDir, id) ?? project };
		}
		return removeProjectWithExecutor(agentDir, id, project);
	}
	return withGatewayLock(`${agentDir}:${id}`, () => removeProjectLegacyUnlocked(agentDir, id, scope));
}

async function removeProjectWithExecutor(
	agentDir: string,
	id: string,
	project: SentinelProject,
): Promise<{ removed?: SentinelProject; error?: string }> {
	const executorId = project.executorId;
	if (!executorId) return { error: t("项目不存在") };
	const raw = readRawProjects(agentDir);
	const index = raw.projects.findIndex((entry) => entry.id === id);
	if (index < 0) return { error: t("项目不存在") };
	const removedRecord = raw.projects[index];
	const previousLastActive = raw.lastActiveProjectId;
	raw.projects.splice(index, 1);
	if (raw.lastActiveProjectId === id) delete raw.lastActiveProjectId;
	writeRawProjects(agentDir, raw);
	const executor = findExecutor(agentDir, executorId);
	if (executor?.auto && executorProjectCount(agentDir, executorId) === 0) {
		const removed = await removeExecutor(agentDir, executorId);
		if (removed.error) {
			const rollback = readRawProjects(agentDir);
			if (removedRecord) rollback.projects.splice(index, 0, removedRecord);
			if (previousLastActive !== undefined) rollback.lastActiveProjectId = previousLastActive;
			writeRawProjects(agentDir, rollback);
			return { error: removed.error };
		}
	} else if (executor && executor.kind !== "local") {
		const synced = await syncExecutorWorkMounts(agentDir, executorId);
		if (!synced.ok) {
			const rollback = readRawProjects(agentDir);
			if (removedRecord) rollback.projects.splice(index, 0, removedRecord);
			if (previousLastActive !== undefined) rollback.lastActiveProjectId = previousLastActive;
			writeRawProjects(agentDir, rollback);
			return { error: synced.error };
		}
	}
	return { removed: project };
}

async function removeProjectLegacyUnlocked(
	agentDir: string,
	id: string,
	scope: ProjectRemoveScope = "data",
): Promise<{ removed?: SentinelProject; error?: string }> {
	const raw = readRawProjects(agentDir);
	const project = listProjects(agentDir).projects.find((entry) => entry.id === id);
	if (!project) return { error: t("项目不存在") };
	const removed = await removeContainer(project.container);
	if (!removed.ok) return { error: t("容器删除失败：{error}", { error: removed.error ?? "" }) };
	await removeSingboxContainer(projectSidecarName(project));
	await stopTrafficRuntime(agentDir, project.id, true);
	await stopContainerSecurityRuntime(agentDir, project.id, true);
	if (scope === "container") {
		const record = raw.projects.find((entry) => entry.id === id);
		if (record) record.manualStop = true;
		writeRawProjects(agentDir, raw);
		return { removed: project };
	}
	const index = raw.projects.findIndex((entry) => entry.id === id);
	raw.projects.splice(index, 1);
	if (raw.lastActiveProjectId === id) delete raw.lastActiveProjectId;
	writeRawProjects(agentDir, raw);
	rmSync(projectProxyConfigPath(agentDir, id), { force: true });
	rmSync(projectWireGuardConfigPath(agentDir, id), { force: true });
	rmSync(projectResolvConfPath(agentDir, id), { force: true });
	rmSync(projectOpenVpnConfigPath(agentDir, id), { force: true });
	rmSync(projectOpenVpnAuthPath(agentDir, id), { force: true });
	rmSync(projectOpenVpnHookPath(agentDir, id), { force: true });
	rmSync(projectOpenVpnPushedDnsPath(agentDir, id), { force: true });
	rmSync(projectGatewayDir(agentDir, id), { recursive: true, force: true });
	rmSync(join(agentDir, "network-security", `${id}.json`), { force: true });
	rmSync(join(agentDir, "network-security", `${id}.changes.json`), { force: true });
	rmSync(trafficDirectory(agentDir, id), { recursive: true, force: true });
	rmSync(containerSecurityDir(agentDir, id), { recursive: true, force: true });
	deleteProjectHostEntries(agentDir, id);
	return { removed: project };
}

/**
 * Point one project's executor at a proxy profile, or clear the choice.
 */
export function setProjectProxy(
	agentDir: string,
	id: string,
	proxyId: string | null | undefined,
	proxyNode?: string,
): { project?: SentinelProject; error?: string } {
	const project = projectById(agentDir, id);
	if (!project) return { error: t("项目不存在") };
	if (project.executorKind === "local") return { error: t("本机执行器不支持此操作") };
	if (project.executorId) {
		const saved = setExecutorProxy(agentDir, project.executorId, proxyId, proxyNode);
		if (saved.error) return { error: saved.error };
		return { project: projectById(agentDir, id) };
	}
	const raw = readRawProjects(agentDir);
	const record = raw.projects.find((entry) => entry.id === id);
	if (!record) return { error: t("项目不存在") };
	const settings = resolveProjectProxy(agentDir, proxyId);
	const node = proxyNode?.trim();
	if (
		node &&
		node !== AUTO_NODE_TAG &&
		settings?.mode === "subscription" &&
		!settings.nodes.some((entry) => entry.tag === node)
	) {
		return { error: t("节点不存在") };
	}
	if (proxyId === undefined) delete record.proxyId;
	else record.proxyId = proxyId;
	if (node && settings?.mode === "subscription") record.proxyNode = node;
	else delete record.proxyNode;
	writeRawProjects(agentDir, raw);
	return { project: projectById(agentDir, id) };
}

/** Apply first, then persist the choice; rejected changes do not replace it. */
export function changeProjectProxy(
	agentDir: string,
	id: string,
	proxyId: string | null | undefined,
	proxyNode?: string,
): Promise<{ project?: SentinelProject; error?: string; applied?: boolean }> {
	const current = projectById(agentDir, id);
	if (!current) return Promise.resolve({ error: t("项目不存在") });
	if (current.executorId) {
		return changeExecutorProxy(agentDir, current.executorId, proxyId, proxyNode).then((saved) => ({
			...(saved.error ? {} : { project: projectById(agentDir, id) }),
			...(saved.error ? { error: saved.error } : {}),
			applied: saved.applied,
		}));
	}
	return withGatewayLock(`${agentDir}:${id}`, async () => {
		const project = projectById(agentDir, id);
		if (!project) return { error: t("项目不存在") };
		try {
			await requireSecureWorker(agentDir, project);
		} catch (error) {
			return { error: error instanceof Error ? error.message : String(error) };
		}
		const next = { ...project, proxyId, proxyNode };
		const settings = projectProxySettings(agentDir, next);
		if (proxyId && !resolveProjectProxy(agentDir, proxyId)) return { error: t("代理不存在") };
		if (
			proxyNode &&
			proxyNode !== AUTO_NODE_TAG &&
			settings?.mode === "subscription" &&
			!settings.nodes.some((node) => node.tag === proxyNode)
		)
			return { error: t("节点不存在") };
		if (project.gateway && !project.manualStop) {
			const ready = await ensureGateway(agentDir, projectOwner(agentDir, project), settings);
			if (!ready.ok) return { error: ready.error };
		}
		return {
			...setProjectProxy(agentDir, id, proxyId, proxyNode),
			applied: Boolean(project.gateway && !project.manualStop),
		};
	});
}

/** Profile refreshes and default changes reach each running persistent gateway. */
export async function refreshProjectGateways(agentDir: string): Promise<string[]> {
	return refreshExecutorGateways(agentDir);
}

/** Drop a deleted profile from every environment that pointed at it. */
export function clearProxyFromProjects(agentDir: string, proxyId: string): void {
	clearProxyFromExecutors(agentDir, proxyId);
	const raw = readRawProjects(agentDir);
	let touched = false;
	for (const project of raw.projects) {
		if (project.executorId || project.proxyId !== proxyId) continue;
		delete project.proxyId;
		delete project.proxyNode;
		touched = true;
	}
	if (touched) writeRawProjects(agentDir, raw);
}

/** Re-link a project to another executor without moving its work directory. */
export async function setProjectExecutor(
	agentDir: string,
	projectId: string,
	executorId: string,
): Promise<{ project?: SentinelProject; error?: string }> {
	const project = projectById(agentDir, projectId);
	if (!project) return { error: t("项目不存在") };
	if (!findExecutor(agentDir, executorId)) return { error: t("执行器不存在") };
	if (project.executorId === executorId) return { project };
	const previousExecutorId = project.executorId;
	const raw = readRawProjects(agentDir);
	const record = raw.projects.find((entry) => entry.id === projectId);
	if (!record) return { error: t("项目不存在") };
	record.executorId = executorId;
	writeRawProjects(agentDir, raw);
	const target = findExecutor(agentDir, executorId);
	if (target && target.kind !== "local") {
		const synced = await syncExecutorWorkMounts(agentDir, executorId);
		if (!synced.ok) {
			const rollback = readRawProjects(agentDir);
			const current = rollback.projects.find((entry) => entry.id === projectId);
			if (current) {
				if (previousExecutorId) current.executorId = previousExecutorId;
				else delete current.executorId;
			}
			writeRawProjects(agentDir, rollback);
			return { error: synced.error };
		}
	}
	if (previousExecutorId) {
		const previous = findExecutor(agentDir, previousExecutorId);
		if (previous?.auto && executorProjectCount(agentDir, previousExecutorId) === 0) {
			const removed = await removeExecutor(agentDir, previousExecutorId);
			if (removed.error) {
				const rollback = readRawProjects(agentDir);
				const current = rollback.projects.find((entry) => entry.id === projectId);
				if (current) current.executorId = previousExecutorId;
				writeRawProjects(agentDir, rollback);
				await syncExecutorWorkMounts(agentDir, executorId);
				return { error: removed.error };
			}
		} else if (previous && previous.kind !== "local") {
			const synced = await syncExecutorWorkMounts(agentDir, previousExecutorId);
			if (!synced.ok) {
				const rollback = readRawProjects(agentDir);
				const current = rollback.projects.find((entry) => entry.id === projectId);
				if (current) current.executorId = previousExecutorId;
				writeRawProjects(agentDir, rollback);
				if (target && target.kind !== "local") await syncExecutorWorkMounts(agentDir, executorId);
				return { error: synced.error };
			}
		}
	}
	return { project: projectById(agentDir, projectId) };
}

export function setLastActiveProject(agentDir: string, id: string | undefined): void {
	const raw = readRawProjects(agentDir);
	if (id === undefined) delete raw.lastActiveProjectId;
	else raw.lastActiveProjectId = id;
	writeRawProjects(agentDir, raw);
}

/** Resolve the startup project; returns nothing when it is gone or none was set. */
export async function resolveStartupProject(agentDir: string): Promise<{ project?: SentinelProject }> {
	const file = listProjects(agentDir);
	const last = file.projects.find((project) => project.id === file.lastActiveProjectId);
	if (last && (await ensureProjectReady(last, agentDir))) return { project: last };
	return {};
}

/** The runtime environment's container state as the operator should see it. */
export type ProjectContainerState = "running" | "stopped" | "missing";

/** What a delete request covers: just the container, or everything the project owns. */
export type ProjectRemoveScope = "container" | "data";

/**
 * Verify a project's environment is usable, starting it when it is merely stopped
 * and creating it when it is gone. A deliberately stopped environment is never
 * started here: it needs an explicit start.
 */
export async function ensureProjectReady(project: SentinelProject, agentDir: string): Promise<boolean> {
	const current = projectById(agentDir, project.id) ?? project;
	if (current.executorKind === "local") return true;
	if (current.manualStop) return false;
	if (current.executorId) return ensureExecutorReady(agentDir, current.executorId);
	return withGatewayLock(`${agentDir}:${current.id}`, async () => {
		const latest = projectById(agentDir, current.id) ?? current;
		if (latest.manualStop) return false;
		return (await bringProjectUpLegacy(agentDir, latest)).ok;
	});
}

/** Stop a project's executor container and remember that it was intentional. */
export async function stopProject(
	agentDir: string,
	id: string,
): Promise<{ project?: SentinelProject; error?: string }> {
	const project = projectById(agentDir, id);
	if (!project) return { error: t("项目不存在") };
	if (project.executorKind === "local") return { error: t("本机执行器不支持此操作") };
	if (project.executorId) {
		if (executorProjectCount(agentDir, project.executorId) > 1) {
			return { error: t("该项目使用共享执行器，请在「执行器」页停止整个执行器") };
		}
		const stopped = await stopExecutor(agentDir, project.executorId);
		if (stopped.error) return { error: stopped.error };
		return { project: projectById(agentDir, id) };
	}
	return withGatewayLock(`${agentDir}:${id}`, () => stopProjectLegacyUnlocked(agentDir, id));
}

async function stopProjectLegacyUnlocked(
	agentDir: string,
	id: string,
): Promise<{ project?: SentinelProject; error?: string }> {
	const raw = readRawProjects(agentDir);
	const record = raw.projects.find((entry) => entry.id === id);
	const project = projectById(agentDir, id);
	if (!record || !project) return { error: t("项目不存在") };
	const stopped = await stopContainer(project.container);
	if (!stopped.ok && stopped.error) return { error: t("容器停止失败：{error}", { error: stopped.error }) };
	await stopContainerSecurityRuntime(agentDir, project.id);
	if (project.gateway || proxyEnabled(projectProxySettings(agentDir, project))) {
		await stopTrafficRuntime(agentDir, project.id);
		await stopSingboxContainer(projectSidecarName(project));
	}
	record.manualStop = true;
	writeRawProjects(agentDir, raw);
	return { project: projectById(agentDir, id) };
}

/** Start a project's environment again, creating its container when it no longer exists. */
export async function startProject(
	agentDir: string,
	id: string,
): Promise<{ project?: SentinelProject; created?: boolean; error?: string }> {
	const project = projectById(agentDir, id);
	if (!project) return { error: t("项目不存在") };
	if (project.executorKind === "local") return { error: t("本机执行器不支持此操作") };
	if (project.executorId) {
		if (executorProjectCount(agentDir, project.executorId) > 1) {
			return { error: t("该项目使用共享执行器，请在「执行器」页启动整个执行器") };
		}
		const started = await startExecutor(agentDir, project.executorId);
		if (started.error) return { error: started.error };
		return { project: projectById(agentDir, id), created: started.created };
	}
	return withGatewayLock(`${agentDir}:${id}`, () => startProjectLegacyUnlocked(agentDir, id));
}

async function startProjectLegacyUnlocked(
	agentDir: string,
	id: string,
): Promise<{ project?: SentinelProject; created?: boolean; error?: string }> {
	const raw = readRawProjects(agentDir);
	const record = raw.projects.find((entry) => entry.id === id);
	const project = projectById(agentDir, id);
	if (!record || !project) return { error: t("项目不存在") };
	const ready = await bringProjectUpLegacy(agentDir, project, true);
	if (!ready.ok) return { error: t("容器启动失败：{error}", { error: ready.error ?? "" }) };
	delete record.manualStop;
	writeRawProjects(agentDir, raw);
	return { project: projectById(agentDir, id), created: ready.created };
}

// =========================================================================
// Migration from one-container-per-project records
// =========================================================================

function moveDirectory(from: string, to: string): void {
	if (from === to || !existsSync(from)) return;
	mkdirSync(dirname(to), { recursive: true });
	if (!existsSync(to)) {
		try {
			renameSync(from, to);
			return;
		} catch {
			// Cross-device moves fall back to copy and remove.
		}
	}
	cpSync(from, to, { recursive: true });
	rmSync(from, { recursive: true, force: true });
}

function rewriteSessionCwd(directory: string, from: string, to: string): void {
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) {
			rewriteSessionCwd(path, from, to);
			continue;
		}
		if (!entry.name.endsWith(".jsonl")) continue;
		const lines = readFileSync(path, "utf8").split("\n");
		if (!lines[0]) continue;
		try {
			const header = JSON.parse(lines[0]) as { cwd?: unknown };
			if (header.cwd !== from) continue;
			header.cwd = to;
			lines[0] = JSON.stringify(header);
			writeFileSync(path, lines.join("\n"));
		} catch {
			// A corrupt first line is left alone; the session itself is still readable.
		}
	}
}

/**
 * Turn every pre-executor project into its own dedicated executor: move its
 * work directory to a short-hash name under the shared root, move its session
 * directory along with it and rewrite each session header's cwd, then replace
 * the old container so the next start uses the per-project mount layout.
 */
export async function migrateProjectsToExecutors(agentDir: string): Promise<{ migrated: number }> {
	const raw = readRawProjects(agentDir);
	const executorsFile = readExecutorRecords(agentDir);
	const existingExecutors = new Set(executorsFile.executors.map((executor) => executor.id));
	const takenNames = new Set(raw.projects.map((project) => project.workDirName).filter(Boolean) as string[]);
	let migrated = 0;
	const oldContainers: string[] = [];
	let executorsChanged = false;
	for (const project of raw.projects) {
		if (project.executorId) continue;
		const record: SentinelExecutorRecord = {
			id: project.id,
			name: project.name,
			createdAt: project.createdAt || new Date().toISOString(),
			auto: true,
		};
		if (project.gateway !== undefined) record.gateway = project.gateway;
		if (project.proxyId !== undefined) record.proxyId = project.proxyId;
		if (project.proxyNode !== undefined) record.proxyNode = project.proxyNode;
		if (project.manualStop !== undefined) record.manualStop = project.manualStop;
		if (project.egressIp !== undefined) record.egressIp = project.egressIp;
		if (!existingExecutors.has(project.id)) {
			executorsFile.executors.push(record);
			existingExecutors.add(project.id);
			executorsChanged = true;
		}
		const ownTaken = new Set(takenNames);
		if (project.workDirName) ownTaken.delete(project.workDirName);
		const dirName = workDirNameFor(project.id, ownTaken);
		takenNames.add(dirName);
		const oldWorkDir = project.workDir;
		const newWorkDir = join(projectsRoot(), dirName);
		// `/work` is the container mount point, not a host directory to move.
		const movable = Boolean(oldWorkDir) && oldWorkDir !== "/work" && resolve(oldWorkDir) !== resolve(newWorkDir);
		if (movable) {
			moveDirectory(oldWorkDir, newWorkDir);
			const oldSession = getSessionDirPath(oldWorkDir, agentDir);
			const newSession = getSessionDirPath(newWorkDir, agentDir);
			if (existsSync(oldSession) && oldSession !== newSession) {
				moveDirectory(oldSession, newSession);
				rewriteSessionCwd(newSession, oldWorkDir, newWorkDir);
			}
		}
		mkdirSync(newWorkDir, { recursive: true });
		if (project.container) oldContainers.push(project.container);
		project.executorId = project.id;
		project.workDir = newWorkDir;
		project.workDirName = dirName;
		delete project.container;
		delete project.gateway;
		delete project.proxyId;
		delete project.proxyNode;
		delete project.manualStop;
		delete project.egressIp;
		migrated++;
	}
	if (migrated === 0) return { migrated: 0 };
	if (executorsChanged) writeExecutorRecords(agentDir, executorsFile);
	writeRawProjects(agentDir, raw);
	// Old project containers mounted the project directory directly at /work;
	// removing them makes the next start recreate them with per-project mounts.
	for (const container of oldContainers) {
		const removed = await removeContainer(container).catch((error: unknown) => ({
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		}));
		if (!removed.ok) console.error("[sentinel-migration]", container, removed.error);
	}
	return { migrated };
}
