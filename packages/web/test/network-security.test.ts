import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { sidecarNetworkFlags } from "../src/container-network.ts";
import * as docker from "../src/docker.ts";
import * as gateway from "../src/gateway.ts";
import {
	containWorker,
	hardenedWorker,
	networkSecurityStatus,
	readNetworkSecurity,
	requireSecureWorker,
	validateNetworkSecurity,
	writeNetworkSecurity,
} from "../src/network-security.ts";
import { NETWORK_SECURITY_RUNTIME } from "../src/network-security-runtime.ts";
import { saveProjectNetworkSecurity } from "../src/projects.ts";

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function setup() {
	const dir = mkdtempSync(join(tmpdir(), "sentinel-security-"));
	roots.push(dir);
	const project = { id: "p1", name: "P", container: "work-p1", workDir: dir, createdAt: "", gateway: true };
	writeFileSync(join(dir, "projects.json"), JSON.stringify({ projects: [project] }));
	return { dir, project };
}
const ok = { code: 0, stdout: "", stderr: "" };
const hardened = {
	Config: { User: "0:0" },
	HostConfig: {
		NetworkMode: "container:sentinel-sb-p1",
		CapDrop: ["ALL"],
		CapAdd: ["DAC_OVERRIDE", "CHOWN", "FOWNER"],
		SecurityOpt: ["no-new-privileges"],
		Privileged: false,
	},
	Mounts: [],
};

test("configuration defaults off, isolates projects, and a corrupt file never disables protection", () => {
	const { dir } = setup();
	expect(readNetworkSecurity(dir, "p1")).toEqual({ enabled: false, allow: [] });
	writeNetworkSecurity(dir, "p1", {
		enabled: true,
		allow: [{ cidr: "192.168.1.10/32", protocol: "tcp", ports: "8000-8100" }],
	});
	expect(readNetworkSecurity(dir, "p1").enabled).toBe(true);
	expect(readNetworkSecurity(dir, "p2").enabled).toBe(false);
	writeFileSync(join(dir, "network-security", "p1.json"), "broken");
	expect(() => readNetworkSecurity(dir, "p1")).toThrow();
	expect(() => readNetworkSecurity(dir, "../escape")).toThrow();
});

test.each([
	{ cidr: "internal.example", protocol: "tcp", ports: "443" },
	{ cidr: "10.0.0.1/33", protocol: "tcp", ports: "443" },
	{ cidr: "fe80::1%eth0", protocol: "tcp", ports: "443" },
	{ cidr: "::/129", protocol: "tcp", ports: "443" },
	{ cidr: "10.0.0.1", protocol: "any", ports: "443" },
	{ cidr: "10.0.0.1", protocol: "tcp", ports: "0" },
	{ cidr: "10.0.0.1", protocol: "tcp", ports: "80; echo unsafe" },
	{ cidr: "10.0.0.1", protocol: "udp", ports: "90-80" },
	{ cidr: "10.0.0.1", protocol: "tcp", ports: "65536" },
])("refuses invalid or ambiguous whitelist input: %o", (rule) => {
	expect(() => validateNetworkSecurity({ enabled: true, allow: [rule] })).toThrow();
});

test("accepts IPv4/IPv6 CIDRs and all-port protocol exceptions", () => {
	expect(
		validateNetworkSecurity({
			enabled: true,
			allow: [
				{ cidr: "fd00::/64", protocol: "udp", ports: "53" },
				{ cidr: "10.0.0.0/8", protocol: "any", ports: "" },
			],
		}).allow,
	).toHaveLength(2);
	expect(sidecarNetworkFlags("gateway", true)).toEqual([
		"--network",
		"container:gateway",
		"--cap-drop",
		"ALL",
		"--cap-add",
		"DAC_OVERRIDE",
		"--cap-add",
		"CHOWN",
		"--cap-add",
		"FOWNER",
		"--security-opt",
		"no-new-privileges",
		"--user",
		"0:0",
	]);
});

test("protection requires actual Docker capabilities, namespace and privilege settings", async () => {
	const run = vi.fn<typeof docker.runDocker>().mockImplementation(async (args) => ({
		...ok,
		stdout: args.includes("{{.Id}}") ? "gateway-id" : JSON.stringify(hardened),
	}));
	expect(await hardenedWorker("work", "sentinel-sb-p1", run)).toBe(true);
	for (const patch of [
		{ CapAdd: ["NET_RAW"] },
		{ CapAdd: ["NET_ADMIN"] },
		{ CapAdd: ["SETGID"] },
		{ CapAdd: ["SETUID"] },
		{ CapAdd: ["SETFCAP"] },
		{ CapAdd: ["SYS_ADMIN"] },
		{ Privileged: true },
		{ SecurityOpt: [] },
		{ NetworkMode: "host" },
		{ PidMode: "host" },
	]) {
		run.mockResolvedValue({
			...ok,
			stdout: JSON.stringify({ ...hardened, HostConfig: { ...hardened.HostConfig, ...patch } }),
		});
		expect(await hardenedWorker("work", "sentinel-sb-p1", run)).toBe(false);
	}
});

test("an old container is paused without deleting its layer, and cannot be silently started again", async () => {
	const { dir, project } = setup();
	const calls: string[][] = [];
	const run = vi.spyOn(docker, "runDocker").mockImplementation(async (args) => {
		calls.push(args);
		return { ...ok, stdout: args.includes("{{json .}}") ? "{}" : "true false" };
	});
	vi.spyOn(gateway, "ensureGateway").mockResolvedValue({ ok: true });
	const status = await saveProjectNetworkSecurity(dir, project.id, { enabled: true, allow: [] });
	expect(status.state).toBe("blocked");
	expect(readNetworkSecurity(dir, project.id).enabled).toBe(true);
	expect(calls.some((args) => args[0] === "pause")).toBe(true);
	expect(calls.some((args) => ["rm", "unpause", "start"].includes(args[0]))).toBe(false);
	await expect(requireSecureWorker(dir, project, run)).rejects.toThrow("重建容器");
});

test("apply errors keep hardened work paused; success resumes only after gateway verification", async () => {
	const { dir, project } = setup();
	let paused = false;
	const run = vi.spyOn(docker, "runDocker").mockImplementation(async (args) => {
		if (args[0] === "pause") paused = true;
		if (args[0] === "unpause") paused = false;
		return {
			...ok,
			stdout: args.includes("{{json .}}")
				? JSON.stringify(hardened)
				: args.includes("{{.Id}}")
					? "sentinel-sb-p1"
					: args[0] === "inspect"
						? `true ${paused}`
						: "",
		};
	});
	const ensure = vi.spyOn(gateway, "ensureGateway").mockResolvedValue({ ok: false, error: "Firewall denied" });
	expect((await saveProjectNetworkSecurity(dir, project.id, { enabled: true, allow: [] })).state).toBe("blocked");
	expect(paused).toBe(true);
	paused = false;
	ensure.mockResolvedValue({ ok: true });
	expect((await saveProjectNetworkSecurity(dir, project.id, { enabled: true, allow: [] })).state).toBe("protected");
	expect(paused).toBe(false);
	expect(
		run.mock.calls.some(
			([args]) => args.includes("status") && args.includes(JSON.stringify({ enabled: true, allow: [] })),
		),
	).toBe(true);
});

test("a project switch during Docker inspection prevents writing the other project's policy", async () => {
	const { dir, project } = setup();
	let authorized = true;
	vi.spyOn(docker, "runDocker").mockImplementation(async () => {
		authorized = false;
		return ok;
	});
	await expect(
		saveProjectNetworkSecurity(dir, project.id, { enabled: true, allow: [] }, () => {
			if (!authorized) throw new Error("project switched");
		}),
	).rejects.toThrow("project switched");
	expect(readNetworkSecurity(dir, project.id).enabled).toBe(false);
});

test("failure to pause falls back to stop, and reports when containment itself fails", async () => {
	const run = vi
		.fn<typeof docker.runDocker>()
		.mockResolvedValueOnce({ code: 1, stdout: "", stderr: "pause unavailable" })
		.mockResolvedValueOnce(ok);
	await containWorker("work", run);
	expect(run.mock.calls[1][0]).toEqual(["stop", "--time", "1", "work"]);
	run.mockResolvedValue({ code: 1, stdout: "", stderr: "Docker unavailable" });
	await expect(containWorker("work", run)).rejects.toThrow("隔离未生效");
});

test("the state never says protected for an unverified gateway or stopped worker", async () => {
	const { dir, project } = setup();
	writeNetworkSecurity(dir, project.id, { enabled: true, allow: [] });
	const run = vi.fn<typeof docker.runDocker>().mockResolvedValue({ ...ok, stdout: "false false" });
	expect((await networkSecurityStatus(dir, project, run)).state).toBe("stopped");
	run.mockImplementation(async (args) => ({
		code: args.includes("status") ? 1 : 0,
		stdout: args.includes("{{json .}}") ? JSON.stringify(hardened) : "true false",
		stderr: "",
	}));
	expect((await networkSecurityStatus(dir, project, run)).state).toBe("blocked");
});

test("real Python runtime builds both families and both layers, and detects removed rules", () => {
	const { dir } = setup();
	writeFileSync(
		join(dir, "security.json"),
		JSON.stringify({
			enabled: true,
			allow: [{ cidr: "10.0.0.5", protocol: "tcp", ports: "8080" }],
			hostNetworks: ["2001:db8:123::1/64"],
		}),
	);
	writeFileSync(join(dir, "port"), "18888");
	writeFileSync(join(dir, "security.py"), NETWORK_SECURITY_RUNTIME);
	const source = NETWORK_SECURITY_RUNTIME.slice(0, NETWORK_SECURITY_RUNTIME.lastIndexOf("\ntry:"));
	const harness = `${source}
root = pathlib.Path(sys.argv[1])
state = root / 'state'
families = lambda: ['iptables', 'ip6tables']
records = []
def fake(args, required=True):
    if args[0] == 'ip':
        return type('Reply', (), {'stdout': '[]'})()
    index = 5 if '-t' in args else 3
    table = args[4] if '-t' in args else 'filter'
    command, target = args[index:index+2]
    rest = args[index+2:]
    key = (args[0], table, target, *rest)
    code, output = 0, ''
    if command == '-A': records.append(key)
    elif command == '-I': records.insert(0, (args[0], table, target, *rest[1:]))
    elif command == '-C': code = 0 if key in records else 1
    elif command == '-D':
        if key in records: records.remove(key)
    elif command == '-F': records[:] = [r for r in records if r[:3] != key[:3]]
    elif command == '-S': output = json.dumps([r for r in records if r[:3] == key[:3]])
    if required and code: raise RuntimeError('missing rule')
    return type('Reply', (), {'returncode': code, 'stdout': output})()
run = fake
apply()
assert any('10.0.0.5/32' in r and '--dport' in r and '8080' in r for r in records)
assert any('fc00::/7' in r and 'DROP' in r and r[1] == 'raw' for r in records)
assert any('169.254.0.0/16' in r and 'REJECT' in r for r in records)
assert any('2001:db8:123::/64' in r for r in records)
for program in ('iptables', 'ip6tables'):
    # Capture replies need a narrow exception for Docker-local client addresses.
    # A blanket service-group bypass would let the MITM dial private targets.
    service = [r for r in records if r[0] == program and '65529' in r]
    assert len(service) == 2
    for r in service:
        assert '--sport' in r and '18080' in r and '--dst-type' in r and 'LOCAL' in r
        assert 'RETURN' in r and '--gid-owner' in r
        if r[1] == 'filter':
            assert '--ctdir' in r and 'REPLY' in r and '--ctstate' in r and 'ESTABLISHED' in r
# Extra early returns must be detected even when all expected rules still exist.
records.insert(0, ('iptables', 'raw', chain, '-j', 'RETURN'))
try:
    check()
    raise AssertionError('unexpected bypass rule was accepted')
except RuntimeError:
    pass
records.clear()
try:
    check()
    raise AssertionError('missing firewall was accepted')
except RuntimeError:
    pass
print('runtime verified')
`;
	const script = join(dir, "test-runtime.py");
	writeFileSync(script, harness);
	const result = spawnSync("python3", [script, dir], { encoding: "utf8", timeout: 10000 });
	expect(result.stderr).toBe("");
	expect(result.status).toBe(0);
	expect(result.stdout).toContain("runtime verified");
	expect(readFileSync(join(dir, "security.json"), "utf8")).toContain('"enabled":true');
});
