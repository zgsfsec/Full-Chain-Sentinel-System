import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { NetworkSecurityChange } from "./network-security-types.ts";

function pathFor(agentDir: string, id: string): string {
	if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new Error("项目 ID 无效");
	return join(agentDir, "network-security", `${id}.changes.json`);
}

export function readNetworkChanges(agentDir: string, id: string): NetworkSecurityChange[] {
	const path = pathFor(agentDir, id);
	return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as NetworkSecurityChange[]) : [];
}

/** Call under the requests lock; pending requests are never evicted by history. */
export function writeNetworkChanges(agentDir: string, id: string, changes: NetworkSecurityChange[]): void {
	const path = pathFor(agentDir, id);
	mkdirSync(join(agentDir, "network-security"), { recursive: true, mode: 0o700 });
	const kept = [
		...changes.filter((item) => item.state === "pending"),
		...changes.filter((item) => item.state !== "pending").slice(0, 200),
	].sort((a, b) => b.at - a.at);
	writeFileSync(`${path}.tmp`, JSON.stringify(kept), { mode: 0o600 });
	renameSync(`${path}.tmp`, path);
}
