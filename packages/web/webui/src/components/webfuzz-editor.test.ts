import { expect, test } from "vitest";
import { setWebFuzzProtocol, webFuzzProtocol } from "../../../src/webfuzz-protocol.ts";
import { prepareWebFuzzRaw } from "../../../src/webfuzz.ts";
import { editWebFuzzRaw } from "./webfuzz-editor.ts";

test("the protocol switch changes only the version on the request line", () => {
	const raw = "POST /a?b=1 HTTP/1.1\r\nHost: example.com\r\nContent-Type: text/plain\r\n\r\nline1\nline2";
	const h2 = setWebFuzzProtocol(raw, "HTTP/2");
	expect(h2).toBe("POST /a?b=1 HTTP/2\r\nHost: example.com\r\nContent-Type: text/plain\r\n\r\nline1\nline2");
	expect(webFuzzProtocol(raw)).toBe("HTTP/1.1");
	expect(webFuzzProtocol(h2)).toBe("HTTP/2");
	expect(setWebFuzzProtocol(h2, "HTTP/1.1")).toBe(raw);
	// Bare line feeds and a tab before the version pass the send path, so they pass here too.
	expect(setWebFuzzProtocol("GET /\tHTTP/1.0\nHost: x\n\n", "HTTP/2")).toBe("GET /\tHTTP/2\nHost: x\n\n");
	// Without a request line the draft is left alone; an empty one becomes a bare GET.
	expect(setWebFuzzProtocol("not a request\n", "HTTP/2")).toBe("not a request\n");
	expect(setWebFuzzProtocol("  ", "HTTP/2")).toBe("GET / HTTP/2\r\nHost: \r\n\r\n");
	for (const line of ["GET / HTTP/1.0", "GET / HTTP/3", "GET / HTTP/2.0", "GET /", "GET / HTTP/1.1 extra"])
		expect(webFuzzProtocol(`${line}\r\nHost: x\r\n\r\n`)).toBeUndefined();
	// A draft switched to HTTP/2 still passes the send path, body untouched.
	const prepared = prepareWebFuzzRaw({
		raw: h2,
		target: "http://example.com",
		route: "direct",
		timeoutMs: 1000,
		insecureTLS: false,
		fixContentLength: true,
	});
	expect(prepared).toMatch(/^POST \/a\?b=1 HTTP\/2\r\n/);
	expect(prepared.endsWith("line1\nline2")).toBe(true);
});

test("editing multipart headers preserves every original body byte and a valid form", async () => {
	const body = '--boundary\r\nContent-Disposition: form-data; name="field"\r\n\r\nvalue\r\n--boundary--\r\n';
	const raw = `POST /upload HTTP/1.1\r\nHost: example.com\r\nCookie: foo\r\nContent-Type: multipart/form-data; boundary=boundary\r\n\r\n${body}`;
	const edited = editWebFuzzRaw(raw, raw.replace(/\r\n/g, "\n").replace("Cookie: foo", "Cookie: bar"));
	expect(edited).toBe(raw.replace("Cookie: foo", "Cookie: bar"));
	const prepared = prepareWebFuzzRaw({ raw: edited, target: "http://example.com", route: "direct", timeoutMs: 1000, insecureTLS: false, fixContentLength: true });
	expect(prepared.endsWith(body)).toBe(true);
	expect(prepared).toContain(`Content-Length: ${Buffer.byteLength(body)}\r\n`);
	const form = await new Response(prepared.split("\r\n\r\n").slice(1).join("\r\n\r\n"), { headers: { "Content-Type": "multipart/form-data; boundary=boundary" } }).formData();
	expect(form.get("field")).toBe("value");
});

test("unchanged body line endings survive header edits, insertions and deletions", () => {
	for (const body of ["a\r\nb\r\n", "a\nb\n", "a\rb\r", "a\r\nb\nc\rd"]) {
		const raw = `POST / HTTP/1.1\r\nHost: example.com\r\nX-Test: old\r\n\r\n${body}`;
		const normalized = raw.replace(/\r\n?/g, "\n");
		for (const replacement of ["new", "", "extra long value"]) {
			expect(editWebFuzzRaw(raw, normalized.replace("X-Test: old", `X-Test: ${replacement}`))).toBe(raw.replace("X-Test: old", `X-Test: ${replacement}`));
		}
	}
});

test("body edits retain CRLF chunk framing and inserted lines use the current style", () => {
	const raw = "POST / HTTP/1.1\r\nHost: x\r\n\r\n3\r\nabc\r\n0\r\n\r\n";
	expect(editWebFuzzRaw(raw, raw.replace(/\r\n/g, "\n").replace("abc", "abd"))).toBe(raw.replace("abc", "abd"));
	expect(editWebFuzzRaw("a\r\nb", "a\nx\nb")).toBe("a\r\nx\r\nb");
	expect(editWebFuzzRaw("a\nb", "a\nx\nb")).toBe("a\nx\nb");
	expect(editWebFuzzRaw("a\r\nb", "")).toBe("");
	expect(editWebFuzzRaw("", "a\nb")).toBe("a\nb");
});
