/** A worker has only a veth into its gateway, never a Docker bridge or host NIC. */
import { runDocker, SENTINEL_IMAGE } from "./docker.ts";

export const EGRESS_LINK_SCRIPT = `set -eu
test "$(cat /proc/sys/net/ipv4/ip_forward)" = 1
if ip link show s-worker >/dev/null 2>&1 && ! nsenter -t 1 -n ip link show s-egress >/dev/null 2>&1; then
  ip link del s-worker
fi
if ! ip link show s-worker >/dev/null 2>&1; then
  ip link add s-worker type veth peer name s-egress
  ip link set s-egress netns 1
fi
ip addr replace 10.254.254.1/30 dev s-worker
ip -6 addr replace fdfe:5e17::1/126 dev s-worker nodad
ip link set s-worker up
ip route replace 10.254.254.0/30 dev s-worker
ip -6 route replace fdfe:5e17::/126 dev s-worker
nsenter -t 1 -n ip link set lo up
nsenter -t 1 -n ip addr replace 10.254.254.2/30 dev s-egress
nsenter -t 1 -n ip -6 addr replace fdfe:5e17::2/126 dev s-egress nodad
nsenter -t 1 -n ip link set s-egress up
nsenter -t 1 -n ip route replace default via 10.254.254.1 dev s-egress
nsenter -t 1 -n ip -6 route replace default via fdfe:5e17::1 dev s-egress
gateway_mac=$(cat /sys/class/net/s-worker/address)
worker_mac=$(nsenter -t 1 -n ip -o link show s-egress | awk '{for(i=1;i<=NF;i++) if($i=="link/ether") print $(i+1)}')
ip -6 neigh replace fdfe:5e17::2 lladdr "$worker_mac" nud permanent dev s-worker
nsenter -t 1 -n ip -6 neigh replace fdfe:5e17::1 lladdr "$gateway_mac" nud permanent dev s-egress
`;

/** The privileged helper is short lived and never runs agent-supplied code. */
export async function connectEgressWorker(container: string, gateway: string, docker = runDocker): Promise<void> {
	const result = await docker(
		[
			"run",
			"--rm",
			"--pull=never",
			"--network",
			`container:${gateway}`,
			"--pid",
			`container:${container}`,
			"--cap-add",
			"SYS_ADMIN",
			"--cap-add",
			"NET_ADMIN",
			"--entrypoint",
			"sh",
			SENTINEL_IMAGE,
			"-c",
			EGRESS_LINK_SCRIPT,
		],
		{ timeoutMs: 30000 },
	);
	if (result.code !== 0) {
		const paused = await docker(["pause", container], { timeoutMs: 15000 });
		if (paused.code !== 0 && !paused.stderr.includes("already paused"))
			await docker(["stop", "--time", "1", container], { timeoutMs: 15000 });
		throw new Error("白名单隔离链路未就绪，容器保持隔离；请重建项目容器和网关");
	}
}
