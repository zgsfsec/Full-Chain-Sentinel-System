/**
 * Console-wide Frida settings stored in frida.json.
 *
 * The port is shared by the Android (droid_frida_*) and iOS (ios_frida_*) tools
 * and by the Android anti-detection script. Devices may run frida-server on a
 * non-standard port to match an operator's stealth baseline; 27042 is the
 * frida-server default.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const DEFAULT_FRIDA_PORT = 27042;

export interface SentinelFridaConfig {
	/** Port frida-server listens on (device 127.0.0.1:<port>); default 27042. */
	port: number;
}

export function fridaConfigPath(agentDir: string): string {
	return join(agentDir, "frida.json");
}

/** A valid TCP port, or the default when the stored value cannot be used. */
export function normalizeFridaPort(value: unknown): number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65_535
		? value
		: DEFAULT_FRIDA_PORT;
}

export function normalizeFridaConfig(raw: unknown): SentinelFridaConfig {
	const record = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
	return { port: normalizeFridaPort(record.port) };
}

/** Read the persisted settings; a missing or corrupt file reads as the default. */
export function readFridaConfig(agentDir: string): SentinelFridaConfig {
	const path = fridaConfigPath(agentDir);
	if (!existsSync(path)) return { port: DEFAULT_FRIDA_PORT };
	try {
		return normalizeFridaConfig(JSON.parse(readFileSync(path, "utf-8")));
	} catch {
		return { port: DEFAULT_FRIDA_PORT };
	}
}

export function writeFridaConfig(agentDir: string, config: SentinelFridaConfig): void {
	const path = fridaConfigPath(agentDir);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify({ port: normalizeFridaPort(config.port) }, null, "\t")}\n`, { mode: 0o600 });
	try {
		chmodSync(path, 0o600);
	} catch {
		// chmod is best-effort (some filesystems reject it)
	}
}
