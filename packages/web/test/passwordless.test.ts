/**
 * The passwordless entry: the rules of the string and the path, and the
 * behavior against a real server on an ephemeral port.
 *
 * What has to hold: the entry is off until an administrator switches it on,
 * with the password; whoever opens it is logged in, exactly as with the
 * password, and every other terminal is replaced; a wrong string, a switched
 * off entry and a non-GET request are all the same plain 404; and the entry
 * dies with the password it stood in for.
 */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { WebSocket } from "ws";
import {
	authFilePath,
	changePassword,
	createAuth,
	generatePasswordlessToken,
	isPasswordlessPath,
	PASSWORDLESS_PATH_PREFIX,
	PASSWORDLESS_TOKEN_MAX_CHARS,
	passwordlessTokenOf,
	passwordlessTokenProblem,
	passwordlessView,
	readStoredAuth,
	SESSION_COOKIE,
	setPasswordless,
	verifyPasswordlessToken,
} from "../src/auth.ts";
import { GATE_COOKIE, gateCookieValue } from "../src/gate.ts";
import { startSentinelServer } from "../src/server.ts";

const roots: string[] = [];
const servers: Array<{ close: () => void }> = [];

afterEach(() => {
	for (const server of servers.splice(0)) server.close();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const PASSWORD = "correct horse battery";
const TOKEN = "a-custom-entry-string-0123456789";

async function openServer(gate = false) {
	const root = mkdtempSync(join(tmpdir(), "sentinel-passwordless-"));
	roots.push(root);
	const started = await startSentinelServer({
		cwd: root,
		agentDir: root,
		host: "127.0.0.1",
		port: 0,
		gate,
		consent: false,
	});
	servers.push(started);
	return {
		started,
		url: new URL(started.url).origin,
		root,
		gateToken: gate ? new URL(started.url).pathname.slice(1) : "",
	};
}

async function json(url: string, path: string, init: RequestInit & { cookie?: string } = {}) {
	const headers = new Headers(init.headers);
	if (init.cookie) headers.set("cookie", init.cookie);
	if (init.body) headers.set("content-type", "application/json");
	return fetch(`${url}${path}`, { ...init, headers });
}

/**
 * A server with an account. Behind the gate every route, setup included, is a
 * 404 until the entry URL is opened, so that comes first and its cookie rides
 * along with the session one from then on.
 */
async function openAccountServer(gate = false) {
	const server = await openServer(gate);
	let gateCookie = "";
	if (gate) {
		const entry = await fetch(`${server.url}/${server.gateToken}`, { redirect: "manual" });
		gateCookie = entry.headers.get("set-cookie")?.split(";")[0] ?? "";
		expect(gateCookie.startsWith(`${GATE_COOKIE}=`)).toBe(true);
	}
	const created = await json(server.url, "/api/auth/setup", {
		method: "POST",
		cookie: gateCookie,
		body: JSON.stringify({ username: "operator", password: PASSWORD }),
	});
	expect(created.status).toBe(200);
	const session = created.headers.get("set-cookie")?.split(";")[0] ?? "";
	expect(session.startsWith(`${SESSION_COOKIE}=`)).toBe(true);
	// One cookie header for both, in the order a browser would send them.
	const cookie = [gateCookie, session].filter(Boolean).join("; ");
	return { ...server, cookie, session, gateCookie };
}

/** A server with an account and the entry switched on. */
async function openEnabledServer(gate = false) {
	const server = await openAccountServer(gate);
	const saved = await json(server.url, "/api/auth/passwordless", {
		method: "POST",
		cookie: server.cookie,
		body: JSON.stringify({ current: PASSWORD, enabled: true, token: TOKEN }),
	});
	expect(saved.status).toBe(200);
	return server;
}

test("a generated string is URL-safe, 43 characters and different every time", () => {
	const tokens = new Set(Array.from({ length: 50 }, () => generatePasswordlessToken()));
	expect(tokens.size).toBe(50);
	for (const token of tokens) {
		expect(token).toHaveLength(43);
		expect(passwordlessTokenProblem(token)).toBeNull();
	}
});

test("an operator string is usable only when it can be one path segment", () => {
	expect(passwordlessTokenProblem("a".repeat(16))).toBeNull();
	expect(passwordlessTokenProblem("a".repeat(PASSWORDLESS_TOKEN_MAX_CHARS))).toBeNull();
	expect(passwordlessTokenProblem("a".repeat(15))).not.toBeNull();
	expect(passwordlessTokenProblem("a".repeat(PASSWORDLESS_TOKEN_MAX_CHARS + 1))).not.toBeNull();
	for (const bad of ["has/slash", "has space", "has.dot", "has+plus", "中文字符串十六个字符", ""]) {
		expect(passwordlessTokenProblem(bad), bad).not.toBeNull();
	}
});

test("the entry path has the shape of the entry and nothing else", () => {
	expect(isPasswordlessPath(`${PASSWORDLESS_PATH_PREFIX}${TOKEN}`)).toBe(true);
	expect(isPasswordlessPath(`${PASSWORDLESS_PATH_PREFIX}${TOKEN}/`)).toBe(true);
	expect(passwordlessTokenOf(`${PASSWORDLESS_PATH_PREFIX}${TOKEN}/`)).toBe(TOKEN);
	expect(passwordlessTokenOf(`${PASSWORDLESS_PATH_PREFIX}${TOKEN}`)).toBe(TOKEN);
	// The shape says nothing about whether the string is right: a well-formed
	// stranger has the shape too, and is refused by the comparison instead.
	expect(isPasswordlessPath(`${PASSWORDLESS_PATH_PREFIX}${TOKEN}x`)).toBe(true);
	for (const bad of [
		"/",
		"/auth/auto/",
		"/auth/auto/short",
		`${PASSWORDLESS_PATH_PREFIX}${TOKEN}/more`,
		"/auth/automatic-but-too-long-to-be-real",
		"/api/auth/passwordless",
	]) {
		expect(isPasswordlessPath(bad), bad).toBe(false);
	}
});

test("a stored entry survives the round trip, and an older auth.json loads without one", () => {
	const root = mkdtempSync(join(tmpdir(), "sentinel-passwordless-store-"));
	roots.push(root);
	const original = createAuth(root, "operator", PASSWORD);
	expect(original.passwordless).toBeUndefined();
	expect(passwordlessView(original)).toEqual({ enabled: false, token: null, path: null, updatedAt: null });

	const enabled = setPasswordless(root, original, TOKEN);
	const reread = readStoredAuth(root);
	if (!reread) throw new Error("Expected persisted credentials");
	expect(reread.passwordless).toEqual(enabled.passwordless);
	expect(passwordlessView(reread)).toEqual({
		enabled: true,
		token: TOKEN,
		path: `${PASSWORDLESS_PATH_PREFIX}${TOKEN}`,
		updatedAt: expect.any(String),
	});
	const mode = statSync(authFilePath(root)).mode & 0o777;
	expect(mode).toBe(0o600);

	// A file written before the entry existed: no field at all, or a malformed one.
	const { passwordless: _dropped, ...legacy } = JSON.parse(readFileSync(authFilePath(root), "utf8")) as Record<
		string,
		unknown
	> & { passwordless?: unknown };
	void _dropped;
	writeFileSync(authFilePath(root), JSON.stringify(legacy));
	expect(readStoredAuth(root)?.passwordless).toBeUndefined();
	writeFileSync(authFilePath(root), JSON.stringify({ ...legacy, passwordless: { enabled: "yes" } }));
	expect(readStoredAuth(root)?.passwordless).toBeUndefined();
});

test("changing the password ends the passwordless entry", () => {
	const root = mkdtempSync(join(tmpdir(), "sentinel-passwordless-pw-"));
	roots.push(root);
	const original = setPasswordless(root, createAuth(root, "operator", PASSWORD), TOKEN);
	expect(verifyPasswordlessToken(original, TOKEN)).toBe(true);
	const changed = changePassword(root, original, "a better passphrase");
	expect(changed.passwordless).toBeUndefined();
	expect(readStoredAuth(root)?.passwordless).toBeUndefined();
	expect(verifyPasswordlessToken(changed, TOKEN)).toBe(false);
});

test("the offered string is compared without leaking whether it is right", () => {
	const root = mkdtempSync(join(tmpdir(), "sentinel-passwordless-time-"));
	roots.push(root);
	const stored = setPasswordless(root, createAuth(root, "operator", PASSWORD), TOKEN);
	expect(verifyPasswordlessToken(stored, TOKEN)).toBe(true);
	for (const wrong of [TOKEN.slice(0, -1), `${TOKEN}x`, "", "a".repeat(TOKEN.length)]) {
		expect(verifyPasswordlessToken(stored, wrong), wrong).toBe(false);
	}
	// Switched off: the same comparison, and nothing matches.
	const off = setPasswordless(root, stored, null);
	expect(off.passwordless).toBeUndefined();
	expect(verifyPasswordlessToken(off, TOKEN)).toBe(false);
	// A malformed file must not open the door either.
	expect(
		verifyPasswordlessToken({ ...stored, passwordless: { enabled: false, token: TOKEN, updatedAt: "" } }, TOKEN),
	).toBe(false);
});

async function socketClosed(socket: WebSocket): Promise<{ code: number; reason: string }> {
	return new Promise((resolve) => {
		socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
	});
}

/** A WebSocket that presents the session cookie, the way the browser does. */
function openSocket(url: string, cookie: string): Promise<WebSocket> {
	return new Promise((resolve, reject) => {
		const address = url.replace("http://", "ws://");
		const ws = new WebSocket(`${address}/ws`, { headers: { cookie } });
		ws.once("open", () => resolve(ws));
		ws.once("error", reject);
	});
}

test("the settings routes are closed to an anonymous visitor", async () => {
	const { url } = await openEnabledServer();
	expect((await json(url, "/api/auth/passwordless")).status).toBe(401);
	const anonymous = await json(url, "/api/auth/passwordless", {
		method: "POST",
		body: JSON.stringify({ current: PASSWORD, enabled: false }),
	});
	// The route sits where the password routes sit; an anonymous POST gets the
	// generic answer of a request that is not logged in.
	expect(anonymous.status).toBe(401);
});

test("reading the entry shows the string to a logged-in administrator only", async () => {
	const { url, cookie } = await openEnabledServer();
	const read = await json(url, "/api/auth/passwordless", { cookie });
	expect(read.status).toBe(200);
	expect(await read.json()).toEqual({
		enabled: true,
		token: TOKEN,
		path: `/auth/auto/${TOKEN}`,
		updatedAt: expect.any(String),
	});
});

test("the entry stays off until it is switched on, and a wrong password changes nothing", async () => {
	const { url, root, cookie } = await openAccountServer();
	const read = await json(url, "/api/auth/passwordless", { cookie });
	expect(read.status).toBe(200);
	expect(await read.json()).toEqual({ enabled: false, token: null, path: null, updatedAt: null });

	const wrong = await json(url, "/api/auth/passwordless", {
		method: "POST",
		cookie,
		body: JSON.stringify({ current: "not the password", enabled: true, token: TOKEN }),
	});
	expect(wrong.status).toBe(400);
	expect(readStoredAuth(root)?.passwordless).toBeUndefined();

	const invalid = await json(url, "/api/auth/passwordless", {
		method: "POST",
		cookie,
		body: JSON.stringify({ current: PASSWORD, enabled: true, token: "too-short" }),
	});
	expect(invalid.status).toBe(400);
	expect(((await invalid.json()) as { error: string }).error).toContain("16");

	const notBoolean = await json(url, "/api/auth/passwordless", {
		method: "POST",
		cookie,
		body: JSON.stringify({ current: PASSWORD, enabled: "yes" }),
	});
	expect(notBoolean.status).toBe(400);
});

test("switching off ends the entry, and logout leaves it alone", async () => {
	const { url, root, cookie } = await openEnabledServer();
	// Logging out rotates the signing secret; the entry is not a session.
	expect((await json(url, "/api/auth/logout", { method: "POST", cookie })).status).toBe(200);
	expect(readStoredAuth(root)?.passwordless?.token).toBe(TOKEN);

	const entry = await fetch(`${url}/auth/auto/${TOKEN}`, { redirect: "manual" });
	expect(entry.status).toBe(302);
	const newCookie = entry.headers.get("set-cookie")?.split(";")[0] ?? "";
	expect(newCookie).not.toBe("");
	expect((await json(url, "/api/auth/session", { cookie: newCookie })).status).toBe(200);

	// The administrator who just came in through the entry can switch it off.
	const off = await json(url, "/api/auth/passwordless", {
		method: "POST",
		cookie: newCookie,
		body: JSON.stringify({ current: PASSWORD, enabled: false }),
	});
	expect(off.status).toBe(200);
	expect(await off.json()).toMatchObject({ enabled: false, token: null });
	expect(readStoredAuth(root)?.passwordless).toBeUndefined();
	expect((await fetch(`${url}/auth/auto/${TOKEN}`, { redirect: "manual" })).status).toBe(404);
});

test("the entry logs in, redirects to the console, and replaces every other terminal", async () => {
	const { url, cookie } = await openEnabledServer();
	const socket = await openSocket(url, cookie);
	const closed = socketClosed(socket);

	const entry = await fetch(`${url}/auth/auto/${TOKEN}`, { redirect: "manual" });
	expect(entry.status).toBe(302);
	expect(entry.headers.get("location")).toBe("/");
	expect(entry.headers.get("cache-control")).toBe("no-store");
	expect(entry.headers.get("referrer-policy")).toBe("no-referrer");
	const setCookie = entry.headers.getSetCookie();
	expect(setCookie).toHaveLength(1);
	expect(setCookie[0]).toMatch(new RegExp(`^${SESSION_COOKIE}=`));
	expect(setCookie[0]).toContain("HttpOnly");
	expect(setCookie[0]).toContain("SameSite=Strict");
	expect(setCookie[0]).toContain("Max-Age=2592000");

	expect(await closed).toEqual({ code: 4001, reason: "session_replaced" });
	expect((await json(url, "/api/auth/session", { cookie })).status).toBe(401);

	const fresh = setCookie[0]?.split(";")[0] ?? "";
	expect((await json(url, "/api/auth/session", { cookie: fresh })).status).toBe(200);
	expect(await (await json(url, "/api/auth/session", { cookie: fresh })).json()).toMatchObject({
		username: "operator",
	});

	// The old cookie no longer opens the WebSocket either.
	await expect(openSocket(url, cookie)).rejects.toMatchObject({ message: "Unexpected server response: 401" });
});

test("a wrong string, a switched off entry and a non-GET request are the same plain 404", async () => {
	const { url, cookie } = await openEnabledServer();
	const expected = "Not Found\n";
	for (const [path, init] of [
		["/auth/auto/another-string-that-is-wrong-0000", {}],
		["/auth/auto/short", {}],
		[`/auth/auto/${TOKEN}`, { method: "HEAD" }],
		[`/auth/auto/${TOKEN}`, { method: "POST" }],
		["/auth/auto/", {}],
	] as const) {
		const response = await fetch(`${url}${path}`, { ...init, redirect: "manual" });
		expect(response.status, `${init.method ?? "GET"} ${path}`).toBe(404);
		expect(response.headers.get("content-type"), path).toMatch(/^text\/plain/);
		if (init.method !== "HEAD") expect(await response.text(), path).toBe(expected);
		expect(response.headers.getSetCookie(), path).toEqual([]);
	}
	// None of them logged anybody in, and the administrator stayed the terminal.
	expect((await json(url, "/api/auth/session", { cookie })).status).toBe(200);
});

test("a switched off entry is the same plain 404", async () => {
	const { url, cookie } = await openEnabledServer();
	expect(
		(
			await json(url, "/api/auth/passwordless", {
				method: "POST",
				cookie,
				body: JSON.stringify({ current: PASSWORD, enabled: false }),
			})
		).status,
	).toBe(200);
	const response = await fetch(`${url}/auth/auto/${TOKEN}`, { redirect: "manual" });
	expect(response.status).toBe(404);
	expect(await response.text()).toBe("Not Found\n");
});

test("on a gated console the entry also opens the gate", async () => {
	const { url, gateToken } = await openEnabledServer(true);
	const entry = await fetch(`${url}/auth/auto/${TOKEN}`, { redirect: "manual" });
	expect(entry.status).toBe(302);
	expect(entry.headers.get("location")).toBe("/");
	const setCookie = entry.headers.getSetCookie();
	expect(setCookie).toHaveLength(2);
	expect(setCookie.some((header) => header.startsWith(`${GATE_COOKIE}=${gateCookieValue(gateToken)}`))).toBe(true);
	expect(setCookie.some((header) => header.startsWith(`${SESSION_COOKIE}=`))).toBe(true);
	// The cookies the entry handed out are enough to walk in: no entry URL first.
	const all = setCookie.map((header) => header.split(";")[0]).join("; ");
	expect((await fetch(`${url}/`, { headers: { cookie: all } })).status).toBe(200);
	expect((await json(url, "/api/auth/session", { cookie: all })).status).toBe(200);
});

test("on a gated console the gate still hides a wrong string", async () => {
	const { url } = await openEnabledServer(true);
	for (const path of ["/auth/auto/another-string-that-is-wrong-0000", "/auth/auto/short"]) {
		const response = await fetch(`${url}${path}`, { redirect: "manual" });
		expect(response.status, path).toBe(404);
		expect(await response.text(), path).toBe("Not Found\n");
	}
});

test("the entry needs an account, and is closed when authentication is off", async () => {
	// No account yet: nothing to compare against, and nothing to log in as.
	const { url } = await openServer();
	expect((await fetch(`${url}/auth/auto/${TOKEN}`, { redirect: "manual" })).status).toBe(404);

	const root = mkdtempSync(join(tmpdir(), "sentinel-passwordless-noauth-"));
	roots.push(root);
	const open = await startSentinelServer({
		cwd: root,
		agentDir: root,
		host: "127.0.0.1",
		port: 0,
		gate: false,
		auth: false,
		consent: false,
	});
	servers.push(open);
	expect((await fetch(`${new URL(open.url).origin}/auth/auto/${TOKEN}`, { redirect: "manual" })).status).toBe(404);
});

test("changing the password through the API ends the entry", async () => {
	const { url, root, cookie } = await openEnabledServer();
	const changed = await json(url, "/api/auth/change-password", {
		method: "POST",
		cookie,
		body: JSON.stringify({ current: PASSWORD, next: "a better passphrase" }),
	});
	expect(changed.status).toBe(200);
	expect(readStoredAuth(root)?.passwordless).toBeUndefined();
	const fresh = changed.headers.get("set-cookie")?.split(";")[0] ?? "";
	expect((await json(url, "/api/auth/session", { cookie: fresh })).status).toBe(200);
	// The string that worked a moment ago is now just another 404.
	expect((await fetch(`${url}/auth/auto/${TOKEN}`, { redirect: "manual" })).status).toBe(404);
	// The settings page says so too.
	expect(await (await json(url, "/api/auth/passwordless", { cookie: fresh })).json()).toEqual({
		enabled: false,
		token: null,
		path: null,
		updatedAt: null,
	});
});
