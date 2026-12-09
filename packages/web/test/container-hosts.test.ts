/**
 * 容器 hosts：哪些记录能存、存下来怎么写进容器、容器重启后怎么补回去。
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
	applyContainerHosts,
	HOSTS_APPLY_SCRIPT,
	parseHostEntries,
	readContainerHosts,
	readProjectHostEntries,
	renderHostsBlock,
	saveProjectHostEntries,
} from "../src/container-hosts.ts";

const ORIGINAL = "127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost\n192.168.1.5\tdf7ae96db856\n";

/** Run the real script against a temporary file instead of the container's /etc/hosts. */
function applyTo(file: string, lines: string[]): string {
	execFileSync("sh", ["-c", HOSTS_APPLY_SCRIPT.replaceAll("/etc/hosts", file), "zg", ...lines]);
	return readFileSync(file, "utf-8");
}

function tempFile(content: string): string {
	const dir = mkdtempSync(join(tmpdir(), "sentinel-hosts-"));
	const file = join(dir, "hosts");
	writeFileSync(file, content);
	return file;
}

describe("what may be saved", () => {
	test("an address and a host name are required, and the name is lowercased", () => {
		expect(parseHostEntries([{ ip: "10.0.0.1", host: "Target.Example.COM" }])).toEqual({
			entries: [{ ip: "10.0.0.1", host: "target.example.com" }],
		});
		expect(
			parseHostEntries([
				{ ip: "10.0.0.1", host: "a" },
				{ ip: "::1", host: "b.example" },
			]),
		).toEqual({
			entries: [
				{ ip: "10.0.0.1", host: "a" },
				{ ip: "::1", host: "b.example" },
			],
		});
	});

	test("anything that is not an IP and a host name is refused, with the line that is wrong", () => {
		expect(parseHostEntries("nope")).toEqual({ error: "hosts 记录必须是数组" });
		expect(parseHostEntries([{ ip: "example.com", host: "a" }])).toEqual({
			error: "第 1 条 hosts 记录不合格：地址必须是 IP，主机名不能含空格",
		});
		expect(parseHostEntries([{ ip: "10.0.0.1", host: "a b" }])).toEqual({
			error: "第 1 条 hosts 记录不合格：地址必须是 IP，主机名不能含空格",
		});
		expect(parseHostEntries([{ ip: "10.0.0.1" }])).toEqual({
			error: "第 1 条 hosts 记录不合格：地址必须是 IP，主机名不能含空格",
		});
	});

	test("a name twice is refused: the container would silently keep the first line", () => {
		expect(
			parseHostEntries([
				{ ip: "10.0.0.1", host: "a.example" },
				{ ip: "10.0.0.2", host: "A.example" },
			]),
		).toEqual({ error: "主机名重复：a.example" });
	});

	test("a list longer than the limit is refused", () => {
		const many = Array.from({ length: 201 }, (_, index) => ({ ip: "10.0.0.1", host: `h${index}.example` }));
		expect(parseHostEntries(many)).toEqual({ error: "hosts 记录最多 200 条" });
	});

	test("the block is fenced, and an empty list has no block at all", () => {
		expect(renderHostsBlock([])).toEqual([]);
		expect(renderHostsBlock([{ ip: "10.0.0.1", host: "a.example" }])).toEqual([
			"# >>> sentinel-network-tools >>>",
			"10.0.0.1 a.example",
			"# <<< sentinel-network-tools <<<",
		]);
	});
});

describe("the saved entries", () => {
	test("they are stored per project, and an unknown project has none", () => {
		const agentDir = mkdtempSync(join(tmpdir(), "sentinel-agent-"));
		expect(readProjectHostEntries(agentDir, "p1")).toEqual([]);
		saveProjectHostEntries(agentDir, "p1", [{ ip: "10.0.0.1", host: "a.example" }]);
		saveProjectHostEntries(agentDir, "p2", [{ ip: "10.0.0.2", host: "b.example" }]);
		expect(readProjectHostEntries(agentDir, "p1")).toEqual([{ ip: "10.0.0.1", host: "a.example" }]);
		expect(readProjectHostEntries(agentDir, "p2")).toEqual([{ ip: "10.0.0.2", host: "b.example" }]);
		expect(readProjectHostEntries(agentDir, "p3")).toEqual([]);
	});

	test("saving nothing forgets the project, and a corrupt file is not a crash", () => {
		const agentDir = mkdtempSync(join(tmpdir(), "sentinel-agent-"));
		saveProjectHostEntries(agentDir, "p1", [{ ip: "10.0.0.1", host: "a.example" }]);
		saveProjectHostEntries(agentDir, "p1", []);
		expect(readProjectHostEntries(agentDir, "p1")).toEqual([]);
		writeFileSync(join(agentDir, "container-hosts.json"), "{ not json");
		expect(readProjectHostEntries(agentDir, "p1")).toEqual([]);
	});
});

describe("writing the container's file", () => {
	test("the block is added next to the lines that were already there", () => {
		const file = tempFile(ORIGINAL);
		const written = applyTo(file, renderHostsBlock([{ ip: "10.0.0.1", host: "a.example" }]));
		expect(written).toBe(
			`${ORIGINAL}# >>> sentinel-network-tools >>>\n10.0.0.1 a.example\n# <<< sentinel-network-tools <<<\n`,
		);
	});

	test("writing again replaces the block instead of stacking a second one", () => {
		const file = tempFile(ORIGINAL);
		applyTo(file, renderHostsBlock([{ ip: "10.0.0.1", host: "a.example" }]));
		const written = applyTo(
			file,
			renderHostsBlock([
				{ ip: "10.0.0.2", host: "b.example" },
				{ ip: "10.0.0.3", host: "c.example" },
			]),
		);
		expect(written).toBe(
			`${ORIGINAL}# >>> sentinel-network-tools >>>\n10.0.0.2 b.example\n10.0.0.3 c.example\n# <<< sentinel-network-tools <<<\n`,
		);
	});

	test("an empty list takes the block out and leaves the rest of the file alone", () => {
		const file = tempFile(ORIGINAL);
		applyTo(file, renderHostsBlock([{ ip: "10.0.0.1", host: "a.example" }]));
		expect(applyTo(file, [])).toBe(ORIGINAL);
	});

	test("the entries reach the container as arguments, and a failure is reported", async () => {
		const calls: { script: string; args: string[] }[] = [];
		const ok = await applyContainerHosts("sentinel-1", [{ ip: "10.0.0.1", host: "a.example" }], {
			exec: async (_container, script, args) => {
				calls.push({ script, args });
				return { code: 0, stdout: "", stderr: "" };
			},
		});
		expect(ok).toEqual({ ok: true });
		expect(calls[0].script).toBe(HOSTS_APPLY_SCRIPT);
		expect(calls[0].args).toEqual([
			"# >>> sentinel-network-tools >>>",
			"10.0.0.1 a.example",
			"# <<< sentinel-network-tools <<<",
		]);

		const failed = await applyContainerHosts("sentinel-1", [], {
			exec: async () => ({ code: 1, stdout: "", stderr: "Read-only file system" }),
		});
		expect(failed).toEqual({ ok: false, error: "Read-only file system" });
	});

	test("reading the file returns it whole, and says so when the container refuses", async () => {
		const read = await readContainerHosts("sentinel-1", {
			exec: async () => ({ code: 0, stdout: ORIGINAL, stderr: "" }),
		});
		expect(read).toEqual({ ok: true, content: ORIGINAL });
		const refused = await readContainerHosts("sentinel-1", {
			exec: async () => ({ code: 1, stdout: "", stderr: "No such container" }),
		});
		expect(refused).toEqual({ ok: false, error: "No such container" });
	});
});
