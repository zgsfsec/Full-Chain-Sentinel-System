import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { domainToASCII } from "node:url";
import { ROUTED_WORKER_CAPABILITIES, SECURE_WORKER_FILE_CAPABILITIES } from "./container-network.ts";
import { runDocker } from "./docker.ts";
import { EGRESS_RUNTIME } from "./egress-runtime.ts";
import { NETWORK_SECURITY_RUNTIME } from "./network-security-runtime.ts";
import { readNetworkChanges } from "./network-security-store.ts";
import type { NetworkSecurityConfig, NetworkSecurityRule, NetworkSecurityStatus } from "./network-security-types.ts";
import { singboxContainerNameFor } from "./singbox.ts";

const DEFAULT: NetworkSecurityConfig = { enabled: false, allow: [] };

function configPath(agentDir: string, id: string): string {
	if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new Error("项目 ID 无效");
	return join(agentDir, "network-security", `${id}.json`);
}

export function validateNetworkSecurity(value: unknown): NetworkSecurityConfig {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("网络安全配置格式错误");
	const raw = value as Partial<NetworkSecurityConfig>;
	if (raw.mode !== undefined && raw.mode !== "private" && raw.mode !== "allowlist") throw new Error("出网模式无效");
	if (raw.allowPrivate !== undefined && typeof raw.allowPrivate !== "boolean") throw new Error("内网组开关无效");
	if (raw.agentAdditions !== undefined && !["auto", "approval"].includes(raw.agentAdditions))
		throw new Error("白名单审批模式无效");
	if (typeof raw.enabled !== "boolean" || !Array.isArray(raw.allow) || raw.allow.length > 100)
		throw new Error("需要开关及最多 100 条白名单");
	const allow: NetworkSecurityRule[] = raw.allow.map((item: unknown) => {
		if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("白名单格式错误");
		const rule = item as Partial<NetworkSecurityRule>;
		if (
			typeof rule.cidr !== "string" ||
			typeof rule.ports !== "string" ||
			!["tcp", "udp", "any"].includes(rule.protocol ?? "")
		)
			throw new Error("白名单格式错误");
		let cidr = rule.cidr.trim();
		const [address, mask, extra] = cidr.split("/");
		const family = isIP(address);
		if (!family && raw.mode === "allowlist") {
			const wildcard = cidr.startsWith("*.");
			const domain = domainToASCII(wildcard ? cidr.slice(2) : cidr)
				.toLowerCase()
				.replace(/\.$/, "");
			if (
				!domain ||
				domain.length > 253 ||
				!domain.includes(".") ||
				!domain.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
				/^[0-9.]+$/.test(domain) ||
				/[\s/:@?#\\]/.test(cidr)
			)
				throw new Error("白名单需要有效域名、*.域名、IP 或 CIDR");
			cidr = `${wildcard ? "*." : ""}${domain}`;
		} else if (
			!family ||
			address.includes("%") ||
			extra !== undefined ||
			(mask !== undefined && (!/^\d{1,3}$/.test(mask) || Number(mask) > (family === 4 ? 32 : 128)))
		)
			throw new Error("白名单必须是有效 IP 或 CIDR，不能填写域名");
		const ports = rule.ports.trim();
		if (ports) {
			if (rule.protocol === "any" || !/^\d{1,5}(-\d{1,5})?$/.test(ports))
				throw new Error("端口需要 TCP/UDP，格式为 443 或 8000-8100");
			const [first, last = first] = ports.split("-").map(Number);
			if (first < 1 || last > 65535 || first > last) throw new Error("端口范围应为 1–65535");
		}
		return { cidr, protocol: rule.protocol as NetworkSecurityRule["protocol"], ports };
	});
	return {
		enabled: raw.enabled,
		allow,
		...(raw.mode !== undefined ? { mode: raw.mode } : {}),
		...(raw.allowPrivate !== undefined ? { allowPrivate: raw.allowPrivate } : {}),
		...(raw.agentAdditions !== undefined ? { agentAdditions: raw.agentAdditions } : {}),
	};
}

/** A corrupt existing file must never silently disable protection. */
export function readNetworkSecurity(agentDir: string, id: string): NetworkSecurityConfig {
	const file = configPath(agentDir, id);
	if (!existsSync(file)) return structuredClone(DEFAULT);
	return validateNetworkSecurity(JSON.parse(readFileSync(file, "utf8")));
}

export function writeNetworkSecurity(agentDir: string, id: string, config: NetworkSecurityConfig): void {
	const path = configPath(agentDir, id);
	mkdirSync(join(agentDir, "network-security"), { recursive: true, mode: 0o700 });
	writeFileSync(`${path}.tmp`, JSON.stringify(validateNetworkSecurity(config)), { mode: 0o600 });
	renameSync(`${path}.tmp`, path);
}

/** Includes host-connected subnets, even when a LAN uses globally routed IPv6. */
export function stageNetworkSecurity(agentDir: string, id: string): void {
	const config = readNetworkSecurity(agentDir, id);
	const hostNetworks = [
		...new Set(
			Object.values(networkInterfaces()).flatMap((entries) =>
				(entries ?? [])
					.filter((entry) => !entry.internal && entry.cidr && !entry.address.includes("%"))
					.map((entry) => entry.cidr),
			),
		),
	].sort();
	const directory = join(agentDir, "gateways", id);
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	for (const [name, source] of [
		["security.py", NETWORK_SECURITY_RUNTIME],
		["egress.py", EGRESS_RUNTIME],
	]) {
		writeFileSync(join(directory, `${name}.tmp`), source, { mode: 0o600 });
		renameSync(join(directory, `${name}.tmp`), join(directory, name));
	}
	writeFileSync(join(directory, "security.json.tmp"), JSON.stringify({ ...config, hostNetworks }), { mode: 0o600 });
	renameSync(join(directory, "security.json.tmp"), join(directory, "security.json"));
}

/** Never grant a worker a way to change firewall rules or forge service groups. */
export async function hardenedWorker(
	container: string,
	gateway: string,
	docker = runDocker,
	routed = false,
): Promise<boolean> {
	const state = await docker(["inspect", "--format", "{{json .}}", container], { timeoutMs: 15000 });
	if (state.code !== 0) return false;
	const gatewayId = await docker(["inspect", "--format", "{{.Id}}", gateway], { timeoutMs: 15000 });
	try {
		const info = JSON.parse(state.stdout) as {
			Config?: { User?: string; Labels?: Record<string, string> };
			HostConfig?: {
				Privileged?: boolean;
				CapAdd?: string[];
				CapDrop?: string[];
				SecurityOpt?: string[];
				NetworkMode?: string;
				PidMode?: string;
				Devices?: unknown[];
			};
			Mounts?: { Destination?: string }[];
		};
		const host = info.HostConfig;
		return Boolean(
			host &&
				!host.Privileged &&
				host.CapAdd?.every((capability) =>
					(routed ? ROUTED_WORKER_CAPABILITIES : SECURE_WORKER_FILE_CAPABILITIES).some(
						(allowed) => allowed === capability,
					),
				) !== false &&
				host.CapDrop?.includes("ALL") &&
				host.SecurityOpt?.some((item) => item === "no-new-privileges" || item === "no-new-privileges:true") &&
				(routed
					? host.NetworkMode === "none" && info.Config?.Labels?.["sentinel.egress"] === "routed-v1"
					: host.NetworkMode === `container:${gateway}` ||
						(gatewayId.code === 0 && host.NetworkMode === `container:${gatewayId.stdout.trim()}`)) &&
				!host.PidMode &&
				!host.Devices?.length &&
				info.Config?.User === "0:0" &&
				!info.Mounts?.some(
					(item) =>
						item.Destination?.includes("docker.sock") ||
						item.Destination === "/etc/sentinel-gateway" ||
						item.Destination === "/traffic",
				),
		);
	} catch {
		return false;
	}
}

export async function applyGatewaySecurity(
	agentDir: string,
	id: string,
	container?: string,
	docker = runDocker,
): Promise<void> {
	// Populating chains is not atomic across IPv4/IPv6 and the two tables.
	// Freeze work for that interval, including readiness and proxy refresh paths.
	const work = container
		? await docker(["inspect", "-f", "{{.State.Running}} {{.State.Paused}}", container], { timeoutMs: 15000 })
		: undefined;
	const pause = work?.code === 0 && work.stdout.trim() === "true false" && readNetworkSecurity(agentDir, id).enabled;
	if (pause && container) await containWorker(container, docker);
	stageNetworkSecurity(agentDir, id);
	const gateway = singboxContainerNameFor(id);
	const runtime = readNetworkSecurity(agentDir, id).mode === "allowlist" ? "egress.py" : "security.py";
	const result = await docker(
		["exec", "--user", "0:65530", gateway, "python3", `/etc/sentinel-gateway/${runtime}`, "apply"],
		{ timeoutMs: 60000 },
	);
	if (result.code !== 0) throw new Error("网关安全规则应用失败，项目保持暂停；请检查网关日志");
	const watch = await docker(
		["exec", "-d", "--user", "0:65530", gateway, "python3", `/etc/sentinel-gateway/${runtime}`, "watch"],
		{ timeoutMs: 15000 },
	);
	if (watch.code !== 0) throw new Error("网关安全守护启动失败，项目保持暂停");
	let ready = false;
	for (let attempt = 0; attempt < 5; attempt++) {
		const check = await docker(
			[
				"exec",
				"--user",
				"0:65530",
				gateway,
				"python3",
				`/etc/sentinel-gateway/${runtime}`,
				"status",
				JSON.stringify(readNetworkSecurity(agentDir, id)),
			],
			{ timeoutMs: 60000 },
		);
		if (check.code === 0) {
			ready = true;
			break;
		}
	}
	if (!ready) throw new Error("网关安全守护未就绪，项目保持暂停");
	if (pause && container) {
		const resumed = await docker(["unpause", container], { timeoutMs: 15000 });
		if (resumed.code !== 0) throw new Error("安全配置已生效，但容器恢复失败");
	}
}

/** Pause first; stop is the fallback when Docker cannot freeze the container. */
export async function containWorker(container: string, docker = runDocker): Promise<void> {
	const paused = await docker(["pause", container], { timeoutMs: 15000 });
	if (paused.code === 0 || paused.stderr.includes("already paused")) return;
	const stopped = await docker(["stop", "--time", "1", container], { timeoutMs: 15000 });
	if (stopped.code !== 0) throw new Error("无法暂停或停止项目容器，隔离未生效，请立即检查 Docker");
}

/** A legacy container cannot gain a smaller capability set through docker update. */
export async function requireSecureWorker(
	agentDir: string,
	project: { id: string; container: string; gateway?: boolean },
	docker = runDocker,
): Promise<void> {
	const config = readNetworkSecurity(agentDir, project.id);
	if (!config.enabled && config.mode !== "allowlist") {
		// Projects that never staged a routed worker need no Docker inspection.
		if (!existsSync(join(agentDir, "gateways", project.id, "worker-resolv.conf"))) return;
		const label = await docker(["inspect", "-f", '{{index .Config.Labels "sentinel.egress"}}', project.container], {
			timeoutMs: 15000,
		});
		if (label.code !== 0 || label.stdout.trim() !== "routed-v1") return;
		const running = await docker(["inspect", "-f", "{{.State.Running}}", project.container], { timeoutMs: 15000 });
		if (running.code === 0 && running.stdout.trim() === "true") await containWorker(project.container, docker);
		throw new Error("出网模式已变更，请在项目页重建容器；/work 保留，容器内安装会清除");
	}
	const state = await docker(["inspect", "-f", "{{.State.Running}}", project.container], { timeoutMs: 15000 });
	if (state.code !== 0) {
		if (project.gateway && /no such (object|container)/i.test(state.stderr)) return;
		throw new Error("无法验证项目容器状态，禁止启动");
	}
	if (
		!project.gateway ||
		!(await hardenedWorker(
			project.container,
			singboxContainerNameFor(project.id),
			docker,
			config.mode === "allowlist",
		))
	) {
		if (state.stdout.trim() === "true") await containWorker(project.container, docker);
		throw new Error(
			"禁止内网连接已开启：现有工作容器权限或网络不符合要求，请在「项目」页重建容器；构建镜像或重启不会更新容器权限。/work 保留，容器内安装会清除",
		);
	}
}

export async function networkSecurityStatus(
	agentDir: string,
	project: { id: string; container: string; gateway?: boolean },
	docker = runDocker,
): Promise<NetworkSecurityStatus> {
	const config = readNetworkSecurity(agentDir, project.id);
	const base = { projectId: project.id, config, requests: readNetworkChanges(agentDir, project.id) };
	if (!config.enabled) return { ...base, state: "disabled", detail: "未开启内网连接限制" };
	const state = await docker(["inspect", "-f", "{{.State.Running}} {{.State.Paused}}", project.container], {
		timeoutMs: 15000,
	});
	if (state.code !== 0 || !state.stdout.startsWith("true"))
		return { ...base, state: "stopped", detail: "容器未运行，启动前将检查并应用安全规则" };
	if (
		!project.gateway ||
		!(await hardenedWorker(
			project.container,
			singboxContainerNameFor(project.id),
			docker,
			config.mode === "allowlist",
		))
	)
		return {
			...base,
			state: "blocked",
			detail:
				state.stdout.trim() === "true true"
					? "工作容器已暂停，仍使用旧权限。请先保存开启内网限制，再到「项目」页重建容器；构建镜像或重启无效。容器内安装会清除，/work 保留"
					: "隔离未生效，现有容器仍在运行。请停止并在项目页重建；容器内安装会清除，/work 保留",
		};
	if (config.mode === "allowlist") {
		const link = await docker(["exec", singboxContainerNameFor(project.id), "ip", "link", "show", "s-worker"], {
			timeoutMs: 15000,
		});
		if (link.code !== 0)
			return { ...base, state: "blocked", detail: "工作容器隔离链路未就绪，请在项目页启动或重建容器" };
	}
	const check = await docker(
		[
			"exec",
			"--user",
			"0:65530",
			singboxContainerNameFor(project.id),
			"python3",
			config.mode === "allowlist" ? "/etc/sentinel-gateway/egress.py" : "/etc/sentinel-gateway/security.py",
			"status",
			JSON.stringify(config),
		],
		{ timeoutMs: 60000 },
	);
	if (check.code !== 0 || state.stdout.trim() !== "true false")
		return { ...base, state: "blocked", detail: "安全规则尚未验证或容器已暂停，请重新应用配置后检查" };
	return { ...base, state: "protected", detail: "网关拦截和容器权限收紧均已生效" };
}
