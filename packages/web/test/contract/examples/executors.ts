import type { SentinelClientMessage, SentinelServerMessage } from "../../../src/protocol.ts";
import type { ClientExample, ServerExample } from "./types.ts";

/** One valid example of each browser-to-server message described in executors.md. */
export const client = {
	list_executors: {
		type: "list_executors",
	},
	add_executor: {
		type: "add_executor",
		name: "示例文本",
		proxyNode: "text",
	},
	rename_executor: {
		type: "rename_executor",
		id: "id-1",
		name: "示例文本",
	},
	remove_executor: {
		type: "remove_executor",
		id: "id-1",
		confirmName: "示例文本",
	},
	stop_executor: {
		type: "stop_executor",
		id: "id-1",
	},
	start_executor: {
		type: "start_executor",
		id: "id-1",
	},
	recreate_executor: {
		type: "recreate_executor",
		id: "id-1",
	},
	set_executor_proxy: {
		type: "set_executor_proxy",
		executorId: "id-1",
		proxyNode: "text",
	},
	switch_executor_node: {
		type: "switch_executor_node",
		executorId: "id-1",
		nodeTag: "text",
	},
	set_project_executor: {
		type: "set_project_executor",
		projectId: "id-1",
		executorId: "executor-1",
	},
} satisfies Partial<{ [K in SentinelClientMessage["type"]]: ClientExample<K> }>;

/** One valid example of each server-to-browser message described in executors.md. */
export const server = {
	executors: {
		type: "executors",
		executors: [
			{
				id: "id-1",
				name: "示例文本",
				kind: "container",
				container: "sentinel-project-1",
				state: "running",
				manualStop: false,
				projectCount: 2,
				projectNames: ["示例文本", "示例文本二"],
				gateway: true,
				proxyId: "proxy-1",
				proxyName: "示例文本",
				proxyNode: "text",
				proxyNodeName: "示例文本",
				egressIp: {
					ip: "203.0.113.10",
					location: "示例位置",
					testedAt: 1763973000000,
				},
			},
		],
	},
	executor_proxy_saved: {
		type: "executor_proxy_saved",
		executorId: "id-1",
		applied: true,
	},
} satisfies Partial<{ [K in SentinelServerMessage["type"]]: ServerExample<K> }>;
