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

export const allowlist = {
	enabled: true,
	mode: "allowlist",
	allowPrivate: true,
	agentAdditions: "approval",
	allow: [
		{ cidr: "*.baidu.com", protocol: "any", ports: "" },
		{ cidr: "123.123.123.0/24", protocol: "tcp", ports: "443" },
	],
} satisfies NetworkSecurityConfig;

export const pendingStatus = {
	projectId: "id-1",
	config: allowlist,
	state: "protected",
	detail: "网关拦截和容器权限收紧均已生效",
	requests: [
		{
			id: "request-1",
			projectId: "id-1",
			sessionId: "session-1",
			rule: { cidr: "example.com", protocol: "tcp", ports: "443" },
			reason: "访问当前测试目标",
			at: 1796198400000,
			state: "pending",
		},
	],
} satisfies NetworkSecurityStatus;
