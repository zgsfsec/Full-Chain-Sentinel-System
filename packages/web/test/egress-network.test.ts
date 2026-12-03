import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { sidecarNetworkFlags } from "../src/container-network.ts";
import * as docker from "../src/docker.ts";
import { connectEgressWorker } from "../src/egress-network.ts";
import { EGRESS_RUNTIME } from "../src/egress-runtime.ts";
import { readNetworkSecurity, validateNetworkSecurity, writeNetworkSecurity } from "../src/network-security.ts";
import { readNetworkChanges } from "../src/network-security-store.ts";
import { createNetworkSecurityTools, decideNetworkRule, requestNetworkRule } from "../src/network-security-tool.ts";
import type { NetworkSecurityConfig } from "../src/network-security-types.ts";
import { createProjectNetwork } from "../src/project-network.ts";

const roots: string[] = [];
const config: NetworkSecurityConfig = {
	enabled: true,
	mode: "allowlist",
	allowPrivate: false,
	agentAdditions: "approval",
	allow: [],
};
function setup() {
	const dir = mkdtempSync(join(tmpdir(), "sentinel-egress-"));
	roots.push(dir);
	writeFileSync(
		join(dir, "projects.json"),
		JSON.stringify({ projects: [{ id: "p1", workDir: join(dir, "work"), container: "work-p1", gateway: true }] }),
	);
	writeNetworkSecurity(dir, "p1", config);
	vi.spyOn(docker, "runDocker").mockResolvedValue({ code: 1, stdout: "", stderr: "No such container" });
	return dir;
}
afterEach(() => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("normalizes domains and accepts CIDR without widening private mode", () => {
	const result = validateNetworkSecurity({
		...config,
		allow: [
			{ cidr: "*.BAIDU.com.", protocol: "any", ports: "" },
			{ cidr: "123.123.123.0/24", protocol: "tcp", ports: "443" },
			{ cidr: "2001:db8::/32", protocol: "udp", ports: "100-200" },
		],
	});
	expect(result.allow[0].cidr).toBe("*.baidu.com");
	for (const cidr of [
		"*",
		"*.com",
		"a.*.com",
		"bad..test",
		"-bad.test",
		"https://baidu.com",
		"10.0.0.1/33",
		"999.1.1.1",
		"a/b.test",
		"x.test;evil",
		"a@b.test",
	]) {
		expect(() => validateNetworkSecurity({ ...config, allow: [{ cidr, protocol: "any", ports: "" }] })).toThrow();
	}
	expect(() =>
		validateNetworkSecurity({ enabled: true, allow: [{ cidr: "baidu.com", protocol: "any", ports: "" }] }),
	).toThrow();
	expect(() => validateNetworkSecurity({ ...config, mode: "invalid" })).toThrow();
});

test("requests remain pending until approved and are scoped to their project", async () => {
	const dir = setup();
	const rule = { cidr: "*.baidu.com", protocol: "any" as const, ports: "" };
	const request = await requestNetworkRule(dir, "p1", rule, "fetch the selected target", "session-a");
	expect(request.state).toBe("pending");
	expect(readNetworkSecurity(dir, "p1").allow).toEqual([]);
	expect(await requestNetworkRule(dir, "p1", rule, "same destination", "session-b")).toEqual(request);
	await expect(decideNetworkRule(dir, "p2", request.id, true, () => {})).rejects.toThrow();
	await expect(
		decideNetworkRule(dir, "p1", request.id, true, () => {
			throw new Error("login expired");
		}),
	).rejects.toThrow("login expired");
	expect(readNetworkSecurity(dir, "p1").allow).toEqual([]);
	await decideNetworkRule(dir, "p1", request.id, true, () => {});
	expect(readNetworkSecurity(dir, "p1").allow).toEqual([rule]);
	expect(readNetworkChanges(dir, "p1")[0].state).toBe("approved");
	await expect(decideNetworkRule(dir, "p1", request.id, true, () => {})).rejects.toThrow("已处理");
});

test("rejection does not grant access and concurrent automatic additions do not overwrite each other", async () => {
	const dir = setup();
	const request = await requestNetworkRule(
		dir,
		"p1",
		{ cidr: "bad.test", protocol: "tcp", ports: "443" },
		"target",
		"s1",
	);
	await decideNetworkRule(dir, "p1", request.id, false, () => {});
	expect(readNetworkSecurity(dir, "p1").allow).toEqual([]);
	writeNetworkSecurity(dir, "p1", { ...config, agentAdditions: "auto" });
	const results = await Promise.all(
		["a.test", "b.test"].map((cidr) =>
			requestNetworkRule(dir, "p1", { cidr, protocol: "any", ports: "" }, "target", "s1"),
		),
	);
	expect(results.map((result) => result.state)).toEqual(["auto", "auto"]);
	expect(readNetworkSecurity(dir, "p1").allow.map((rule) => rule.cidr)).toEqual(["a.test", "b.test"]);
	expect(readNetworkSecurity(dir, "p2").allow).toEqual([]);
});

test("tools capture the project supplied by their owning session", async () => {
	const dir = setup();
	for (const id of ["p1", "missing", null]) {
		const tools: string[] = [];
		await createNetworkSecurityTools(
			dir,
			id,
		)({ registerTool: (tool: { name: string }) => tools.push(tool.name) } as never);
		expect(tools).toEqual(id === "p1" ? ["network_allowlist_read", "network_allowlist_add"] : []);
	}
});

test("host-side project requests use the isolated container even when its proxy is off", async () => {
	const dir = setup();
	const ensureReady = vi.fn(async () => true);
	const checkSidecar = vi.fn(async () => ({ exists: true, joined: true, netnsStale: false, configStale: false }));
	const prepare = createProjectNetwork(dir, "p1", { ensureReady, checkSidecar });
	const signal = new AbortController().signal;
	expect((await prepare(signal))?.container).toBe("work-p1");
	expect(ensureReady).toHaveBeenCalledTimes(1);
	writeNetworkSecurity(dir, "p1", { ...config, allowPrivate: true });
	expect((await prepare(signal))?.container).toBe("work-p1");
	expect(ensureReady).toHaveBeenCalledTimes(2);
	checkSidecar.mockResolvedValue({ exists: true, joined: false, netnsStale: true, configStale: false });
	writeNetworkSecurity(dir, "p1", config);
	await expect(prepare(signal)).rejects.toThrow("网络");
});

test("raw capabilities are confined to a networkless worker and helper failures contain it", async () => {
	const flags = sidecarNetworkFlags("gateway", "allowlist");
	expect(flags).toEqual(expect.arrayContaining(["none", "ALL", "NET_RAW", "NET_ADMIN", "no-new-privileges"]));
	expect(flags).not.toContain("container:gateway");
	const run = vi.fn<typeof docker.runDocker>().mockResolvedValue({ code: 1, stdout: "", stderr: "failure" });
	await expect(connectEgressWorker("work", "gateway", run)).rejects.toThrow("隔离");
	expect(run.mock.calls.map(([args]) => args[0])).toEqual(["run", "pause", "stop"]);
	expect(run.mock.calls[0][0]).toEqual(expect.arrayContaining(["container:gateway", "container:work"]));
});

test("Python policies cover raw ingress, IPv6, metadata precedence and DNS expiry", () => {
	const dir = setup();
	// Pure policy harness; dnspython is supplied by the gateway image and tested in Docker.
	const source = EGRESS_RUNTIME.slice(0, EGRESS_RUNTIME.lastIndexOf("\ntry:")).replace(
		"import dns.message, dns.query, dns.rcode, dns.rdatatype, dns.resolver\n",
		"",
	);
	const script = join(dir, "rules.py");
	writeFileSync(
		script,
		`${source}
local_networks = lambda version: ['2001:db8:1::/64'] if version == 6 else ['172.19.0.0/16']
cfg = {'enabled': True, 'allowPrivate': True, 'allow': [{'cidr': '*.baidu.com', 'protocol': 'tcp', 'ports': '443'}, {'cidr': '169.254.169.254', 'protocol': 'any', 'ports': ''}]}
assert matches('*.baidu.com', 'baidu.com')
assert matches('*.baidu.com', 'a.b.baidu.com.')
assert not matches('*.baidu.com', 'evilbaidu.com')
assert not matches('*.baidu.com', 'baidu.com.evil.test')
records = [{'ip': '1.2.3.4', 'rule': 0, 'until': 2000000000}]
for table in ('raw', 'filter'):
    rules = expected(cfg, 4, table, records)
    assert rules['SE_ORIGIN'][0] == ['!', '-s', '10.254.254.2/32', '-j', 'DROP']
    assert rules['SE_ORIGIN'][-1] == ['-j', 'DROP']
    assert rules['SE_FORWARD'][-1] == ['-j', 'DROP']
    assert rules['SE_DNS'][0][:6] == ['-d', '1.2.3.4/32', '-p', 'tcp', '--dport', '443']
    assert '--datestop' in rules['SE_DNS'][0]
    assert rules['SE_ORIGIN'].index(['-d', '169.254.169.254/32', '-j', 'ACCEPT']) < rules['SE_ORIGIN'].index(['-d', '169.254.0.0/16', '-j', 'DROP'])
    assert rules['SE_ORIGIN'].index(['-d', '100.100.100.200/32', '-j', 'DROP']) < rules['SE_ORIGIN'].index(['-d', '100.64.0.0/10', '-j', 'ACCEPT'])
    six = expected(cfg, 6, table, [])
    assert ['-d', '2001:db8:1::/64', '-j', 'ACCEPT'] in six['SE_ORIGIN']
    assert ['-d', 'fd00:ec2::254/128', '-j', 'DROP'] in six['SE_ORIGIN']
assert expected({**cfg, 'enabled': False}, 4, 'raw', [])['SE_FORWARD'] == [['-j', 'ACCEPT']]
print('verified')
`,
	);
	const result = spawnSync("python3", [script], { encoding: "utf8", timeout: 10000 });
	expect(result.stderr).toBe("");
	expect(result.status).toBe(0);
	expect(result.stdout).toContain("verified");
	expect(readFileSync(script, "utf8")).toContain("--datestop");
});
