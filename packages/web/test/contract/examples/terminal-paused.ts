import type { SentinelServerMessage } from "../../../src/protocol.ts";

export const pausedTerminal = {
	type: "terminal_state",
	projectId: "id-1",
	outcome: "failed",
	error: "项目工作容器已暂停：sentinel-id-1。请到「执行与审计 → 出网管理」查看原因，再到「项目」页启动或重建工作容器；构建镜像不会替换已有容器。",
} satisfies SentinelServerMessage;
