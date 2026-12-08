import { expect, test } from "vitest";
import { commandArgument, rawCallText } from "./tool-call-raw.ts";

test("a shell call keeps its whole command, not a summary", () => {
	const command = "nmap -sV -p 80,443,8080,8443 --script http-title,ssl-cert -oN /work/recon/nmap-full.txt 10.10.4.21";
	expect(rawCallText({ command, timeout: 300 })).toBe(command);
});

test("cmd and script count as commands too", () => {
	expect(commandArgument({ cmd: "id" })).toBe("id");
	expect(commandArgument({ script: "python3 poc.py" })).toBe("python3 poc.py");
	expect(commandArgument({ path: "/tmp/a" })).toBeUndefined();
});

test("any other call shows every argument as indented JSON", () => {
	expect(rawCallText({ path: "/work/exploit/ssrf.py", offset: 1, limit: 120 })).toBe(
		'{\n  "path": "/work/exploit/ssrf.py",\n  "offset": 1,\n  "limit": 120\n}',
	);
});

test("nested arguments survive the raw text", () => {
	const raw = rawCallText({
		title: "/api/report/export 未授权导出",
		poc: { filename: "export_leak.py", command: "python3 export_leak.py" },
	});
	expect(raw).toContain('"poc": {');
	expect(raw).toContain('    "command": "python3 export_leak.py"');
});

test("a call without arguments has no raw text", () => {
	expect(rawCallText(undefined)).toBe("");
	expect(commandArgument(undefined)).toBeUndefined();
});
