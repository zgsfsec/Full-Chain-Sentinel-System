import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A stdio MCP server for tests: newline-delimited JSON-RPC on stdin/stdout, which
 * is what `StdioTransport` speaks. It answers `initialize` and `tools/list` with
 * the one tool it is given, exits when its stdin closes as a real server does,
 * and writes its pid to a file so a test can tell whether it is still running.
 */
export function writeStdioMcpServer(dir: string, tool: string): { path: string; running(): number[] } {
	const path = join(dir, "stdio-mcp.mjs");
	const pidFile = join(dir, "stdio-mcp.pids");
	writeFileSync(
		path,
		`import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(pidFile)}, process.pid + "\\n");
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let index;
	while ((index = buffer.indexOf("\\n")) >= 0) {
		const line = buffer.slice(0, index);
		buffer = buffer.slice(index + 1);
		if (!line.trim()) continue;
		const message = JSON.parse(line);
		if (message.id === undefined) continue;
		const result =
			message.method === "initialize"
				? {
						protocolVersion: message.params?.protocolVersion ?? "2024-11-05",
						capabilities: { tools: {} },
						serverInfo: { name: "stdio-fake", version: "1.0.0" },
					}
				: message.method === "tools/list"
					? { tools: [{ name: ${JSON.stringify(tool)}, inputSchema: { type: "object" } }] }
					: {};
		process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
	}
});
// A real server goes once its stdin closes. A leaked one never sees that, and stays.
process.stdin.on("end", () => process.exit(0));
`,
	);
	return {
		path,
		/** Pids of the servers started from this file that are still running, oldest first. */
		running: () => {
			if (!existsSync(pidFile)) return [];
			return readFileSync(pidFile, "utf8")
				.split("\n")
				.filter(Boolean)
				.map(Number)
				.filter((pid) => {
					try {
						process.kill(pid, 0);
						return true;
					} catch {
						return false;
					}
				});
		},
	};
}
