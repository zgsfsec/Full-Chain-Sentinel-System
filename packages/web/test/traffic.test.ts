import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { runDocker } from "../src/docker.ts";
import * as certificates from "../src/mitm-certificate.ts";
import * as binaries from "../src/replayd-binary.ts";
import { openSqliteDatabase, type SqliteDatabase } from "../src/sqlite.ts";
import { TrafficCenter } from "../src/traffic.ts";
import { handleTrafficApi } from "../src/traffic-api.ts";
import { PYTHON_TRAFFIC_SEARCH } from "../src/traffic-body-search.ts";
import {
	ensureTrafficRuntime,
	installTrafficCa,
	readTrafficConfig,
	stopTrafficRuntime,
	trafficDirectory,
	trafficOwner,
	validateTrafficConfig,
	writeTrafficConfig,
} from "../src/traffic-runtime.ts";

let root: string;
let db: SqliteDatabase;
let directory: string;
let server: Server | undefined;
const missingDocker: typeof runDocker = async () => ({ code: 1, stdout: "", stderr: "No such object: traffic" });

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sentinel-traffic-test-"));
	writeFileSync(
		join(root, "projects.json"),
		JSON.stringify({
			projects: [
				{ id: "a", name: "A", container: "work-a", gateway: true, manualStop: true },
				{ id: "b", name: "B", container: "work-b", gateway: true, manualStop: true },
			],
		}),
	);
	directory = join(trafficDirectory(root, "a"), "data");
	mkdirSync(directory, { recursive: true });
	db = openSqliteDatabase(join(directory, "replayd.db"));
	db.exec(
		readFileSync(
			new URL("../../../MITM_Fuzz_Render/internal/store/migrations/0001_init.sql", import.meta.url),
			"utf8",
		),
	);
	db.exec("INSERT INTO projects VALUES ('default', 'default', 1)");
});

afterEach(async () => {
	vi.restoreAllMocks();
	if (server) {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server?.close(() => resolve()));
		server = undefined;
	}
	db.close();
	rmSync(root, { recursive: true, force: true });
});

function insert(id: string, scheme: string, raw?: Buffer) {
	let sha: string | null = null;
	if (raw) {
		sha = createHash("sha256").update(raw).digest("hex");
		const path = join(directory, "blobs", sha.slice(0, 2), sha.slice(2, 4));
		mkdirSync(path, { recursive: true });
		writeFileSync(join(path, sha), raw);
		db.prepare("INSERT OR IGNORE INTO blobs VALUES (?, ?, 1, 1)").run(sha, raw.length);
	}
	db.prepare(
		"INSERT INTO flows(id,project_id,source,ts,method,scheme,host,port,path,req_headers,req_raw_sha,req_size,status,note,created_at) VALUES (?, 'default','proxy',1000,?,?,'example.test',443,'/bundle.js','[]',?,?,200,?,1000)",
	).run(
		id,
		scheme === "tcp" ? "CONNECTION" : "GET",
		scheme,
		sha,
		raw?.length ?? 0,
		JSON.stringify({ kind: scheme === "tcp" ? "connection" : "http" }),
	);
}

test("defaults and limits are persisted per project without starting stopped work", async () => {
	const center = new TrafficCenter(root, missingDocker);
	expect(readTrafficConfig(root, "a")).toEqual({
		enabled: false,
		recordOtherProtocols: false,
		maxCaptureMb: 2,
		retentionDays: 30,
		maxStorageGb: 10,
	});
	for (const value of [
		{ enabled: "yes" },
		{ maxCaptureMb: 33 },
		{ retentionDays: 0 },
		{ maxStorageGb: 1.5 },
		{ enabled: null },
		{ recordOtherProtocols: "yes" },
		{ maxCaptureMb: null },
	])
		expect(() => validateTrafficConfig(value)).toThrow();
	expect(
		(await center.save("a", { enabled: false, maxCaptureMb: 4, retentionDays: 7, maxStorageGb: 2 })).config,
	).toEqual({ enabled: false, recordOtherProtocols: false, maxCaptureMb: 4, retentionDays: 7, maxStorageGb: 2 });
	expect(readTrafficConfig(root, "b").retentionDays).toBe(30);
	expect((await center.status("a")).state).toBe("disabled");
	expect(() => trafficDirectory(root, "../bad")).toThrow();
});

test("disabled-by-default audit does not start the watchdog or capture container", async () => {
	db.close();
	rmSync(join(directory, "replayd.db"), { force: true });
	db = openSqliteDatabase(":memory:");
	const docker = vi.fn(missingDocker);
	await ensureTrafficRuntime(root, { id: "a", container: "work-a" }, "gateway-a", docker);
	expect(docker).not.toHaveBeenCalled();
});

test("automatic history is separate from MITM and supports protocol queries and blob reclamation", async () => {
	insert("https_one", "https", Buffer.from("GET /bundle.js HTTP/2.0\r\n\r\n"));
	insert("tcp_one", "tcp");
	const center = new TrafficCenter(root, missingDocker);
	expect((await center.list("a", new URLSearchParams("protocol=https"))).items.map((row) => row.id)).toEqual([
		"https_one",
	]);
	expect((await center.list("b", new URLSearchParams())).total).toBe(0);
	await expect(center.list("a", new URLSearchParams("protocol=invalid"))).rejects.toThrow("协议筛选无效");
	await expect(center.list("a", new URLSearchParams("since=bad"))).rejects.toThrow();
	expect((await center.detail("a", "https_one")).request.text).toContain("HTTP/2.0");
	await expect(center.delete("a", [])).rejects.toThrow();
	expect(await center.delete("a", ["https_one"])).toBe(1);
	expect(db.prepare("SELECT COUNT(*) AS n FROM blobs").get()).toEqual({ n: 0 });
	expect((await center.list("a", new URLSearchParams())).total).toBe(1);
	expect(existsSync(join(root, "mitm"))).toBe(false);
});

test("body search matches request and compressed response bodies, excludes headers and combines filters", async () => {
	insert("request", "https", Buffer.from("POST / HTTP/1.1\r\nX-Secret: header-only\r\n\r\nCaseSensitive请求内容"));
	insert("response", "http");
	const raw = Buffer.concat([
		Buffer.from("HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\n\r\n"),
		gzipSync("compressed response token"),
	]);
	insert("payload", "https", raw);
	db.exec("UPDATE flows SET resp_raw_sha=req_raw_sha, req_raw_sha=NULL WHERE id='payload'");
	insert(
		"brotli",
		"https",
		Buffer.concat([
			Buffer.from("HTTP/1.1 200 OK\r\nContent-Encoding: br\r\n\r\n"),
			brotliCompressSync("brotli-search-token"),
		]),
	);
	const center = new TrafficCenter(root, missingDocker);
	for (const [body, ids] of [
		["casesensitive请求", ["request"]],
		["compressed response", ["payload"]],
		["header-only", []],
		["brotli-search", ["brotli"]],
	] as const) {
		expect((await center.list("a", new URLSearchParams({ body }))).items.map((row) => row.id)).toEqual(ids);
	}
	expect((await center.list("a", new URLSearchParams({ body: "请求", protocol: "http" }))).total).toBe(0);
	await expect(center.list("a", new URLSearchParams({ body: "x".repeat(2049) }))).rejects.toThrow("2048");
	const sha = (db.prepare("SELECT resp_raw_sha AS sha FROM flows WHERE id='payload'").get() as { sha: string }).sha;
	const script = `import sqlite3\nconnection=sqlite3.connect(":memory:")\n${PYTHON_TRAFFIC_SEARCH.replaceAll("/traffic/data/blobs", join(directory, "blobs"))}\nprint(traffic_body_contains(${JSON.stringify(sha)}, "compressed response"))`;
	expect(execFileSync("python3", ["-c", script], { encoding: "utf8" }).trim()).toBe("1");
});

test("export includes every matching page and complete saved binary messages", async () => {
	const raw = Buffer.concat([Buffer.from("POST / HTTP/1.1\r\n\r\n"), Buffer.alloc(1100000, 0x80)]);
	for (let index = 0; index < 53; index++)
		insert(`export_${index}`, "https", index === 0 ? raw : Buffer.from("GET / HTTP/1.1\r\n\r\nmatch-token"));
	insert("excluded", "tcp");
	const center = new TrafficCenter(root, missingDocker);
	let text = "";
	for await (const chunk of center.export("a", new URLSearchParams("protocol=https&page=5&cursor=ignored"), () => {}))
		text += chunk;
	const rows = text
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as { id: string; requestRaw: { data: string } });
	expect(rows).toHaveLength(53);
	expect(new Set(rows.map((row) => row.id)).size).toBe(53);
	expect(Buffer.from(rows.find((row) => row.id === "export_0")!.requestRaw.data, "base64")).toEqual(raw);
	let matches = "";
	for await (const chunk of center.export("a", new URLSearchParams("body=match-token"), () => {})) matches += chunk;
	expect(matches.trim().split("\n")).toHaveLength(52);
	let empty = "";
	for await (const chunk of center.export("a", new URLSearchParams("q=no-match"), () => {})) empty += chunk;
	expect(empty).toBe("");
});

test("live history reads the container WAL and control uses a private Unix socket", async () => {
	writeTrafficConfig(root, "a", validateTrafficConfig({ enabled: true }));
	insert("live", "https");
	const calls: string[][] = [];
	const docker: typeof runDocker = async (args) => {
		calls.push(args);
		if (args[0] === "inspect") return { code: 0, stdout: `true ${trafficOwner(root, "a")}`, stderr: "" };
		if (args[4].includes("sqlite3")) {
			expect(args[4]).toContain("/traffic/data/replayd.db");
			const queries = JSON.parse(args[5]) as { sql: string; params: string[] }[];
			return { code: 0, stdout: JSON.stringify(queries.map((q) => db.prepare(q.sql).all(...q.params))), stderr: "" };
		}
		expect(args[4]).toContain("AF_UNIX");
		return {
			code: 0,
			stdout: JSON.stringify({ storage: { usedBytes: 0, flows: 1 }, activeConnections: 0, error: "" }),
			stderr: "",
		};
	};
	const center = new TrafficCenter(root, docker);
	expect((await center.list("a", new URLSearchParams())).total).toBe(1);
	expect((await center.status("a")).state).toBe("running");
	expect(calls.filter((args) => args[0] === "exec").every((args) => args[1] === "sentinel-traffic-a")).toBe(true);
});

test("capture preparation failures preserve egress and record actionable status", async () => {
	writeTrafficConfig(root, "a", validateTrafficConfig({ enabled: true }));
	const docker: typeof runDocker = async (args) =>
		args[0] === "exec" ? { code: 1, stdout: "", stderr: "no permission" } : missingDocker(args);
	await ensureTrafficRuntime(root, { id: "a", container: "work-a" }, "gateway-a", docker);
	expect(JSON.parse(readFileSync(join(trafficDirectory(root, "a"), "runtime-error.json"), "utf8"))).toContain(
		"旁路守护",
	);
	writeTrafficConfig(root, "a", validateTrafficConfig({ enabled: true }));
	expect((await new TrafficCenter(root, missingDocker).status("a")).state).toBe("unavailable");
});

test("successful CA repair clears the old certificate diagnostic but preserves runtime failures", async () => {
	mkdirSync(join(directory, "ca"));
	writeFileSync(join(directory, "ca", "ca.crt"), "public certificate fixture");
	vi.spyOn(certificates, "installProjectCa").mockResolvedValue();
	const path = join(trafficDirectory(root, "a"), "runtime-error.json");
	writeFileSync(path, JSON.stringify("MITM CA 自动安装失败：self-signed certificate"));
	await installTrafficCa(root, { id: "a", container: "work-a" });
	expect(JSON.parse(readFileSync(path, "utf8"))).toBeNull();
	writeFileSync(path, JSON.stringify("无法启动流量旁路守护，暂不启用捕获。"));
	await installTrafficCa(root, { id: "a", container: "work-a" });
	expect(JSON.parse(readFileSync(path, "utf8"))).toContain("旁路守护");
});

test("project cleanup leaves foreign traffic containers alone", async () => {
	const calls: string[][] = [];
	let owner = "foreign";
	const docker: typeof runDocker = async (args) => {
		calls.push(args);
		return { code: 0, stdout: owner, stderr: "" };
	};
	await stopTrafficRuntime(root, "a", true, docker);
	expect(calls.every((args) => args[0] === "inspect")).toBe(true);
	owner = trafficOwner(root, "a");
	await stopTrafficRuntime(root, "a", true, docker);
	expect(calls.at(-1)).toEqual(["rm", "-f", "sentinel-traffic-a"]);
});

test("runtime joins the gateway with an excluded socket group and never publishes a port", async () => {
	writeTrafficConfig(root, "a", validateTrafficConfig({ enabled: true }));
	mkdirSync(trafficDirectory(root, "a"), { recursive: true });
	writeFileSync(join(trafficDirectory(root, "a"), "switching"), "");
	vi.spyOn(binaries, "readReplaydBinary").mockReturnValue({
		path: "fixture",
		bytes: Buffer.from("fixture"),
		sha256: "fixture",
		source: "env",
		arch: "arm64",
	});
	const calls: string[][] = [];
	const docker: typeof runDocker = async (args) => {
		calls.push(args);
		if (args[0] === "image") return { code: 0, stdout: "arm64", stderr: "" };
		if (args[0] === "inspect")
			return args.at(-1) === "gateway-a"
				? { code: 0, stdout: "gateway-id started-at", stderr: "" }
				: missingDocker(args);
		return { code: 0, stdout: "{}", stderr: "" };
	};
	await ensureTrafficRuntime(root, { id: "a", container: "work-a" }, "gateway-a", docker);
	const launch = calls.find((args) => args[0] === "run")!;
	expect(launch).toContain("container:gateway-a");
	expect(launch).toContain("0:65529");
	expect(launch).not.toContain("-p");
	expect(launch).toContain("-traffic-config");
	expect(existsSync(join(trafficDirectory(root, "a"), "switching"))).toBe(false);
	expect(JSON.parse(readFileSync(join(trafficDirectory(root, "a"), "runtime-error.json"), "utf8"))).toBeNull();
});

test("API checks project and session, validates deletion, serves inert raw content", async () => {
	insert("one", "https", Buffer.from("<script>must remain text</script>"));
	let authorized = true;
	let active = "a";
	const changed = vi.fn(async () => {});
	const center = new TrafficCenter(root, missingDocker);
	server = createServer(
		(req, res) =>
			void handleTrafficApi(req, res, center, {
				project: () => ({ id: active }),
				authorized: () => authorized,
				changed,
			}),
	);
	await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No address");
	const origin = `http://127.0.0.1:${address.port}`;
	const post = (path: string, body: unknown) =>
		fetch(`${origin}/api/traffic${path}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	expect((await fetch(`${origin}/api/traffic/flows?projectId=b`)).status).toBe(409);
	const raw = await fetch(`${origin}/api/traffic/flows/one/request?projectId=a`);
	expect(raw.headers.get("content-type")).toBe("application/octet-stream");
	expect(raw.headers.get("x-content-type-options")).toBe("nosniff");
	expect(await raw.text()).toContain("<script>");
	const exported = await fetch(`${origin}/api/traffic/export?projectId=a&protocol=https`);
	expect(exported.status).toBe(200);
	expect(exported.headers.get("content-type")).toBe("application/x-ndjson");
	expect(exported.headers.get("content-disposition")).toContain("traffic.jsonl");
	expect((JSON.parse((await exported.text()).trim()) as { id: string }).id).toBe("one");
	expect((await fetch(`${origin}/api/traffic/export?projectId=b`)).status).toBe(409);
	expect((await fetch(`${origin}/api/traffic/export?projectId=a&body=${"x".repeat(2049)}`)).status).toBe(400);
	expect((await post("/clear", { projectId: "a" })).status).toBe(400);
	expect((await post("/flows/delete", { projectId: "a", confirm: true })).status).toBe(400);
	expect((await post("/config", { projectId: "a", maxCaptureMb: 33 })).status).toBe(400);
	const audit = (body: unknown) =>
		fetch(`${origin}/api/projects/traffic-audit`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	expect((await audit({ projectId: "b", enabled: "yes" })).status).toBe(400);
	expect((await audit({ projectId: "b", enabled: true })).status).toBe(200);
	expect(readTrafficConfig(root, "b").enabled).toBe(true);
	expect(readTrafficConfig(root, "a").enabled).toBe(false);
	expect(changed).toHaveBeenCalledTimes(1);
	expect((await audit({ projectId: "missing", enabled: false })).status).toBe(404);
	active = "b";
	expect((await fetch(`${origin}/api/traffic/flows/one?projectId=a`)).status).toBe(409);
	authorized = false;
	expect((await audit({ projectId: "b", enabled: false })).status).toBe(401);
	expect((await fetch(`${origin}/api/traffic?projectId=b`)).status).toBe(401);
	expect((await fetch(`${origin}/api/traffic/export?projectId=b`)).status).toBe(401);
});
