import { randomUUID } from "node:crypto";
import { defineTool, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { withGatewayLock } from "./gateway.ts";
import { readNetworkSecurity, validateNetworkSecurity } from "./network-security.ts";
import { readNetworkChanges, writeNetworkChanges } from "./network-security-store.ts";
import type { NetworkSecurityChange, NetworkSecurityRule } from "./network-security-types.ts";
import { listProjects, resolveOwnerTarget, updateProjectNetworkSecurity } from "./projects.ts";

/** Tools that only make sense for a container's egress policy. */
export const NETWORK_SECURITY_TOOL_NAMES: readonly string[] = ["network_allowlist_read", "network_allowlist_add"];

/** Add-only: the agent cannot disable protection, select auto approval or enable the private group. */
export function requestNetworkRule(
	agentDir: string,
	id: string,
	rule: NetworkSecurityRule,
	reason: string,
	sessionId: string,
): Promise<NetworkSecurityChange> {
	const owner = resolveOwnerTarget(agentDir, id);
	if (!owner) throw new Error("项目不存在");
	const ownerId = owner.id;
	return withGatewayLock(`${agentDir}:${ownerId}:requests`, async () => {
		const config = readNetworkSecurity(agentDir, ownerId);
		if (config.mode !== "allowlist") throw new Error("请由用户先在「执行与审计 → 出网管理」选择出网白名单模式");
		const normalized = validateNetworkSecurity({ ...config, allow: [rule] }).allow[0];
		if (!reason.trim() || reason.length > 2000) throw new Error("添加原因必须为 1–2000 个字符");
		const changes = readNetworkChanges(agentDir, ownerId);
		const duplicate = changes.find(
			(item) => item.state === "pending" && JSON.stringify(item.rule) === JSON.stringify(normalized),
		);
		if (duplicate) return duplicate;
		if (changes.filter((item) => item.state === "pending").length >= 100) throw new Error("待审批白名单最多 100 条");
		const change: NetworkSecurityChange = {
			id: randomUUID(),
			projectId: id,
			sessionId,
			rule: normalized,
			reason: reason.trim(),
			at: Date.now(),
			state: "pending",
		};
		if (config.agentAdditions === "auto") {
			const result = await updateProjectNetworkSecurity(agentDir, ownerId, (current) => {
				if (current.mode !== "allowlist" || current.agentAdditions !== "auto")
					throw new Error("白名单审批设置已变更，请重试");
				return {
					...current,
					allow: current.allow.some((item) => JSON.stringify(item) === JSON.stringify(normalized))
						? current.allow
						: [...current.allow, normalized],
				};
			});
			change.state = result.state === "blocked" ? "blocked" : "auto";
			change.detail = result.detail;
		}
		writeNetworkChanges(agentDir, ownerId, [change, ...changes]);
		return change;
	});
}

export function decideNetworkRule(
	agentDir: string,
	id: string,
	requestId: string,
	approve: boolean,
	assertAccess: () => void,
): Promise<void> {
	const ownerId = resolveOwnerTarget(agentDir, id)?.id ?? id;
	return withGatewayLock(`${agentDir}:${ownerId}:requests`, async () => {
		assertAccess();
		const changes = readNetworkChanges(agentDir, ownerId);
		const change = changes.find((item) => item.id === requestId && item.state === "pending");
		if (!change) throw new Error("白名单申请不存在或已处理");
		if (approve) {
			const result = await updateProjectNetworkSecurity(
				agentDir,
				ownerId,
				(current) => {
					if (current.mode !== "allowlist") throw new Error("当前项目未使用出网白名单模式");
					return {
						...current,
						allow: current.allow.some((item) => JSON.stringify(item) === JSON.stringify(change.rule))
							? current.allow
							: [...current.allow, change.rule],
					};
				},
				assertAccess,
			);
			change.state = result.state === "blocked" ? "blocked" : "approved";
			change.detail = result.detail;
		} else change.state = "rejected";
		writeNetworkChanges(agentDir, ownerId, changes);
	});
}

/** Project identity belongs to the calling session, never tool arguments or the active UI project. */
export function createNetworkSecurityTools(agentDir: string, projectId: string | null): ExtensionFactory {
	return (pi) => {
		const project = listProjects(agentDir).projects.find((item) => item.id === projectId);
		if (!project) return;
		pi.registerTool(
			defineTool({
				name: "network_allowlist_read",
				label: "Read network allowlist",
				defaultActive: true,
				description:
					"Read this project's outbound allowlist and pending requests. A pending addition is not allowed yet; ask the user to approve it in Execution & Audit > Egress management (执行与审计 → 出网管理).",
				parameters: Type.Object({
					request_id: Type.Optional(
						Type.String({
							description: "Read one addition request; omit for pending requests and recent changes.",
						}),
					),
				}),
				async execute(_id, input) {
					const ownerId = resolveOwnerTarget(agentDir, project.id)?.id ?? project.id;
					const changes = readNetworkChanges(agentDir, ownerId);
					const data = {
						config: readNetworkSecurity(agentDir, ownerId),
						requests: (input.request_id
							? changes.filter((item) => item.id === input.request_id)
							: [
									...changes.filter((item) => item.state === "pending"),
									...changes.filter((item) => item.state !== "pending"),
								].slice(0, 20)
						).map((item) => ({ ...item, reason: item.reason.slice(0, 240) })),
						pendingCount: changes.filter((item) => item.state === "pending").length,
					};
					return { content: [{ type: "text", text: JSON.stringify(data) }], details: data };
				},
			}),
		);
		pi.registerTool(
			defineTool({
				name: "network_allowlist_add",
				label: "Request outbound access",
				defaultActive: true,
				description:
					"Add one domain, wildcard domain (including apex and all subdomains), IP or CIDR to the project's outbound allowlist. The project's setting determines automatic application or user approval in Execution & Audit > Egress management (执行与审计 → 出网管理). Cannot disable isolation or change approval mode. DNS rules allow resolved IPs, including shared-IP destinations.",
				parameters: Type.Object({
					target: Type.String(),
					protocol: Type.Union([Type.Literal("tcp"), Type.Literal("udp"), Type.Literal("any")]),
					ports: Type.String({
						description: "Empty for all ports; otherwise 443 or 8000-8100. any requires empty ports.",
					}),
					reason: Type.String(),
				}),
				async execute(_id, input, signal, _update, ctx) {
					signal?.throwIfAborted();
					const data = await requestNetworkRule(
						agentDir,
						project.id,
						{ cidr: input.target, protocol: input.protocol, ports: input.ports },
						input.reason,
						ctx.sessionManager.getSessionId(),
					);
					return {
						content: [{ type: "text", text: JSON.stringify(data) }],
						details: data,
						...(data.state === "blocked" ? { isError: true } : {}),
					};
				},
			}),
		);
	};
}
