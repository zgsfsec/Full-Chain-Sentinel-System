/**
 * Executor registry: an executor is one Docker work environment (a long-running
 * container from the sentinel image plus its gateway/proxy sidecar) that one or
 * more projects run their tools in.
 *
 * Projects own the host work directory, sessions and records; the executor owns
 * the container, the proxy profile, the gateway, the egress policy and the
 * auxiliary runtimes (traffic capture, MITM and container-security watch) built
 * around that container. Everything executor-scoped is keyed by the executor's
 * id, while a dedicated executor created for a single project reuses the
 * project's id, which keeps existing on-disk locations unchanged after the
 * migration to this model.
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { applyProjectContainerHosts, deleteProjectHostEntries } from "./container-hosts.ts";
import { readContainerNetwork } from "./container-network.ts";
import {
	containerSecurityDir,
	ensureContainerSecurityRuntime,
	stopContainerSecurityRuntime,
} from "./container-security.ts";
import {
	type ContainerBindMount,
	containerNameFor,
	containerPrefix,
	containerStates,
	createContainer,
	ensureContainer,
	hasImage,
	removeContainer,
	runDocker,
	SENTINEL_IMAGE,
	stopContainer,
} from "./docker.ts";
import { ensureGateway, projectGatewayDir, withGatewayLock } from "./gateway.ts";
import { t } from "./i18n.ts";
import { installProjectMitmCa } from "./mitm-certificate.ts";
import { containWorker, readNetworkSecurity, requireSecureWorker } from "./network-security.ts";
import type { ProjectEgressIp } from "./project-egress-types.ts";
import type { SentinelExecutorKind, SentinelProxySettings } from "./protocol.ts";
import {
	AUTO_NODE_TAG,
	isTunnelMode,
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
	hasSingboxImage,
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

export interface SentinelExecutorRecord {
	id: string;
	name: string;
	createdAt: string;
	/** Created together with one project; removed with its last linked project. */
	auto?: boolean;
	/** Kept until the operator successfully tests the executor's exit again. */
	egressIp?: ProjectEgressIp;
	/** The operator stopped this executor's container on purpose. */
	manualStop?: boolean;
	/** Which proxy profile this executor is built with (absent follows the default). */
	proxyId?: string | null;
	/** Which node of that profile's subscription, when the executor pins one. */
	proxyNode?: string;
	/** Persistent isolated gateway; proxy changes keep both container identities. */
	gateway?: boolean;
	/** Container mount layout; absent marks executors created before per-project mounts. */
	workMountVersion?: number;
}

export interface SentinelExecutor extends SentinelExecutorRecord {
	container: string;
	kind: SentinelExecutorKind;
}

export const LOCAL_EXECUTOR_ID = "local";

/** Last successful exit-IP result for the built-in host executor, kept in memory only. */
const localEgressIps = new Map<string, ProjectEgressIp>();

/** The built-in host executor. It is never written to executors.json. */
export function localExecutor(): SentinelExecutor {
	return { id: LOCAL_EXECUTOR_ID, name: t("本机"), createdAt: "", kind: "local", container: "" };
}

function localExecutorWithEgress(agentDir: string): SentinelExecutor {
	const executor = localExecutor();
	const egressIp = localEgressIps.get(agentDir);
	return egressIp ? { ...executor, egressIp } : executor;
}

export function recordLocalExecutorEgressIp(agentDir: string, result: ProjectEgressIp): void {
	localEgressIps.set(agentDir, result);
}

export function isLocalExecutor(executor: { id: string; kind?: SentinelExecutorKind }): boolean {
	return executor.id === LOCAL_EXECUTOR_ID || executor.kind === "local";
}

function localUnsupported(): string {
	return t("本机执行器不支持此操作");
}

interface ExecutorsFile {
	executors: SentinelExecutorRecord[];
}

function executorsPath(agentDir: string): string {
	return `${agentDir}/executors.json`;
}

interface ExecutorMountProject {
	workDir: string;
	workDirName: string;
}

function executorWorkRoot(agentDir: string, executorId: string): string {
	return join(agentDir, "executor-work", executorId);
}

function linkedMountProjects(
	agentDir: string,
	executorId: string,
	include?: ExecutorMountProject,
): ExecutorMountProject[] {
	const projects = new Map<string, ExecutorMountProject>();
	const path = join(agentDir, "projects.json");
	if (existsSync(path)) {
		try {
			const parsed = JSON.parse(readFileSync(path, "utf-8")) as {
				projects?: Array<{ executorId?: unknown; workDir?: unknown; workDirName?: unknown }>;
			};
			for (const project of Array.isArray(parsed.projects) ? parsed.projects : []) {
				if (
					project.executorId !== executorId ||
					typeof project.workDir !== "string" ||
					typeof project.workDirName !== "string" ||
					!/^[A-Za-z0-9._-]+$/.test(project.workDirName) ||
					project.workDirName === "." ||
					project.workDirName === ".."
				) {
					continue;
				}
				projects.set(project.workDirName, {
					workDir: project.workDir,
					workDirName: project.workDirName,
				});
			}
		} catch {
			// An unreadable registry has no linked project to mount.
		}
	}
	if (include && !projects.has(include.workDirName)) projects.set(include.workDirName, include);
	return [...projects.values()].sort((left, right) => left.workDirName.localeCompare(right.workDirName));
}

/** The executor's private /work root plus bind mounts for its linked projects only. */
function executorContainerMounts(
	agentDir: string,
	executorId: string,
	include?: ExecutorMountProject,
): { root: string; extraMounts: ContainerBindMount[] } {
	const root = executorWorkRoot(agentDir, executorId);
	mkdirSync(root, { recursive: true, mode: 0o700 });
	const extraMounts: ContainerBindMount[] = [];
	for (const project of linkedMountProjects(agentDir, executorId, include)) {
		mkdirSync(project.workDir, { recursive: true });
		const destination = `/work/${project.workDirName}`;
		extraMounts.push({ source: project.workDir, destination });
		if (process.platform !== "win32" && project.workDir !== destination) {
			extraMounts.push({ source: project.workDir, destination: project.workDir });
		}
	}
	return { root, extraMounts };
}

export function readExecutorRecords(agentDir: string): ExecutorsFile {
	const path = executorsPath(agentDir);
	if (!existsSync(path)) return { executors: [] };
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8")) as ExecutorsFile;
		if (!Array.isArray(parsed.executors)) return { executors: [] };
		return parsed;
	} catch {
		return { executors: [] };
	}
}

export function writeExecutorRecords(agentDir: string, file: ExecutorsFile): void {
	const path = executorsPath(agentDir);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(file, null, "\t")}\n`, { mode: 0o600 });
}

function markExecutorWorkMountVersion(agentDir: string, id: string): void {
	const file = readExecutorRecords(agentDir);
	const record = file.executors.find((entry) => entry.id === id);
	if (!record || record.workMountVersion === 1) return;
	record.workMountVersion = 1;
	writeExecutorRecords(agentDir, file);
}

function hydrate(record: SentinelExecutorRecord): SentinelExecutor {
	return { ...record, container: containerNameFor(record.id), kind: "container" };
}

export function listExecutors(agentDir: string): SentinelExecutor[] {
	const records = readExecutorRecords(agentDir).executors.filter((entry) => entry.id !== LOCAL_EXECUTOR_ID);
	return [localExecutorWithEgress(agentDir), ...records.map(hydrate)];
}

export function findExecutor(agentDir: string, id: string): SentinelExecutor | undefined {
	if (id === LOCAL_EXECUTOR_ID) return localExecutorWithEgress(agentDir);
	const record = readExecutorRecords(agentDir).executors.find((entry) => entry.id === id);
	return record ? hydrate(record) : undefined;
}

/** The proxy one executor's container is created with, or null when it runs without one. */
export function executorProxySettings(agentDir: string, executor: SentinelExecutor): SentinelProxySettings | null {
	if (isLocalExecutor(executor)) return null;
	const settings = resolveProjectProxy(agentDir, executor.proxyId);
	if (!settings || settings.mode !== "subscription" || !executor.proxyNode) return settings;
	if (executor.proxyNode !== AUTO_NODE_TAG && !settings.nodes.some((node) => node.tag === executor.proxyNode))
		return settings;
	return { ...settings, nodeTag: executor.proxyNode };
}

/** The gateway sidecar container name of an executor, whether or not one exists yet. */
export function executorSidecarName(executor: SentinelExecutor): string {
	if (isLocalExecutor(executor)) return "";
	return singboxContainerNameFor(executor.id);
}

/** Number of projects currently linked to an executor. */
export function executorProjectCount(agentDir: string, executorId: string): number {
	const path = `${agentDir}/projects.json`;
	if (!existsSync(path)) return 0;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8")) as { projects?: Array<{ executorId?: string }> };
		return Array.isArray(parsed.projects)
			? parsed.projects.filter((project) => project.executorId === executorId).length
			: 0;
	} catch {
		return 0;
	}
}

async function prepareSidecar(
	agentDir: string,
	executor: SentinelExecutor,
): Promise<
	{ ok: true; sidecar?: string; configPath?: string; resolvConfPath?: string } | { ok: false; error: string }
> {
	if (isLocalExecutor(executor)) return { ok: true };
	const settings = executorProxySettings(agentDir, executor);
	if (executor.gateway) {
		const ready = await ensureGateway(agentDir, executor, settings);
		return ready.ok
			? { ok: true, sidecar: ready.sidecar, resolvConfPath: ready.resolvConfPath }
			: { ok: false, error: ready.error ?? t("网关启动失败") };
	}
	if (!proxyEnabled(settings)) return { ok: true };
	const sidecar = executorSidecarName(executor);
	if (settings.mode === "wireguard") {
		const written = writeProjectWireGuardConfig(agentDir, executor.id, settings.wireguard);
		if (!written.ok) return { ok: false, error: t("代理配置无法生成：{error}", { error: written.error }) };
		const resolver = writeProjectResolvConf(agentDir, executor.id, written.dns);
		if (!resolver.ok) return { ok: false, error: t("隧道 DNS 无法写入：{error}", { error: resolver.error }) };
		const up = await ensureWireGuardRunning(sidecar, written.path, SENTINEL_IMAGE, settings.wireguard.killSwitch);
		if (!up.ok) return { ok: false, error: t("代理容器启动失败：{error}", { error: up.error ?? "" }) };
		return { ok: true, sidecar, configPath: written.path, resolvConfPath: resolver.path };
	}
	if (settings.mode === "openvpn") {
		const written = writeProjectOpenVpnFiles(agentDir, executor.id, settings.openvpn);
		if (!written.ok) return { ok: false, error: t("代理配置无法生成：{error}", { error: written.error }) };
		const up = await ensureOpenVpnRunning(sidecar, written.files, SENTINEL_IMAGE);
		if (!up.ok) return { ok: false, error: t("代理容器启动失败：{error}", { error: up.error ?? "" }) };
		const dns = written.dns.length > 0 ? written.dns : await readPushedDnsWhenReady(written.files.pushedDnsPath);
		if (dns.length === 0) return { ok: true, sidecar, configPath: written.files.configPath };
		const resolver = writeProjectResolvConf(agentDir, executor.id, dns.join(", "));
		if (!resolver.ok) return { ok: false, error: t("隧道 DNS 无法写入：{error}", { error: resolver.error }) };
		return { ok: true, sidecar, configPath: written.files.configPath, resolvConfPath: resolver.path };
	}
	const written = await writeProjectProxyConfig(agentDir, executor.id, settings);
	if (!written.ok) return { ok: false, error: t("代理配置无法生成：{error}", { error: written.error }) };
	const up = await ensureSingboxRunning(sidecar, written.path, settings.image);
	if (!up.ok) return { ok: false, error: t("代理容器启动失败：{error}", { error: up.error ?? "" }) };
	return { ok: true, sidecar, configPath: written.path };
}

async function bringExecutorContainerUp(
	agentDir: string,
	executor: SentinelExecutor,
): Promise<{ ok: boolean; created: boolean; error?: string }> {
	if (isLocalExecutor(executor)) return { ok: true, created: false };
	try {
		await requireSecureWorker(agentDir, executor);
	} catch (error) {
		return { ok: false, created: false, error: error instanceof Error ? error.message : String(error) };
	}
	// Containers from before per-project mounts exposed the whole projects root.
	// Replace them on first use so only this executor's linked projects are visible.
	if (executor.workMountVersion !== 1) {
		const removed = await removeContainer(executor.container);
		if (!removed.ok) {
			return { ok: false, created: false, error: t("容器删除失败：{error}", { error: removed.error ?? "" }) };
		}
	}
	const prepared = await prepareSidecar(agentDir, executor);
	if (!prepared.ok) return { ok: false, created: false, error: prepared.error };
	const network = readContainerNetwork(agentDir);
	const { root: mountRoot, extraMounts } = executorContainerMounts(agentDir, executor.id);
	if (executor.gateway && prepared.sidecar) {
		const config = readNetworkSecurity(agentDir, executor.id);
		const health = config.mode === "allowlist" ? null : await checkSidecar(executor.container, prepared.sidecar, "");
		if (health?.exists && (!health.joined || health.netnsStale)) {
			const stopped = await stopContainer(executor.container);
			if (!stopped.ok) return { ok: false, created: false, error: stopped.error };
		}
		return ensureContainer(
			executor.container,
			mountRoot,
			network,
			prepared.sidecar,
			prepared.resolvConfPath,
			config.mode === "allowlist" ? "allowlist" : config.enabled,
			extraMounts,
		);
	}
	if (!prepared.sidecar || !prepared.configPath) {
		return ensureContainer(
			executor.container,
			mountRoot,
			network,
			undefined,
			prepared.resolvConfPath,
			false,
			extraMounts,
		);
	}
	let sidecar = prepared.sidecar;
	const health = await checkSidecar(executor.container, sidecar, prepared.configPath);
	const rebuild = !health.exists || health.netnsStale;
	if (rebuild && health.configStale) {
		const dropped = await removeSingboxContainer(sidecar);
		if (!dropped.ok) return { ok: false, created: false, error: dropped.error };
		const again = await prepareSidecar(agentDir, executor);
		if (!again.ok) return { ok: false, created: false, error: again.error };
		sidecar = again.sidecar ?? sidecar;
	} else if (rebuild) {
		const removed = await removeContainer(executor.container);
		if (!removed.ok) return { ok: false, created: false, error: removed.error };
	}
	return ensureContainer(executor.container, mountRoot, network, sidecar, prepared.resolvConfPath, false, extraMounts);
}

async function bringExecutorUp(
	agentDir: string,
	executor: SentinelExecutor,
	resumePaused = false,
): Promise<{ ok: boolean; created: boolean; error?: string }> {
	if (isLocalExecutor(executor)) return { ok: true, created: false };
	const ready = await bringExecutorContainerUp(agentDir, executor);
	if (!ready.ok) return ready;
	if (executor.workMountVersion !== 1) markExecutorWorkMountVersion(agentDir, executor.id);
	try {
		const state = await runDocker(["inspect", "-f", "{{.State.Running}} {{.State.Paused}}", executor.container], {
			timeoutMs: 15000,
		});
		if (state.code !== 0) throw new Error("无法验证容器运行状态");
		if (state.stdout.trim() === "true true") {
			if (!resumePaused) throw new Error("容器已暂停，请在执行器页显式启动或重建");
			const resumed = await runDocker(["unpause", executor.container], { timeoutMs: 15000 });
			if (resumed.code !== 0) throw new Error("容器恢复失败，请检查 Docker 状态");
		}
		await installProjectMitmCa(agentDir, executor);
		const hosts = await applyProjectContainerHosts(agentDir, executor);
		if (!hosts.ok) console.error("[container-hosts]", executor.container, hosts.error);
		if (readNetworkSecurity(agentDir, executor.id).mode === "allowlist")
			await ensureTrafficRuntime(agentDir, executor, executorSidecarName(executor));
		await installTrafficCa(agentDir, executor);
		await ensureContainerSecurityRuntime(agentDir, executor).catch((error: unknown) =>
			console.error("[container-security]", error),
		);
		return ready;
	} catch (error) {
		return { ...ready, ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

/** Register an executor: creates its container, gateway sidecar and host runtime. */
export async function addExecutor(
	agentDir: string,
	input: { id?: string; name: string; auto?: boolean; proxyId?: string | null; proxyNode?: string },
	initialProject?: ExecutorMountProject,
): Promise<{ executor?: SentinelExecutor; error?: string }> {
	const name = input.name.trim();
	if (!name) return { error: t("执行器名称不能为空") };
	if (input.id === LOCAL_EXECUTOR_ID || name === localExecutor().name) {
		return { error: t("本机执行器是内置执行器，不能创建同名或同 id 的执行器") };
	}
	const file = readExecutorRecords(agentDir);
	if (file.executors.some((entry) => entry.name === name && entry.id !== input.id)) {
		return { error: t("已存在同名执行器") };
	}
	if (!(await hasImage())) {
		return { error: t("工具镜像尚未构建，请先构建镜像后再创建执行器") };
	}
	const id = input.id ?? randomUUID();
	const record: SentinelExecutorRecord = {
		id,
		name,
		gateway: true,
		workMountVersion: 1,
		createdAt: new Date().toISOString(),
	};
	if (input.auto) record.auto = true;
	if (input.proxyId !== undefined) record.proxyId = input.proxyId;
	if (input.proxyNode?.trim()) record.proxyNode = input.proxyNode.trim();
	const executor = hydrate(record);
	const settings = executorProxySettings(agentDir, executor);
	if (proxyEnabled(settings) && !isTunnelMode(settings.mode)) {
		if (!(await hasSingboxImage(settings.image))) {
			return {
				error: t("代理镜像 {image} 尚未拉取，请先到「代理」页拉取镜像", { image: settings.image }),
			};
		}
	}
	const prepared = await prepareSidecar(agentDir, executor);
	const { root: mountRoot, extraMounts } = executorContainerMounts(agentDir, id, initialProject);
	const created = prepared.ok
		? await createContainer(
				executor.container,
				mountRoot,
				readContainerNetwork(agentDir),
				prepared.sidecar,
				prepared.resolvConfPath,
				readNetworkSecurity(agentDir, id).mode === "allowlist"
					? "allowlist"
					: readNetworkSecurity(agentDir, id).enabled,
				extraMounts,
			)
		: { ok: false, error: prepared.error };
	if (!created.ok) {
		await removeContainer(executor.container);
		await removeSingboxContainer(executorSidecarName(executor));
		rmSync(projectGatewayDir(agentDir, id), { recursive: true, force: true });
		rmSync(projectResolvConfPath(agentDir, id), { force: true });
		rmSync(projectProxyConfigPath(agentDir, id), { force: true });
		rmSync(projectWireGuardConfigPath(agentDir, id), { force: true });
		rmSync(projectOpenVpnConfigPath(agentDir, id), { force: true });
		rmSync(projectOpenVpnAuthPath(agentDir, id), { force: true });
		rmSync(projectOpenVpnHookPath(agentDir, id), { force: true });
		rmSync(projectOpenVpnPushedDnsPath(agentDir, id), { force: true });
		return { error: t("容器创建失败：{error}", { error: created.error ?? "" }) };
	}
	const latest = readExecutorRecords(agentDir);
	latest.executors.push(record);
	writeExecutorRecords(agentDir, latest);
	if (readNetworkSecurity(agentDir, id).mode === "allowlist")
		await ensureTrafficRuntime(agentDir, executor, executorSidecarName(executor));
	await installTrafficCa(agentDir, executor).catch((error: unknown) => console.error("[traffic]", error));
	return { executor };
}

/** Replace an executor's container, keeping its id, name and proxy/egress settings. */
export async function recreateExecutor(
	agentDir: string,
	id: string,
): Promise<{ executor?: SentinelExecutor; error?: string }> {
	if (id === LOCAL_EXECUTOR_ID) return { error: localUnsupported() };
	return withGatewayLock(`${agentDir}:${id}`, async () => {
		const file = readExecutorRecords(agentDir);
		const record = file.executors.find((entry) => entry.id === id);
		if (!record) return { error: t("执行器不存在") };
		const executor = hydrate(record);
		if (!(await hasImage())) {
			return { error: t("工具镜像尚未构建，请先构建镜像后再重建容器") };
		}
		const removed = await removeContainer(executor.container);
		if (!removed.ok) return { error: t("容器删除失败：{error}", { error: removed.error ?? "" }) };
		const sidecar = executorSidecarName(executor);
		await stopTrafficRuntime(agentDir, id, true);
		await stopContainerSecurityRuntime(agentDir, id, true);
		const removedSidecar = await removeSingboxContainer(sidecar);
		if (!removedSidecar.ok) return { error: t("代理容器删除失败：{error}", { error: removedSidecar.error ?? "" }) };
		record.gateway = true;
		record.workMountVersion = 1;
		const prepared = await prepareSidecar(agentDir, executor);
		if (!prepared.ok) return { error: prepared.error };
		const { root: mountRoot, extraMounts } = executorContainerMounts(agentDir, id);
		const created = await createContainer(
			executor.container,
			mountRoot,
			readContainerNetwork(agentDir),
			prepared.sidecar,
			prepared.resolvConfPath,
			readNetworkSecurity(agentDir, id).mode === "allowlist"
				? "allowlist"
				: readNetworkSecurity(agentDir, id).enabled,
			extraMounts,
		);
		if (!created.ok) return { error: t("容器重建失败：{error}", { error: created.error ?? "" }) };
		try {
			await installProjectMitmCa(agentDir, executor);
			const hosts = await applyProjectContainerHosts(agentDir, executor);
			if (!hosts.ok) console.error("[container-hosts]", executor.container, hosts.error);
			if (readNetworkSecurity(agentDir, id).mode === "allowlist")
				await ensureTrafficRuntime(agentDir, executor, executorSidecarName(executor));
			await installTrafficCa(agentDir, executor);
			await ensureContainerSecurityRuntime(agentDir, executor).catch((error: unknown) =>
				console.error("[container-security]", error),
			);
		} catch (error) {
			return { error: error instanceof Error ? error.message : String(error) };
		}
		delete record.manualStop;
		writeExecutorRecords(agentDir, file);
		return { executor };
	});
}

/**
 * Rebuild an existing executor container after its linked project set changes.
 * Only projects currently linked to the executor are bind-mounted under /work.
 * A deliberately stopped executor keeps its stopped state; its old container is
 * removed and recreated with the new mounts on the next explicit start.
 */
export async function syncExecutorWorkMounts(agentDir: string, id: string): Promise<{ ok: boolean; error?: string }> {
	if (id === LOCAL_EXECUTOR_ID) return { ok: true };
	const executor = findExecutor(agentDir, id);
	if (!executor || executor.kind === "local") return { ok: true };
	const state = (await containerStates()).get(executor.container);
	if (!state) return { ok: true };
	if (executor.manualStop) {
		const removed = await removeContainer(executor.container);
		if (!removed.ok) return { ok: false, error: t("容器删除失败：{error}", { error: removed.error ?? "" }) };
		return { ok: true };
	}
	const recreated = await recreateExecutor(agentDir, id);
	return recreated.error ? { ok: false, error: recreated.error } : { ok: true };
}

/** Rename an executor; container, gateway and runtimes keep their identity. */
export function renameExecutor(
	agentDir: string,
	id: string,
	input: string,
): Promise<{ executor?: SentinelExecutor; error?: string }> {
	if (id === LOCAL_EXECUTOR_ID) return Promise.resolve({ error: localUnsupported() });
	return withGatewayLock(`${agentDir}:${id}`, async () => {
		const file = readExecutorRecords(agentDir);
		const record = file.executors.find((entry) => entry.id === id);
		if (!record) return { error: t("执行器不存在") };
		const name = input.trim();
		if (!name) return { error: t("执行器名称不能为空") };
		if (file.executors.some((entry) => entry.id !== id && entry.name === name)) {
			return { error: t("已存在同名执行器") };
		}
		record.name = name;
		writeExecutorRecords(agentDir, file);
		return { executor: hydrate(record) };
	});
}

export function recordExecutorEgressIp(agentDir: string, id: string, result: ProjectEgressIp): void {
	if (id === LOCAL_EXECUTOR_ID) throw new Error(localUnsupported());
	const file = readExecutorRecords(agentDir);
	const record = file.executors.find((entry) => entry.id === id);
	if (!record) throw new Error(t("执行器不存在"));
	record.egressIp = result;
	writeExecutorRecords(agentDir, file);
}

/** Verify an executor is usable, starting or recreating its container when needed. */
export async function ensureExecutorReady(agentDir: string, executorId: string): Promise<boolean> {
	if (executorId === LOCAL_EXECUTOR_ID) return true;
	return withGatewayLock(`${agentDir}:${executorId}`, async () => {
		const current = findExecutor(agentDir, executorId);
		if (!current) return false;
		if (current.manualStop) return false;
		return (await bringExecutorUp(agentDir, current)).ok;
	});
}

/** Stop an executor container and remember that it was intentional. */
export async function stopExecutor(
	agentDir: string,
	id: string,
): Promise<{ executor?: SentinelExecutor; error?: string }> {
	if (id === LOCAL_EXECUTOR_ID) return { error: localUnsupported() };
	return withGatewayLock(`${agentDir}:${id}`, async () => {
		const file = readExecutorRecords(agentDir);
		const record = file.executors.find((entry) => entry.id === id);
		if (!record) return { error: t("执行器不存在") };
		const executor = hydrate(record);
		const stopped = await stopContainer(executor.container);
		if (!stopped.ok && stopped.error) return { error: t("容器停止失败：{error}", { error: stopped.error }) };
		await stopContainerSecurityRuntime(agentDir, id);
		if (record.gateway || proxyEnabled(executorProxySettings(agentDir, executor))) {
			await stopTrafficRuntime(agentDir, id);
			await stopSingboxContainer(executorSidecarName(executor));
		}
		record.manualStop = true;
		writeExecutorRecords(agentDir, file);
		return { executor };
	});
}

/** Start an executor again, creating its container when it no longer exists. */
export async function startExecutor(
	agentDir: string,
	id: string,
): Promise<{ executor?: SentinelExecutor; created?: boolean; error?: string }> {
	if (id === LOCAL_EXECUTOR_ID) return { error: localUnsupported() };
	return withGatewayLock(`${agentDir}:${id}`, async () => {
		const file = readExecutorRecords(agentDir);
		const record = file.executors.find((entry) => entry.id === id);
		if (!record) return { error: t("执行器不存在") };
		const executor = hydrate(record);
		const ready = await bringExecutorUp(agentDir, executor, true);
		if (!ready.ok) return { error: t("容器启动失败：{error}", { error: ready.error ?? "" }) };
		delete record.manualStop;
		writeExecutorRecords(agentDir, file);
		return { executor, created: ready.created };
	});
}

/** Remove an executor's container pair and stop its runtimes, keeping the record stopped. */
export async function removeExecutorContainer(
	agentDir: string,
	id: string,
): Promise<{ executor?: SentinelExecutor; error?: string }> {
	if (id === LOCAL_EXECUTOR_ID) return { error: localUnsupported() };
	return withGatewayLock(`${agentDir}:${id}`, async () => {
		const file = readExecutorRecords(agentDir);
		const record = file.executors.find((entry) => entry.id === id);
		if (!record) return { error: t("执行器不存在") };
		const executor = hydrate(record);
		const removed = await removeContainer(executor.container);
		if (!removed.ok) return { error: t("容器删除失败：{error}", { error: removed.error ?? "" }) };
		await removeSingboxContainer(executorSidecarName(executor));
		await stopTrafficRuntime(agentDir, id, true);
		await stopContainerSecurityRuntime(agentDir, id, true);
		record.manualStop = true;
		writeExecutorRecords(agentDir, file);
		return { executor };
	});
}

/** Remove an executor and the runtime data it owns; refuses while projects still link it. */
export async function removeExecutor(
	agentDir: string,
	id: string,
): Promise<{ removed?: SentinelExecutor; error?: string }> {
	if (id === LOCAL_EXECUTOR_ID) return { error: localUnsupported() };
	return withGatewayLock(`${agentDir}:${id}`, async () => {
		const file = readExecutorRecords(agentDir);
		const index = file.executors.findIndex((entry) => entry.id === id);
		if (index < 0) return { error: t("执行器不存在") };
		const record = file.executors[index];
		if (!record) return { error: t("执行器不存在") };
		const linked = executorProjectCount(agentDir, id);
		if (linked > 0) {
			return { error: t("执行器仍关联 {count} 个项目，请先解绑或切换这些项目", { count: linked }) };
		}
		const executor = hydrate(record);
		const removed = await removeContainer(executor.container);
		if (!removed.ok) return { error: t("容器删除失败：{error}", { error: removed.error ?? "" }) };
		await removeSingboxContainer(executorSidecarName(executor));
		await stopTrafficRuntime(agentDir, id, true);
		await stopContainerSecurityRuntime(agentDir, id, true);
		await runDocker(["rm", "-f", `${containerPrefix()}mitm-${id}`], { timeoutMs: 20000 }).catch(() => undefined);
		rmSync(join(agentDir, "mitm", id), { recursive: true, force: true });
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
		rmSync(executorWorkRoot(agentDir, id), { recursive: true, force: true });
		deleteProjectHostEntries(agentDir, id);
		file.executors.splice(index, 1);
		writeExecutorRecords(agentDir, file);
		return { removed: executor };
	});
}

/** Point one executor at a proxy profile, or clear the choice. */
export function setExecutorProxy(
	agentDir: string,
	id: string,
	proxyId: string | null | undefined,
	proxyNode?: string,
): { executor?: SentinelExecutor; error?: string } {
	if (id === LOCAL_EXECUTOR_ID) return { error: localUnsupported() };
	const file = readExecutorRecords(agentDir);
	const record = file.executors.find((entry) => entry.id === id);
	if (!record) return { error: t("执行器不存在") };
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
	writeExecutorRecords(agentDir, file);
	return { executor: hydrate(record) };
}

/** Apply first, then persist the choice; rejected changes do not replace it. */
export function changeExecutorProxy(
	agentDir: string,
	id: string,
	proxyId: string | null | undefined,
	proxyNode?: string,
): Promise<{ executor?: SentinelExecutor; error?: string; applied?: boolean }> {
	if (id === LOCAL_EXECUTOR_ID) return Promise.resolve({ error: localUnsupported() });
	return withGatewayLock(`${agentDir}:${id}`, async () => {
		const record = readExecutorRecords(agentDir).executors.find((entry) => entry.id === id);
		if (!record) return { error: t("执行器不存在") };
		const executor = hydrate(record);
		try {
			await requireSecureWorker(agentDir, executor);
		} catch (error) {
			return { error: error instanceof Error ? error.message : String(error) };
		}
		const next: SentinelExecutor = { ...executor, proxyId, proxyNode };
		const settings = executorProxySettings(agentDir, next);
		if (proxyId && !resolveProjectProxy(agentDir, proxyId)) return { error: t("代理不存在") };
		if (
			proxyNode &&
			proxyNode !== AUTO_NODE_TAG &&
			settings?.mode === "subscription" &&
			!settings.nodes.some((node) => node.tag === proxyNode)
		)
			return { error: t("节点不存在") };
		if (record.gateway && !record.manualStop) {
			const ready = await ensureGateway(agentDir, next, settings);
			if (!ready.ok) return { error: ready.error };
		}
		return {
			...setExecutorProxy(agentDir, id, proxyId, proxyNode),
			applied: Boolean(record.gateway && !record.manualStop),
		};
	});
}

/** Profile refreshes and default changes reach each running persistent gateway. */
export async function refreshExecutorGateways(agentDir: string): Promise<string[]> {
	const errors: string[] = [];
	for (const executor of listExecutors(agentDir)) {
		if (isLocalExecutor(executor)) continue;
		if (!executor.gateway || executor.manualStop) continue;
		const result = await withGatewayLock(`${agentDir}:${executor.id}`, async () => {
			const current = findExecutor(agentDir, executor.id);
			if (!current?.gateway || current.manualStop) return { ok: true };
			try {
				await requireSecureWorker(agentDir, current);
			} catch (error) {
				return { ok: false, error: error instanceof Error ? error.message : String(error) };
			}
			return ensureGateway(agentDir, current, executorProxySettings(agentDir, current));
		});
		if (!result.ok) errors.push(`${executor.name}: ${result.error}`);
	}
	return errors;
}

/** Drop a deleted profile from every executor that pointed at it. */
export function clearProxyFromExecutors(agentDir: string, proxyId: string): void {
	const file = readExecutorRecords(agentDir);
	let touched = false;
	for (const executor of file.executors) {
		if (executor.proxyId !== proxyId) continue;
		delete executor.proxyId;
		delete executor.proxyNode;
		touched = true;
	}
	if (touched) writeExecutorRecords(agentDir, file);
}

/** Whether either container of the executor pair still exists for this account. */
export function executorContainerNames(executor: SentinelExecutor): string[] {
	if (isLocalExecutor(executor)) return [];
	return [executor.container, singboxContainerNameFor(executor.id)];
}

/** Used by project-level network security updates: run the worker containment with the owner id. */
export async function containExecutorWorker(executor: SentinelExecutor): Promise<void> {
	if (isLocalExecutor(executor)) return;
	await containWorker(executor.container);
}
