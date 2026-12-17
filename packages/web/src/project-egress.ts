import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { recordConsoleExec, runDocker } from "./docker.ts";
import { withGatewayLock } from "./gateway.ts";
import { getServerLanguage } from "./i18n.ts";
import type { ProjectEgressIp } from "./project-egress-types.ts";
import { recordOwnerEgressIp, resolveOwnerTarget } from "./projects.ts";

const pending = new Map<string, Promise<ProjectEgressIp>>();

const EGRESS_GEO_URL = "https://ping0.cc/geo";
const EGRESS_MAX_BYTES = 4096;

/** The local executor talks to the lookup service directly from the console process. */
async function probeLocalGeo(): Promise<string> {
	const response = await fetch(EGRESS_GEO_URL, {
		headers: { accept: "text/plain", "user-agent": "sentinel-local-egress/1.0" },
		redirect: "error",
		signal: AbortSignal.timeout(8000),
	});
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error("egress lookup failed");
	}
	const declared = Number(response.headers.get("content-length") ?? "0");
	if (Number.isFinite(declared) && declared > EGRESS_MAX_BYTES) {
		await response.body?.cancel();
		throw new Error("egress lookup response too large");
	}
	if (!response.body) {
		const text = await response.text();
		if (Buffer.byteLength(text) > EGRESS_MAX_BYTES) throw new Error("egress lookup response too large");
		return text;
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > EGRESS_MAX_BYTES) {
				await reader.cancel();
				throw new Error("egress lookup response too large");
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(bytes);
}

function parseEgressGeo(text: string): { ip: string; location: string } | undefined {
	const [ip, location] = text
		.trim()
		.split(/\r?\n/)
		.map((line) => line.trim());
	return ip && location && isIP(ip) ? { ip, location } : undefined;
}

function localProbeFailure(): string {
	return getServerLanguage() === "en"
		? "Public IP test failed. Check the host network, then retry."
		: "公网 IP 测试失败，请检查本机网络后重试。";
}

/** Measure the executor's real route: in the container via curl, or directly from the console for the host executor. */
export function testProjectEgressIp(agentDir: string, projectId: string): Promise<ProjectEgressIp> {
	const key = `${agentDir}:${resolveOwnerTarget(agentDir, projectId)?.id ?? projectId}`;
	const existing = pending.get(key);
	if (existing) return existing;
	const operation = withGatewayLock(key, async () => {
		const owner = resolveOwnerTarget(agentDir, projectId);
		if (!owner) throw new Error(getServerLanguage() === "en" ? "Project not found." : "项目不存在。");
		if (owner.kind === "local") {
			let stdout = "";
			try {
				stdout = await probeLocalGeo();
			} catch {
				// Normalize network, timeout, size, and status failures below.
			}
			const parsed = parseEgressGeo(stdout);
			if (!parsed) throw new Error(localProbeFailure());
			const result = { ...parsed, testedAt: Date.now() };
			recordOwnerEgressIp(agentDir, owner.id, result);
			return result;
		}
		if (owner.manualStop) {
			throw new Error(
				getServerLanguage() === "en" ? "Start the project container before testing." : "请先启动项目容器再测试。",
			);
		}
		const execId = randomUUID();
		recordConsoleExec({
			type: "start",
			container: owner.container,
			kind: "exec",
			id: execId,
			command: "curl https://ping0.cc/geo",
		});
		const response = await runDocker(
			[
				"exec",
				"-e",
				`SENTINEL_EXEC_ID=${execId}`,
				owner.container,
				"curl",
				"--disable",
				"--fail",
				"--silent",
				"--show-error",
				"--connect-timeout",
				"4",
				"--max-time",
				"8",
				"--max-filesize",
				"4096",
				"https://ping0.cc/geo",
			],
			{ timeoutMs: 10000 },
		);
		recordConsoleExec({ type: "end", container: owner.container, id: execId, endedAt: Date.now() });
		// ping0 /geo returns IP, location, ASN and organization on separate lines.
		const parsed = parseEgressGeo(response.stdout);
		if (response.code === 0 && parsed) {
			const result = { ...parsed, testedAt: Date.now() };
			recordOwnerEgressIp(agentDir, owner.id, result);
			return result;
		}
		throw new Error(
			getServerLanguage() === "en"
				? "Public IP test failed. Check the project container, network and proxy, then retry."
				: "公网 IP 测试失败，请检查项目容器、网络和代理后重试。",
		);
	}).finally(() => pending.delete(key));
	pending.set(key, operation);
	return operation;
}

/** Routed after the console's gate, authentication and consent checks. GET never probes. */
export async function handleProjectEgressApi(
	request: IncomingMessage,
	response: ServerResponse,
	agentDir: string | undefined,
): Promise<void> {
	let status = 200;
	let body: { result: ProjectEgressIp | null } | { error: string };
	try {
		if (!agentDir) {
			status = 503;
			throw new Error(getServerLanguage() === "en" ? "Configuration directory unavailable." : "配置目录不可用。");
		}
		const url = new URL(request.url ?? "/", "http://localhost");
		const projectId = url.searchParams.get("projectId");
		const executorId = url.searchParams.get("executorId");
		const owner = resolveOwnerTarget(agentDir, projectId ?? executorId ?? "");
		if (!owner) {
			status = 404;
			throw new Error(
				getServerLanguage() === "en"
					? projectId
						? "Project not found."
						: "Executor not found."
					: projectId
						? "项目不存在。"
						: "执行器不存在。",
			);
		}
		if (request.method === "GET") {
			body = { result: owner.egressIp ?? null };
		} else if (request.method === "POST") {
			body = { result: await testProjectEgressIp(agentDir, owner.id) };
		} else {
			status = 405;
			response.setHeader("allow", "GET, POST");
			throw new Error(getServerLanguage() === "en" ? "Method not allowed." : "不支持的请求方法。");
		}
	} catch (error) {
		if (status === 200) status = 502;
		body = { error: error instanceof Error ? error.message : String(error) };
	}
	if (response.destroyed) return;
	response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
	response.end(JSON.stringify(body));
}
