/**
 * The observation digest: secrets are redacted, result text stays bounded, and
 * endpoint/parameter novelty is what the no-progress trigger reads.
 */

import { describe, expect, test } from "vitest";
import { digestRunningToolCall, digestToolCall, redact } from "../src/supervisor-digest.ts";

function digest(text: string, overrides: Partial<Parameters<typeof digestToolCall>[0]> = {}) {
	const seenEndpoints = overrides.seenEndpoints ?? new Set<string>();
	const seenParams = overrides.seenParams ?? new Set<string>();
	return digestToolCall({
		callId: "call-1",
		toolName: "bash",
		args: { command: "curl -s 'http://target/api/user?id=1%27'" },
		result: { content: [{ type: "text", text }] },
		isError: false,
		durationMs: 120,
		redactSecrets: true,
		seenEndpoints,
		seenParams,
		...overrides,
	});
}

describe("digestToolCall", () => {
	test("records status, endpoint and parameter novelty", () => {
		const { record } = digest("HTTP/1.1 200 OK\nhttps://target/api/user?id=1");
		expect(record.httpStatus).toBe(200);
		expect(record.newEndpoints).toContain("https://target/api/user");
		expect(record.newEndpoints.length).toBeGreaterThan(0);
		expect(record.newParams).toEqual(["id"]);
		expect(record.newEvidence).toBe(true);
		expect(record.signals).toContain("http:200");
	});

	test("does not call the same endpoint new twice", () => {
		const seenEndpoints = new Set<string>();
		const seenParams = new Set<string>();
		const first = digest("https://target/api/user?id=1", { seenEndpoints, seenParams });
		const second = digest("https://target/api/user?id=2", { seenEndpoints, seenParams });
		expect(first.record.newEvidence).toBe(true);
		expect(second.record.newEndpoints).toEqual([]);
		expect(second.record.newParams).toEqual([]);
		expect(second.record.newEvidence).toBe(false);
	});

	test("redacts headers and bearer tokens from args and output", () => {
		const { record } = digest("Authorization: Bearer super-secret-token\nhttps://target/x?token=abc");
		expect(record.args).not.toContain("super-secret");
		expect(record.outputHead).not.toContain("super-secret-token");
		expect(record.outputHead).toContain("[REDACTED]");
	});

	test("keeps a stable fingerprint across object key order", () => {
		const one = digest("", { args: { a: 1, b: 2 } });
		const two = digest("", { args: { b: 2, a: 1 } });
		expect(one.fingerprint).toBe(two.fingerprint);
	});

	test("marks errors and keeps a null HTTP status when none is present", () => {
		const { record } = digest("connection refused", { isError: true });
		expect(record.status).toBe("error");
		expect(record.httpStatus).toBeNull();
		expect(record.signals).toContain("error:connection-error");
	});

	test("a stored source submission is new evidence; a refused one is not", () => {
		const stored = digest("已入库：接口映射 2 条，业务实体 1 个，状态机 0 个，业务规则 1 条。", {
			toolName: "source_model_submit",
			args: { apis: [] },
		});
		expect(stored.record.newEvidence).toBe(true);
		expect(stored.record.signals).toContain("finding");
		const refused = digest("提交被拒绝，未入库：\n- apis[0] 的 line 必须是从 1 开始的行号。", {
			toolName: "source_model_submit",
			args: { apis: [] },
			isError: true,
		});
		expect(refused.record.newEvidence).toBe(false);
		expect(refused.record.signals).not.toContain("finding");
	});
});

test("running-call summaries redact secrets without treating intended requests as evidence", () => {
	const { record } = digestRunningToolCall({
		callId: "call-running",
		toolName: "bash",
		args: { command: "curl -H 'Authorization: Bearer super-secret-token' https://target/api" },
		at: 1_700_000_000_000,
		durationMs: 30_000,
		redactSecrets: true,
	});
	expect(record.status).toBe("running");
	expect(record.args).not.toContain("super-secret-token");
	expect(record.durationMs).toBe(30_000);
	expect(record.newEvidence).toBe(false);
	expect(record.newEndpoints).toEqual([]);
});

test("redact leaves ordinary text alone", () => {
	expect(redact("nmap -sV 10.0.0.1")).toBe("nmap -sV 10.0.0.1");
});

test("a cookie keeps its name and loses its value", () => {
	// The name is what says Shiro, or Java; the value is a session, and is what gets hidden.
	// With the whole pair blanked, the supervisor was asked to judge the Shiro card by `Set-Cookie: [REDACTED]`.
	expect(redact("Set-Cookie: rememberMe=deleteMe; Path=/; Max-Age=0; HttpOnly")).toBe(
		"Set-Cookie: rememberMe=[REDACTED]; Path=/; Max-Age=0; HttpOnly",
	);
	expect(redact("Cookie: JSESSIONID=8E0A2B1C; rememberMe=1")).toBe(
		"Cookie: JSESSIONID=[REDACTED]; rememberMe=[REDACTED]",
	);
	// A quoted value, as a header carries it and as the arguments serialise it.
	expect(redact('Set-Cookie: sid="a b"; Path=/')).toBe("Set-Cookie: sid=[REDACTED]; Path=/");
	expect(redact(`{"command":"curl -H 'Cookie: sid=abc' http://target/"}`)).toBe(
		`{"command":"curl -H 'Cookie: sid=[REDACTED]' http://target/"}`,
	);
	// A value with no name in front of it is hidden whole.
	expect(redact("Cookie: abc123")).toBe("Cookie: [REDACTED]");
	// A response cookie quoted whole has no name to show.
	expect(redact('Set-Cookie: "sid=abc"')).toBe("Set-Cookie: [REDACTED]");
	expect(redact('Set-Cookie: \\"sid=abc\\"')).toBe("Set-Cookie: [REDACTED]");
	// A cookie under another header name is a cookie still.
	expect(redact("X-Cookie: sid=abc")).toBe("X-Cookie: sid=[REDACTED]");
	// Nothing else changed.
	expect(redact("password: hunter2")).toBe("password: [REDACTED]");
	expect(redact("https://user:pass@host/")).toBe("https://user:[REDACTED]@host/");
});
