import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, vi } from "vitest";
import { createContainer, runDocker } from "../src/docker.ts";
import { ensureGateway } from "../src/gateway.ts";
import { writeNetworkSecurity } from "../src/network-security.ts";
import { changeProjectProxy, saveProjectNetworkSecurity, startProject, stopProject } from "../src/projects.ts";
import { checkSidecar, proxyNetworkName, singboxContainerNameFor } from "../src/singbox.ts";
import { trafficContainer, trafficControl, validateTrafficConfig, writeTrafficConfig } from "../src/traffic-runtime.ts";

// Explicit opt-in: uses only disposable fixtures and never contacts external targets.
test.skipIf(process.env.SENTINEL_EGRESS_DOCKER_TEST !== "1")(
	"real gateway enforces IP, DNS, raw packet, IPv6, capture and lifecycle policies",
	async () => {
		const id = `egress-${randomUUID().slice(0, 8)}`;
		const subnetId = randomUUID().replaceAll("-", "");
		const ipv6Subnet = `fd${subnetId.slice(0, 2)}:${subnetId.slice(2, 6)}:${subnetId.slice(6, 10)}::/64`;
		vi.stubEnv("SENTINEL_CONTAINER_PREFIX", `${id}-`);
		const dir = mkdtempSync(join(tmpdir(), "sentinel-egress-smoke-"));
		const workDir = join(dir, "work");
		mkdirSync(workDir);
		const worker = `${id}-worker`;
		const allowed = `${id}-allowed`;
		const blocked = `${id}-blocked`;
		const proxy = `${id}-proxy`;
		const gateway = singboxContainerNameFor(id);
		const project = { id, name: id, container: worker, workDir, gateway: true, proxyId: null, createdAt: "" };
		writeFileSync(join(dir, "projects.json"), JSON.stringify({ projects: [project] }));
		const base = {
			enabled: true,
			mode: "allowlist" as const,
			allowPrivate: false,
			agentAdditions: "approval" as const,
			allow: [],
		};
		writeFileSync(
			join(dir, "udp-server.py"),
			"import socketserver\nclass Handler(socketserver.BaseRequestHandler):\n def handle(self): self.request[1].sendto(self.request[0],self.client_address)\nsocketserver.ThreadingUDPServer(('0.0.0.0',9999),Handler).serve_forever()\n",
		);
		writeFileSync(
			join(workDir, "udp-client.py"),
			"import socket,sys\ns=socket.socket(socket.AF_INET,socket.SOCK_DGRAM)\ns.settimeout(1)\ns.sendto(b'egress-test',(sys.argv[1],9999))\nassert s.recv(100)==b'egress-test'\n",
		);
		writeFileSync(
			join(dir, "dns-server.py"),
			`import dns.message, dns.rrset, socketserver, struct, sys, threading
def reply(data):
 q=dns.message.from_wire(data)
 r=dns.message.make_response(q)
 kind=q.question[0].rdtype
 name=q.question[0].name
 if kind in (1,28):
  type_name='A' if kind==1 else 'AAAA'
  good=sys.argv[1] if kind==1 else sys.argv[3]
  bad=sys.argv[2] if kind==1 else sys.argv[4]
  r.answer.extend([dns.rrset.from_text(name,2,'IN','CNAME','canonical.other.test.'),dns.rrset.from_text('canonical.other.test.',2,'IN',type_name,good),dns.rrset.from_text('unrelated.test.',2,'IN',type_name,bad)])
 elif kind==16:
  r.answer.append(dns.rrset.from_text(name,2,'IN','TXT','"controlled"'))
 return r.to_wire()
class UDP(socketserver.BaseRequestHandler):
 def handle(self): self.request[1].sendto(reply(self.request[0]),self.client_address)
class TCP(socketserver.BaseRequestHandler):
 def handle(self):
  self.request.settimeout(5)
  size=struct.unpack('!H',self.request.recv(2))[0]
  data=b''
  while len(data)<size: data+=self.request.recv(size-len(data))
  data=reply(data)
  self.request.sendall(struct.pack('!H',len(data))+data)
threading.Thread(target=socketserver.ThreadingUDPServer(('0.0.0.0',53),UDP).serve_forever,daemon=True).start()
socketserver.ThreadingTCPServer(('0.0.0.0',53),TCP).serve_forever()
`,
		);
		const log = (text: unknown) => process.stdout.write(`${JSON.stringify(text)}\n`);
		async function checked(args: string[]) {
			const result = await runDocker(args, { timeoutMs: 30000 });
			assert.equal(result.code, 0, result.stderr);
			return result.stdout.trim();
		}
		try {
			await checked(["network", "create", "--ipv6", "--subnet", ipv6Subnet, proxyNetworkName()]);
			for (const [name, aliases] of [
				[allowed, ["allowed.test", "a.b.allowed.test"]],
				[blocked, ["blocked.test"]],
			] as const) {
				await checked([
					"run",
					"-d",
					"--name",
					name,
					"--network",
					proxyNetworkName(),
					"--cap-add",
					"NET_ADMIN",
					"-v",
					`${dir}:/fixtures:ro`,
					...aliases.flatMap((alias) => ["--network-alias", alias]),
					"--entrypoint",
					"python3",
					"sentinel:latest",
					"-m",
					"http.server",
					"8080",
					"--bind",
					"::",
				]);
				await checked(["exec", "-d", name, "python3", "/fixtures/udp-server.py"]);
			}
			const allowedIp = await checked([
				"inspect",
				"-f",
				"{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
				allowed,
			]);
			const blockedIp = await checked([
				"inspect",
				"-f",
				"{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
				blocked,
			]);
			const allowedV6 = await checked([
				"inspect",
				"-f",
				"{{range .NetworkSettings.Networks}}{{.GlobalIPv6Address}}{{end}}",
				allowed,
			]);
			const blockedV6 = await checked([
				"inspect",
				"-f",
				"{{range .NetworkSettings.Networks}}{{.GlobalIPv6Address}}{{end}}",
				blocked,
			]);
			writeNetworkSecurity(dir, id, base);
			const ready = await ensureGateway(dir, project, null);
			log({ ready, dir, gateway });
			assert.equal(ready.ok, true, ready.error);
			const created = await createContainer(worker, workDir, "bridge", gateway, ready.resolvConfPath, "allowlist");
			log({ created });
			assert.equal(created.ok, true, created.error);
			async function exec(args: string[]) {
				return runDocker(["exec", worker, ...args], { timeoutMs: 15000 });
			}
			assert.notEqual(
				(await exec(["curl", "--noproxy", "*", "-sS", "--max-time", "2", `http://${allowedIp}:8080`])).code,
				0,
			);
			assert.notEqual((await exec(["ping", "-c", "1", "-W", "1", blockedIp])).code, 0);
			assert.notEqual((await exec(["ping", "-6", "-c", "1", "-W", "1", blockedV6])).code, 0);
			log("empty policy denied HTTP and raw ICMP");
			let status = await saveProjectNetworkSecurity(dir, id, {
				...base,
				allow: [allowedIp, allowedV6].map((cidr) => ({ cidr, protocol: "any", ports: "" })),
			});
			log(status);
			assert.equal(status.state, "protected");
			assert.equal(
				(await exec(["curl", "--noproxy", "*", "-sS", "--max-time", "3", `http://${allowedIp}:8080`])).code,
				0,
			);
			assert.equal((await exec(["ping", "-c", "1", "-W", "2", allowedIp])).code, 0);
			assert.equal((await exec(["python3", "/work/udp-client.py", allowedIp])).code, 0);
			assert.notEqual((await exec(["python3", "/work/udp-client.py", blockedIp])).code, 0);
			assert.equal((await exec(["ping", "-6", "-c", "1", "-W", "2", allowedV6])).code, 0);
			assert.equal(
				(await exec(["curl", "--noproxy", "*", "-g", "-sS", "--max-time", "3", `http://[${allowedV6}]:8080`])).code,
				0,
			);
			const scan = await exec([
				"nmap",
				"-sS",
				"-Pn",
				"-n",
				"-p",
				"8080",
				"--max-retries",
				"0",
				"--host-timeout",
				"5s",
				allowedIp,
			]);
			log(scan);
			assert.match(scan.stdout, /8080\/tcp\s+open/);
			assert.notEqual(
				(await exec(["curl", "--noproxy", "*", "-sS", "--max-time", "2", `http://${blockedIp}:8080`])).code,
				0,
			);
			log("IP allowed HTTP, raw ICMP and SYN; other IP denied");
			status = await saveProjectNetworkSecurity(dir, id, {
				...base,
				allow: [{ cidr: "*.allowed.test", protocol: "tcp", ports: "8080" }],
			});
			log(status);
			assert.equal(status.state, "protected");
			const dns = await exec(["getent", "ahostsv4", "a.b.allowed.test"]);
			log(dns);
			assert.equal(dns.code, 0);
			const curl = await exec(["curl", "--noproxy", "*", "-sS", "--max-time", "8", "http://allowed.test:8080"]);
			log({ curl: curl.code, stderr: curl.stderr });
			assert.equal(curl.code, 0);
			assert.notEqual((await exec(["getent", "ahostsv4", "blocked.test"])).code, 0);
			assert.notEqual((await exec(["ping", "-c", "1", "-W", "1", allowedIp])).code, 0);
			assert.notEqual((await exec(["python3", "/work/udp-client.py", allowedIp])).code, 0);
			log("wildcard root/subdomains allowed only selected port/protocol; other DNS denied");
			// DNS over TCP cannot bypass the resolver policy.
			assert.equal(
				(
					await exec([
						"python3",
						"-c",
						"import dns.message,dns.query; r=dns.query.tcp(dns.message.make_query('allowed.test','AAAA'),'fdfe:5e17::1',timeout=5); assert r.rcode()==0 and r.answer",
					])
				).code,
				0,
			);
			assert.equal(
				(
					await exec([
						"python3",
						"-c",
						"import dns.message,dns.query,dns.rcode; r=dns.query.tcp(dns.message.make_query('allowed.test','A'),'10.254.254.1',timeout=5); assert r.rcode()==0 and r.answer",
					])
				).code,
				0,
			);
			assert.equal((await checkSidecar(worker, gateway, "")).joined, true);
			// A real DNS response follows CNAMEs but cannot grant unrelated answer addresses.
			await checked([
				"exec",
				"-d",
				blocked,
				"python3",
				"/fixtures/dns-server.py",
				allowedIp,
				blockedIp,
				allowedV6,
				blockedV6,
			]);
			await checked([
				"exec",
				gateway,
				"sh",
				"-c",
				'printf "nameserver %s\\n" "$1" > /etc/resolv.conf',
				"egress-test",
				blockedIp,
			]);
			assert.equal((await exec(["getent", "ahostsv4", "cname.allowed.test"])).code, 0);
			const grants = await checked(["exec", gateway, "cat", "/run/sentinel-egress/dns.json"]);
			assert.ok(!grants.includes(blockedIp), grants);
			assert.equal(
				(await exec(["curl", "--noproxy", "*", "-sS", "--max-time", "3", `http://${allowedIp}:8080`])).code,
				0,
			);
			await new Promise((resolve) => setTimeout(resolve, 3000));
			assert.notEqual(
				(await exec(["curl", "--noproxy", "*", "-sS", "--max-time", "2", `http://${allowedIp}:8080`])).code,
				0,
			);
			assert.equal(
				(
					await exec([
						"python3",
						"-c",
						"import dns.message,dns.query; r=dns.query.tcp(dns.message.make_query('allowed.test','TXT'),'10.254.254.1',timeout=5); assert r.rcode()==0 and r.answer[0].rdtype==16",
					])
				).code,
				0,
			);
			await checked(["exec", gateway, "sh", "-c", 'printf "nameserver 127.0.0.11\\n" > /etc/resolv.conf']);
			// Renew the DNS grant, then keep capture enabled while proving the exit filter holds.
			assert.equal((await exec(["getent", "ahostsv4", "allowed.test"])).code, 0);
			writeTrafficConfig(dir, id, validateTrafficConfig({ enabled: true, recordOtherProtocols: true }));
			status = await saveProjectNetworkSecurity(dir, id, {
				...base,
				allow: [{ cidr: "*.allowed.test", protocol: "tcp", ports: "8080" }],
			});
			assert.equal(status.state, "protected");
			log(await trafficControl(id, "GET", "/status"));
			assert.equal(
				(await exec(["curl", "--noproxy", "*", "-sS", "--max-time", "8", "http://allowed.test:8080"])).code,
				0,
			);
			assert.notEqual(
				(await exec(["curl", "--noproxy", "*", "-sS", "--max-time", "2", `http://${blockedIp}:8080`])).code,
				0,
			);
			assert.equal((await stopProject(dir, id)).error, undefined);
			assert.equal((await startProject(dir, id)).error, undefined);
			assert.equal(
				(await exec(["curl", "--noproxy", "*", "-sS", "--max-time", "8", "http://allowed.test:8080"])).code,
				0,
			);
			log("DNS TCP, expiry, capture and stop/start verified");
			// The private group includes peers but must not implicitly grant metadata.
			await checked(["exec", allowed, "ip", "addr", "add", "169.254.169.254/32", "dev", "eth0"]);
			await checked(["exec", gateway, "ip", "route", "replace", "169.254.169.254/32", "dev", "eth0"]);
			assert.equal((await saveProjectNetworkSecurity(dir, id, { ...base, allowPrivate: true })).state, "protected");
			assert.equal(
				(await exec(["curl", "--noproxy", "*", "-sS", "--max-time", "5", `http://${blockedIp}:8080`])).code,
				0,
			);
			assert.notEqual(
				(await exec(["curl", "--noproxy", "*", "-sS", "--max-time", "2", "http://169.254.169.254:8080"])).code,
				0,
			);
			assert.equal(
				(
					await saveProjectNetworkSecurity(dir, id, {
						...base,
						allowPrivate: true,
						allow: [{ cidr: "169.254.169.254/32", protocol: "tcp", ports: "8080" }],
					})
				).state,
				"protected",
			);
			assert.equal(
				(await exec(["curl", "--noproxy", "*", "-sS", "--max-time", "5", "http://169.254.169.254:8080"])).code,
				0,
			);
			log("UDP, private group and explicit metadata exception verified");
			// A local SOCKS server verifies transport exemptions without contacting the Internet.
			const proxyImage = process.env.SENTINEL_EGRESS_SINGBOX_IMAGE ?? "ghcr.io/sagernet/sing-box:v1.13.15";
			writeFileSync(
				join(dir, "socks.json"),
				JSON.stringify({
					inbounds: [{ type: "socks", listen: "::", listen_port: 1080 }],
					outbounds: [{ type: "direct", tag: "direct" }],
				}),
			);
			await checked([
				"run",
				"-d",
				"--name",
				proxy,
				"--network",
				proxyNetworkName(),
				"-v",
				`${join(dir, "socks.json")}:/config.json:ro`,
				"--entrypoint",
				"sing-box",
				proxyImage,
				"run",
				"-c",
				"/config.json",
			]);
			const proxyIp = await checked([
				"inspect",
				"-f",
				"{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
				proxy,
			]);
			writeFileSync(
				join(dir, "proxies.json"),
				JSON.stringify({
					image: proxyImage,
					proxies: [
						{
							id: "local-socks",
							name: "local-socks",
							mode: "simple",
							simple: { type: "socks5", server: proxyIp, port: 1080 },
							routePrivateDirect: false,
						},
					],
				}),
			);
			assert.equal(
				(
					await saveProjectNetworkSecurity(dir, id, {
						...base,
						allow: [{ cidr: allowedIp, protocol: "tcp", ports: "8080" }],
					})
				).state,
				"protected",
			);
			const switched = await changeProjectProxy(dir, id, "local-socks");
			log(switched);
			assert.equal(switched.error, undefined);
			const proxied = await exec(["curl", "--noproxy", "*", "-sS", "--max-time", "8", `http://${allowedIp}:8080`]);
			log(proxied);
			assert.equal(proxied.code, 0);
			assert.notEqual(
				(await exec(["curl", "--noproxy", "*", "-sS", "--max-time", "2", `http://${blockedIp}:8080`])).code,
				0,
			);
			assert.equal((await changeProjectProxy(dir, id, null)).error, undefined);
			assert.equal(
				(await exec(["curl", "--noproxy", "*", "-sS", "--max-time", "5", `http://${allowedIp}:8080`])).code,
				0,
			);
			log("SOCKS switch and return to direct verified");
			await checked(["exec", gateway, "iptables", "-t", "raw", "-F", "SE_ORIGIN"]);
			await new Promise((resolve) => setTimeout(resolve, 3000));
			assert.notEqual(
				(await exec(["curl", "--noproxy", "*", "-sS", "--max-time", "2", `http://${allowedIp}:8080`])).code,
				0,
			);
			log("tampered firewall failed closed");
		} catch (error) {
			log({ error: String(error) });
			log(await runDocker(["logs", gateway], { timeoutMs: 5000 }));
			log(
				await runDocker(
					["exec", gateway, "sh", "-c", "cat /run/sentinel-egress/* 2>/dev/null; iptables-save; ip -6 route"],
					{ timeoutMs: 5000 },
				),
			);
			throw error;
		} finally {
			for (const name of [trafficContainer(id), worker, gateway, allowed, blocked, proxy])
				await runDocker(["rm", "-f", name], { timeoutMs: 15000 });
			await runDocker(["network", "rm", proxyNetworkName()], { timeoutMs: 15000 });
			vi.unstubAllEnvs();
			rmSync(dir, { recursive: true, force: true });
		}
	},
	240000,
);
