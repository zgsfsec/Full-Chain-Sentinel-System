import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { runDocker } from "./docker.ts";
import { withGatewayLock } from "./gateway.ts";
import {
	deleteMitmFlows,
	getMitmFlow,
	listMitmFlows,
	MITM_READ_SCRIPT,
	MitmCountCache,
	MitmError,
	type MitmReader,
	mitmBlobPath,
	readMitmStore,
} from "./mitm-store.ts";
import { type OwnerTarget, resolveOwnerTarget } from "./projects.ts";
import { PYTHON_TRAFFIC_SEARCH } from "./traffic-body-search.ts";
import {
	ensureTrafficRuntime,
	installTrafficCa,
	readTrafficConfig,
	trafficContainer,
	trafficControl,
	trafficDirectory,
	trafficOwner,
	validateTrafficConfig,
	writeTrafficConfig,
} from "./traffic-runtime.ts";
import type { TrafficStatus } from "./traffic-types.ts";

export class TrafficCenter {
	private readonly agentDir: string;
	private readonly docker: typeof runDocker;
	private readonly counts = new MitmCountCache();
	private readers = 0;
	constructor(agentDir: string, docker: typeof runDocker = runDocker) {
		this.agentDir = agentDir;
		this.docker = docker;
	}
	private owner(id: string): OwnerTarget {
		const owner = resolveOwnerTarget(this.agentDir, id);
		if (!owner) throw new MitmError("项目不存在。", 404);
		return owner;
	}
	directory(id: string): string {
		const owner = this.owner(id);
		return join(trafficDirectory(this.agentDir, owner.id), "data");
	}
	private async running(id: string): Promise<boolean> {
		const state = await this.docker([
			"inspect",
			"--format",
			'{{.State.Running}} {{index .Config.Labels "sentinel.traffic.owner"}}',
			trafficContainer(id),
		]);
		if (state.code !== 0 && !/no such (object|container)/i.test(state.stderr))
			throw new MitmError("无法检查流量容器状态。", 503);
		if (state.code !== 0) return false;
		const owner = trafficOwner(this.agentDir, id);
		if (!state.stdout.trim().endsWith(` ${owner}`))
			throw new MitmError("流量容器名被其他实例占用，请检查 Docker。", 409);
		return state.stdout.trim() === `true ${owner}`;
	}
	async reader(id: string): Promise<MitmReader> {
		const owner = this.owner(id);
		const directory = this.directory(owner.id);
		if (!(await this.running(owner.id))) return readMitmStore(directory);
		return async (queries) => {
			if (this.readers >= 4) throw new MitmError("流量查询繁忙，请稍后重试。", 503);
			this.readers++;
			try {
				const result = await this.docker(
					[
						"exec",
						trafficContainer(owner.id),
						"python3",
						"-c",
						MITM_READ_SCRIPT.replaceAll("/data/", "/traffic/data/").replace(
							"try:",
							`${queries.some((q) => q.sql.includes("sentinel_body_contains")) ? PYTHON_TRAFFIC_SEARCH : ""}\ntry:`,
						),
						JSON.stringify(queries),
					],
					{ timeoutMs: 10000 },
				);
				if (result.code !== 0) throw new MitmError("读取实时流量失败，请刷新或检查流量服务。", 503);
				return JSON.parse(result.stdout) as unknown[][];
			} finally {
				this.readers--;
			}
		};
	}
	async status(id: string): Promise<TrafficStatus> {
		const owner = this.owner(id);
		const ownerId = owner.id;
		const config = readTrafficConfig(this.agentDir, ownerId);
		const result: TrafficStatus = {
			projectId: id,
			config,
			state: !owner.gateway ? "legacy" : config.enabled ? "stopped" : "disabled",
			error: null,
			storage: { usedBytes: 0, flows: 0 },
			activeConnections: 0,
		};
		const errorFile = join(trafficDirectory(this.agentDir, ownerId), "runtime-error.json");
		if (existsSync(errorFile)) result.error = JSON.parse(readFileSync(errorFile, "utf8")) as string | null;
		try {
			if (await this.running(ownerId)) {
				const live = JSON.parse(await trafficControl(ownerId, "GET", "/status", {}, this.docker)) as {
					storage: TrafficStatus["storage"];
					activeConnections: number;
					error: string;
				};
				return {
					...result,
					state: config.enabled ? (live.error || result.error ? "unavailable" : "running") : "disabled",
					storage: live.storage,
					activeConnections: live.activeConnections,
					error: live.error || result.error,
				};
			}
			const directory = this.directory(ownerId);
			if (existsSync(join(directory, "replayd.db"))) {
				const [rows] = await readMitmStore(directory)([
					{
						sql: "SELECT (SELECT COALESCE(SUM(size),0) FROM blobs) AS usedBytes, COUNT(*) AS flows FROM flows WHERE source='proxy'",
						params: [],
					},
				]);
				result.storage = (rows[0] as TrafficStatus["storage"] | undefined) ?? result.storage;
				for (const name of ["replayd.db", "replayd.db-wal"]) {
					const path = join(directory, name);
					if (existsSync(path)) result.storage.usedBytes += statSync(path).size;
				}
			}
			if (result.error && config.enabled) result.state = "unavailable";
		} catch (error) {
			result.state = "unavailable";
			result.error = error instanceof Error ? error.message : String(error);
		}
		return result;
	}
	async save(id: string, value: unknown): Promise<TrafficStatus> {
		const owner = this.owner(id);
		const ownerId = owner.id;
		return withGatewayLock(`${this.agentDir}:${ownerId}`, async () => {
			if (!value || typeof value !== "object" || Array.isArray(value)) throw new MitmError("流量配置格式错误。");
			const config = validateTrafficConfig({ ...readTrafficConfig(this.agentDir, ownerId), ...value });
			writeTrafficConfig(this.agentDir, ownerId, config);
			if (owner.gateway && !owner.manualStop) {
				await ensureTrafficRuntime(this.agentDir, owner, owner.sidecarName, this.docker);
				await installTrafficCa(this.agentDir, owner);
			}
			return this.status(id);
		});
	}
	async list(id: string, params: URLSearchParams) {
		const ownerId = this.owner(id).id;
		const protocol = params.get("protocol")?.trim();
		if (protocol && !/^(http|https|tcp|udp|icmp|ip-\d{1,3})$/.test(protocol)) throw new MitmError("协议筛选无效。");
		const body = params.get("body")?.trim();
		if (body && body.length > 2048) throw new MitmError("正文搜索最多 2048 个字符。");
		return listMitmFlows(
			this.directory(ownerId),
			params,
			await this.reader(ownerId),
			this.counts,
			[],
			protocol,
			body
				? {
						sql: "(sentinel_body_contains(req_raw_sha, ?) = 1 OR sentinel_body_contains(resp_raw_sha, ?) = 1)",
						params: [body, body],
					}
				: undefined,
		);
	}
	async *export(id: string, params: URLSearchParams, assertAccess: () => void): AsyncGenerator<string> {
		const ownerId = this.owner(id).id;
		const filters = new URLSearchParams(params);
		filters.delete("cursor");
		filters.delete("page");
		filters.set("pageSize", "50");
		filters.delete("refreshCount");
		const counts = new MitmCountCache();
		// Freeze membership at start so an active capture cannot extend the export forever.
		const reader = await this.reader(ownerId);
		const [boundary] = await reader([{ sql: "SELECT COALESCE(MAX(rowid),0) AS last FROM flows", params: [] }]);
		const through = (boundary[0] as { last: number } | undefined)?.last ?? 0;
		const snapshotReader: MitmReader = (queries) =>
			reader(
				queries.map((q) => ({
					sql: q.sql.replace("FROM flows WHERE", "FROM flows WHERE rowid <= ? AND"),
					params: [through, ...q.params],
				})),
			);
		const directory = this.directory(ownerId);
		let cursor: string | null | undefined;
		do {
			assertAccess();
			if (cursor) filters.set("cursor", cursor);
			const protocol = filters.get("protocol")?.trim();
			if (protocol && !/^(http|https|tcp|udp|icmp|ip-\d{1,3})$/.test(protocol))
				throw new MitmError("协议筛选无效。");
			const body = filters.get("body")?.trim();
			if (body && body.length > 2048) throw new MitmError("正文搜索最多 2048 个字符。");
			const page = await listMitmFlows(
				directory,
				filters,
				snapshotReader,
				counts,
				[],
				protocol,
				body
					? {
							sql: "(sentinel_body_contains(req_raw_sha, ?) = 1 OR sentinel_body_contains(resp_raw_sha, ?) = 1)",
							params: [body, body],
						}
					: undefined,
			);
			for (const item of page.items) {
				assertAccess();
				const [rows] = await reader([
					{
						sql: "SELECT req_headers, resp_headers, req_raw_sha, resp_raw_sha FROM flows WHERE source='proxy' AND id=?",
						params: [item.id],
					},
				]);
				const row = rows[0] as
					| {
							req_headers: string;
							resp_headers: string | null;
							req_raw_sha: string | null;
							resp_raw_sha: string | null;
					  }
					| undefined;
				if (!row) throw new MitmError("导出期间历史记录发生变化，请重试。", 409);
				yield JSON.stringify({
					...item,
					reqHeaders: JSON.parse(row.req_headers || "[]"),
					respHeaders: JSON.parse(row.resp_headers || "[]"),
				}).slice(0, -1);
				for (const [side, sha] of [
					["requestRaw", row.req_raw_sha],
					["responseRaw", row.resp_raw_sha],
				] as const) {
					yield `,"${side}":{"encoding":"base64","data":"`;
					const path = mitmBlobPath(directory, sha);
					if (path) {
						let carry = Buffer.alloc(0);
						for await (const chunk of createReadStream(path, { highWaterMark: 65535 })) {
							assertAccess();
							const bytes = Buffer.concat([carry, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
							const end = bytes.length - (bytes.length % 3);
							yield bytes.subarray(0, end).toString("base64");
							carry = bytes.subarray(end);
						}
						yield carry.toString("base64");
					}
					yield '"}';
				}
				yield "}\n";
			}
			cursor = page.nextCursor;
		} while (cursor);
	}
	async detail(id: string, flowId: string) {
		const ownerId = this.owner(id).id;
		return getMitmFlow(this.directory(ownerId), flowId, await this.reader(ownerId));
	}
	async delete(id: string, ids?: unknown): Promise<number> {
		const ownerId = this.owner(id).id;
		return withGatewayLock(`${this.agentDir}:${ownerId}`, async () => {
			const directory = this.directory(ownerId);
			const live = await this.running(ownerId);
			const deleted = await deleteMitmFlows(
				directory,
				ids,
				live
					? async (queries) => {
							const result = JSON.parse(
								await trafficControl(
									ownerId,
									"POST",
									"/delete",
									{ ids: queries[0].params.length ? queries[0].params : null, confirm: true },
									this.docker,
								),
							) as { deleted: number };
							return result.deleted;
						}
					: undefined,
			);
			this.counts.clear();
			return deleted;
		});
	}
}
