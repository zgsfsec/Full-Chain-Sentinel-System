/**
 * Console-wide Frida settings: the port defaults to 27042, persists to
 * frida.json, and falls back to the default when the file or value is bad.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import {
	DEFAULT_FRIDA_PORT,
	fridaConfigPath,
	normalizeFridaConfig,
	normalizeFridaPort,
	readFridaConfig,
	writeFridaConfig,
} from "../src/frida-config.ts";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function agentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "sentinel-frida-config-"));
	dirs.push(dir);
	return dir;
}

// Regression test for #15
test("a missing frida.json reads as the default port 27042", () => {
	const dir = agentDir();
	expect(DEFAULT_FRIDA_PORT).toBe(27042);
	expect(readFridaConfig(dir)).toEqual({ port: 27042 });
});

// Regression test for #15
test("writing the global port persists it and reads it back", () => {
	const dir = agentDir();
	writeFridaConfig(dir, { port: 47042 });
	expect(JSON.parse(readFileSync(fridaConfigPath(dir), "utf-8"))).toEqual({ port: 47042 });
	expect(readFridaConfig(dir)).toEqual({ port: 47042 });
	writeFridaConfig(dir, { port: 27042 });
	expect(readFridaConfig(dir)).toEqual({ port: 27042 });
});

test("a corrupt or out-of-range frida.json falls back to 27042", () => {
	const dir = agentDir();
	writeFileSync(fridaConfigPath(dir), "{not json");
	expect(readFridaConfig(dir)).toEqual({ port: 27042 });
	writeFileSync(fridaConfigPath(dir), JSON.stringify({ port: 70000 }));
	expect(readFridaConfig(dir)).toEqual({ port: 27042 });
	writeFileSync(fridaConfigPath(dir), JSON.stringify({ port: "47042" }));
	expect(readFridaConfig(dir)).toEqual({ port: 27042 });
});

test("normalizeFridaPort accepts only integer TCP ports", () => {
	expect(normalizeFridaPort(1)).toBe(1);
	expect(normalizeFridaPort(47042)).toBe(47042);
	expect(normalizeFridaPort(65_535)).toBe(65_535);
	for (const bad of [0, -1, 65_536, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "47042", null, undefined]) {
		expect(normalizeFridaPort(bad)).toBe(27042);
	}
	expect(normalizeFridaConfig(null)).toEqual({ port: 27042 });
	expect(normalizeFridaConfig({ port: 47042 })).toEqual({ port: 47042 });
});
