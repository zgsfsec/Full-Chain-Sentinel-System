import type { NetworkSecurityConfig, NetworkSecurityStatus } from "../../../src/network-security-types.ts";

export const configuration = {
	enabled: true,
	allow: [{ cidr: "192.168.1.10/32", protocol: "tcp", ports: "443" }],
} satisfies NetworkSecurityConfig;

export const protectedStatus = {
	projectId: "id-1",
	config: configuration,
	state: "protected",
	detail: "网关拦截和容器权限收紧均已生效",
} satisfies NetworkSecurityStatus;
