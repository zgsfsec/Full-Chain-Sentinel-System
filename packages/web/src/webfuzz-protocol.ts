/**
 * Which HTTP version a WebFuzz request goes out with is written in its request
 * line (`GET / HTTP/2`), the way Burp Repeater does it. These helpers keep the
 * page's switch and the draft in step. The browser imports them too, so nothing
 * here may depend on Node.
 */

export type WebFuzzProtocol = "HTTP/1.1" | "HTTP/2";

const REQUEST_LINE = /^(\S+)\s+(\S+)\s+(HTTP\/\d(?:\.\d)?)$/;

/** The version the request line names, or undefined for another version or no request line. */
export function webFuzzProtocol(raw: string): WebFuzzProtocol | undefined {
	const match = REQUEST_LINE.exec(raw.split(/\r?\n/, 1)[0] ?? "");
	return match && (match[3] === "HTTP/1.1" || match[3] === "HTTP/2") ? match[3] : undefined;
}

/**
 * The same request with its request line set to `protocol`. Everything after the
 * version is left alone, so a pasted body keeps its bytes. An empty draft gets a
 * bare GET.
 */
export function setWebFuzzProtocol(raw: string, protocol: WebFuzzProtocol): string {
	const line = raw.split(/\r?\n/, 1)[0] ?? "";
	const match = REQUEST_LINE.exec(line);
	if (!match) return raw.trim() ? raw : `GET / ${protocol}\r\nHost: \r\n\r\n`;
	return raw.slice(0, line.length - match[3].length) + protocol + raw.slice(line.length);
}
