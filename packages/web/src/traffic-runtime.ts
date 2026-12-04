/** Automatic traffic capture is isolated from the operator's manual MITM service. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { containerPrefix, recordConsoleExec, runDocker, SENTINEL_IMAGE } from "./docker.ts";
import { installProjectCa } from "./mitm-certificate.ts";
import { MitmError } from "./mitm-store.ts";
import { readNetworkSecurity } from "./network-security.ts";
import { readReplaydBinary, replaydArchFromUname, replaydBinaryHint } from "./replayd-binary.ts";
import type { TrafficConfig } from "./traffic-types.ts";

export function trafficDirectory(agentDir: string, id: string): string {
	if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new MitmError("流量项目 ID 无效。");
	return join(agentDir, "traffic", id);
}

export function trafficContainer(id: string): string {
	return `${containerPrefix()}traffic-${id}`;
}

export function trafficOwner(agentDir: string, id: string): string {
	return createHash("sha256")
		.update(resolve(trafficDirectory(agentDir, id)))
		.digest("hex");
}

/** Lifecycle cleanup must not stop a container owned by another console. */
export async function stopTrafficRuntime(
	agentDir: string,
	id: string,
	remove = false,
	docker: typeof runDocker = runDocker,
): Promise<void> {
	const name = trafficContainer(id);
	const state = await docker(["inspect", "--format", '{{index .Config.Labels "sentinel.traffic.owner"}}', name]);
	if (state.code !== 0 || state.stdout.trim() !== trafficOwner(agentDir, id)) return;
	await docker(remove ? ["rm", "-f", name] : ["stop", "--time", "10", name]);
}

export function readTrafficConfig(agentDir: string, id: string): TrafficConfig {
	const path = join(trafficDirectory(agentDir, id), "config.json");
	const raw: unknown = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
	return validateTrafficConfig(raw);
}

export function validateTrafficConfig(value: unknown): TrafficConfig {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new MitmError("流量配置格式错误。");
	const raw = value as Partial<TrafficConfig>;
	if (
		Object.entries(raw).some(
			([name, field]) =>
				["enabled", "recordOtherProtocols", "maxCaptureMb", "retentionDays", "maxStorageGb"].includes(name) &&
				field === null,
		)
	)
		throw new MitmError("流量配置字段不能为 null。");
	const config = {
		enabled: raw.enabled === undefined ? false : raw.enabled,
		recordOtherProtocols: raw.recordOtherProtocols === undefined ? false : raw.recordOtherProtocols,
		maxCaptureMb: raw.maxCaptureMb === undefined ? 2 : raw.maxCaptureMb,
		retentionDays: raw.retentionDays === undefined ? 30 : raw.retentionDays,
		maxStorageGb: raw.maxStorageGb === undefined ? 10 : raw.maxStorageGb,
	};
	if (typeof config.enabled !== "boolean") throw new MitmError("记录开关应为布尔值。");
	if (typeof config.recordOtherProtocols !== "boolean") throw new MitmError("其他协议开关应为布尔值。");
	for (const [name, number, maximum] of [
		["单侧报文上限", config.maxCaptureMb, 32],
		["保留天数", config.retentionDays, 3650],
		["存储上限", config.maxStorageGb, 10240],
	] as const) {
		if (!Number.isInteger(number) || number < 1 || number > maximum)
			throw new MitmError(`${name}应为 1–${maximum} 的整数。`);
	}
	return config;
}

export function writeTrafficConfig(agentDir: string, id: string, config: TrafficConfig): void {
	const directory = trafficDirectory(agentDir, id);
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const path = join(directory, "config.json");
	writeFileSync(`${path}.tmp`, JSON.stringify(config), { mode: 0o600 });
	renameSync(`${path}.tmp`, path);
}

export const TRAFFIC_CONTROL_SCRIPT = `import http.client, json, socket, sys
class UnixConnection(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(25)
        self.sock.connect("/traffic/data/control.sock")
connection = UnixConnection("localhost", timeout=25)
connection.request(sys.argv[1], sys.argv[2], sys.argv[3], {"Content-Type": "application/json"})
response = connection.getresponse()
body = response.read()
if response.status != 200:
    raise RuntimeError("traffic control failed: " + str(response.status))
print(body.decode())
`;

// Installed in existing gateways as well: updating a running shell script does
// not replace the loop that PID 1 has already parsed.
export const TRAFFIC_WATCHDOG = `set -eu
root=/run/sentinel-gateway
mkdir -p "$root"
if [ -f "$root/traffic-watchdog.pid" ] && kill -0 "$(cat "$root/traffic-watchdog.pid")" 2>/dev/null; then exit 0; fi
echo $$ > "$root/traffic-watchdog.pid"
while :; do
  if [ ! -d "$root/switching" ] && ! curl -fsS --max-time 1 http://127.0.0.1:18081/ >/dev/null 2>&1; then
    for table in iptables ip6tables; do
      "$table" -w 2 -t nat -D OUTPUT -j SENTINEL_TRAFFIC 2>/dev/null || true
      "$table" -w 2 -t mangle -D OUTPUT -j SENTINEL_CONNECT 2>/dev/null || true
      "$table" -w 2 -t mangle -D OUTPUT -j SENTINEL_FLOW_OUT 2>/dev/null || true
      "$table" -w 2 -t mangle -D INPUT -j SENTINEL_FLOW_IN 2>/dev/null || true
    done
  fi
  sleep 1
done
`;

export async function trafficControl(
	id: string,
	method: "GET" | "POST",
	path: "/status" | "/delete",
	body: unknown = {},
	docker: typeof runDocker = runDocker,
): Promise<string> {
	const result = await docker(
		["exec", trafficContainer(id), "python3", "-c", TRAFFIC_CONTROL_SCRIPT, method, path, JSON.stringify(body)],
		{ timeoutMs: 30000 },
	);
	if (result.code !== 0) throw new MitmError("流量服务不可用，连接将继续使用当前出口；请检查流量服务状态。", 503);
	return result.stdout;
}

/** Called under the gateway lock; failures keep the selected egress usable. */
export async function ensureTrafficRuntime(
	agentDir: string,
	project: { id: string; container: string },
	gateway: string,
	docker: typeof runDocker = runDocker,
): Promise<void> {
	if (readNetworkSecurity(agentDir, project.id).mode === "allowlist") {
		// Capture sockets in the worker namespace; the external gateway still
		// filters both original raw traffic and the capture service's real exit.
		gateway = project.container;
		const worker = await docker(["inspect", "-f", "{{.State.Running}} {{.State.Paused}}", gateway], {
			timeoutMs: 15000,
		});
		if (worker.code !== 0 || worker.stdout.trim() !== "true false") return;
	}
	const root = trafficDirectory(agentDir, project.id);
	mkdirSync(join(root, "data"), { recursive: true, mode: 0o700 });
	const errorPath = join(root, "runtime-error.json");
	try {
		// The gateway lock excludes a live switch; recover a marker left by a host crash.
		rmSync(join(root, "switching"), { force: true });
		const config = readTrafficConfig(agentDir, project.id);
		writeTrafficConfig(agentDir, project.id, config);
		// Existing histories still need retention maintenance while auditing is off.
		if (!config.enabled && !existsSync(join(root, "data", "replayd.db"))) return;
		const watchdogEnv: string[] = [];
		if (gateway === project.container) {
			const execId = randomUUID();
			recordConsoleExec({
				type: "start",
				container: project.container,
				kind: "exec",
				id: execId,
				command: `nohup sh -c ${TRAFFIC_WATCHDOG}`,
			});
			watchdogEnv.push("-e", `SENTINEL_EXEC_ID=${execId}`);
		}
		const watchdog = await docker([
			"exec",
			"-d",
			"--user",
			"0:65530",
			...watchdogEnv,
			gateway,
			"sh",
			"-c",
			TRAFFIC_WATCHDOG,
		]);
		if (watchdog.code !== 0) throw new Error("无法启动流量旁路守护，暂不启用捕获。");
		const architecture = await docker(["image", "inspect", "--format", "{{.Architecture}}", SENTINEL_IMAGE]);
		const arch = replaydArchFromUname(architecture.stdout);
		if (!arch) throw new Error("流量服务需要 Linux amd64 / arm64 工具镜像。");
		const binary = readReplaydBinary(arch);
		if (!binary) throw new Error(replaydBinaryHint(arch));
		const gatewayState = await docker(["inspect", "--format", "{{.Id}} {{.State.StartedAt}}", gateway]);
		if (gatewayState.code !== 0) throw new Error("项目网关尚未就绪。");
		const hash = createHash("sha256").update(`${binary.sha256}:${gatewayState.stdout}`).digest("hex");
		const name = trafficContainer(project.id);
		const owner = trafficOwner(agentDir, project.id);
		const state = await docker([
			"inspect",
			"--format",
			'{{.State.Running}} {{index .Config.Labels "sentinel.traffic.hash"}} {{index .Config.Labels "sentinel.traffic.owner"}}',
			name,
		]);
		if (state.code === 0 && state.stdout.trim() === `true ${hash} ${owner}`) {
			await trafficControl(project.id, "GET", "/status", {}, docker);
			writeFileSync(errorPath, "null", { mode: 0o600 });
			return;
		}
		if (state.code === 0) {
			if (!state.stdout.trim().endsWith(` ${owner}`)) throw new Error("流量容器名被其他实例占用，请检查 Docker。");
			const removed = await docker(["rm", "-f", name]);
			if (removed.code !== 0) throw new Error("无法更新流量服务容器。");
		}
		const binaryPath = join(root, `replayd-${binary.sha256}`);
		for (const file of readdirSync(root)) {
			if (/^replayd-[a-f0-9]{64}$/.test(file) && file !== `replayd-${binary.sha256}`)
				rmSync(join(root, file), { force: true });
		}
		if (!existsSync(binaryPath)) writeFileSync(binaryPath, binary.bytes, { mode: 0o755 });
		const started = await docker(
			[
				"run",
				"-d",
				"--init",
				"--name",
				name,
				"--label",
				`sentinel.traffic.hash=${hash}`,
				"--label",
				`sentinel.traffic.owner=${owner}`,
				"--network",
				`container:${gateway}`,
				"--user",
				"0:65529",
				"--cap-drop",
				"ALL",
				"--cap-add",
				"NET_ADMIN",
				"--security-opt",
				"no-new-privileges",
				"--pids-limit",
				"128",
				"--log-opt",
				"max-size=10m",
				"--log-opt",
				"max-file=2",
				"-v",
				`${root}:/traffic`,
				"-v",
				`${binaryPath}:/opt/traffic/replayd:ro`,
				"--entrypoint",
				"/opt/traffic/replayd",
				SENTINEL_IMAGE,
				"-data-dir",
				"/traffic/data",
				"-traffic-config",
				"/traffic/config.json",
				"-traffic-listen",
				"[::]:18080",
				"-quiet",
				"-log-format",
				"json",
			],
			{ timeoutMs: 60000 },
		);
		if (started.code !== 0) throw new Error(`流量容器启动失败：${started.stderr.slice(-1000)}`);
		for (let attempt = 0; attempt < 30; attempt++) {
			try {
				await trafficControl(project.id, "GET", "/status", {}, docker);
				writeFileSync(errorPath, "null", { mode: 0o600 });
				return;
			} catch {
				await delay(200);
			}
		}
		throw new Error("流量服务未在规定时间内就绪，连接继续使用当前出口。");
	} catch (error) {
		writeFileSync(errorPath, JSON.stringify(error instanceof Error ? error.message : String(error)), { mode: 0o600 });
	}
}

export async function installTrafficCa(agentDir: string, project: { id: string; container: string }): Promise<void> {
	const path = join(trafficDirectory(agentDir, project.id), "data", "ca", "ca.crt");
	if (!existsSync(path)) return;
	try {
		await installProjectCa(project, path, "sentinel-traffic");
		const errorPath = join(trafficDirectory(agentDir, project.id), "runtime-error.json");
		const previous: unknown = existsSync(errorPath) ? JSON.parse(readFileSync(errorPath, "utf8")) : null;
		if (typeof previous === "string" && previous.startsWith("MITM CA 自动安装失败："))
			writeFileSync(errorPath, "null", { mode: 0o600 });
	} catch (error) {
		writeFileSync(
			join(trafficDirectory(agentDir, project.id), "runtime-error.json"),
			JSON.stringify(error instanceof Error ? error.message : String(error)),
			{ mode: 0o600 },
		);
	}
}
