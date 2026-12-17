# 执行器

执行器分两种。容器执行器是一套 Docker 环境：一个长期运行的工作容器和一个网关/代理 sidecar；项目通过 `executorId` 关联执行器，多个项目可以共享同一个执行器，各自的工作目录挂载在执行器容器内的 `/work/<hash>` 下。每个容器执行器只挂载当前关联到它的项目目录，未关联项目的目录不出现在其 `/work` 或其他容器路径中；共享同一执行器的项目可以互相读取工作目录。关联项目增删或切换执行器会刷新相关容器挂载：运行中的容器被重建，手动停止的执行器只移除旧容器并在下次启动时按新关联创建。代理由容器执行器所有，禁止内网连接、流量审计、MITM 和容器安全监控同样归容器执行器；出口 IP 检测两种执行器都有，容器内由 curl 请求，本机由控制台直接发起 HTTPS 请求。

`local`（名称「本机」）是内置本机执行器，不需要 Docker 镜像，不写入执行器配置文件。所有本地项目共用它；命令以运行 pi 服务的系统用户身份、在宿主 Shell 与项目工作目录中执行，没有沙箱或回滚，文件和命令不受项目目录限制（宿主文件系统上的其它项目目录也可直接访问）。它没有容器启停、重建、代理、镜像、网络策略、流量审计、MITM、容器安全监控、漏洞 PoC、代码监控或 Android/iOS 桥接。针对本机执行器的这些操作返回 `本机执行器不支持此操作`；把容器项目切换到本机执行器是允许的。内置项不能删除、改名或重建，`add_executor` 也不能使用本机 id 或名称。本机出口 IP 由控制台直接请求探测，最近一次成功结果只保存在内存中，所有本地项目共享，重启后清空。

执行器的增删改查和生命周期操作都会通过 `broadcastExecutors` 广播新的 `executors` 列表。

| 项目 | 说明 |
| --- | --- |
| 上行消息 | 10 种 |
| 下行消息 | 2 种 |
| 处理代码 | `packages/web/src/server.ts` 第 3550–3553、3554–3571、3572–3585、3586–3608、3609–3650、3651–3669、3670–3686、3687–3710、3711–3743、3744–3790行 |

字段形状以 `packages/web/src/protocol.ts` 为准（浏览器视角在 `packages/web/webui/src/types.ts`）。通用约定见 [README](README.md)。「字段」一行给出字段名、类型和类型定义里的注释。

## 上行消息（浏览器 → 服务端）

### `list_executors`

取执行器列表，每个执行器带容器状态、关联项目和代理信息。

| 项目 | 内容 |
| --- | --- |
| 字段 | 无 |
| 回复请求方 | `executors` |
| 广播 | 无 |
| 失败文案 | 无 |

处理的结果通过 `executors` 只回给发出消息的连接。

```json
{
	"type": "list_executors"
}
```

### `add_executor`

新建一个容器执行器：按当前网络模式和代理设置创建容器与网关，不关联任何项目。

| 项目 | 内容 |
| --- | --- |
| 字段 | `name`：string；`proxyId`（可选）：string | null；`proxyNode`（可选）：string |
| 回复请求方 | `error` |
| 广播 | `executors`、`projects` |
| 失败文案 | `内部错误：agentDir 未初始化` |

这条消息没有成功时的直接回复。同时向所有控制台广播 `executors`、`projects`。失败的原因写在结果消息的 `error` 字段里：`执行器名称不能为空`、`本机执行器是内置执行器，不能创建同名或同 id 的执行器`、`已存在同名执行器`、`工具镜像尚未构建，请先构建镜像后再创建执行器`、`代理镜像 {image} 尚未拉取，请先到「代理」页拉取镜像`、`容器创建失败：{error}`、`代理配置无法生成：{error}`、`隧道 DNS 无法写入：{error}`、`代理容器启动失败：{error}`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "add_executor",
	"name": "示例文本",
	"proxyNode": "text"
}
```

### `rename_executor`

修改执行器名称，容器和运行时数据保持原标识。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string；`name`：string |
| 回复请求方 | `error` |
| 广播 | `executors`、`projects` |
| 失败文案 | `内部错误：agentDir 未初始化` |

这条消息没有成功时的直接回复。同时向所有控制台广播 `executors`、`projects`。失败的原因写在结果消息的 `error` 字段里：`执行器不存在`、`本机执行器不支持此操作`、`执行器名称不能为空`、`已存在同名执行器`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "rename_executor",
	"id": "id-1",
	"name": "示例文本"
}
```

### `remove_executor`

删除一个执行器：删除容器、网关/代理侧车和该执行器拥有的运行时数据。需要输入完整的执行器名确认，仍有项目关联时拒绝删除。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string；`confirmName`：string |
| 回复请求方 | `error` |
| 广播 | `executors`、`projects` |
| 失败文案 | `内部错误：agentDir 未初始化`、`执行器不存在`、`确认失败：请输入完整执行器名「{name}」` |

这条消息没有成功时的直接回复。同时向所有控制台广播 `executors`、`projects`。失败的原因写在结果消息的 `error` 字段里：`执行器不存在`、`本机执行器不支持此操作`、`执行器仍关联 {count} 个项目，请先解绑或切换这些项目`、`容器删除失败：{error}`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "remove_executor",
	"id": "id-1",
	"confirmName": "示例文本"
}
```

### `stop_executor`

停止执行器的容器，并记录为手动停止。关联项目仍有运行中的工程或会话时拒绝停止。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string |
| 回复请求方 | `error` |
| 广播 | `executors`、`projects`、`snapshot` |
| 失败文案 | `内部错误：agentDir 未初始化`、`执行器不存在`、`该执行器还有正在运行的内容（{engines} 个工程、{sessions} 个会话）：请先暂停工程或等它结束，再停止容器` |

这条消息没有成功时的直接回复。同时向所有控制台广播 `executors`、`projects`；停止的是当前项目正在使用的执行器时，还会先退出当前项目并广播 `snapshot`。失败的原因写在结果消息的 `error` 字段里：`执行器不存在`、`本机执行器不支持此操作`、`容器停止失败：{error}`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "stop_executor",
	"id": "id-1"
}
```

### `start_executor`

启动执行器的容器；容器不存在时按当前设置重新创建。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string |
| 回复请求方 | `error` |
| 广播 | `environment`、`executors`、`projects` |
| 失败文案 | `内部错误：agentDir 未初始化` |

这条消息没有成功时的直接回复。同时向所有控制台广播 `executors`、`projects`；重新创建了容器时还会重新检查环境并广播 `environment`。失败的原因写在结果消息的 `error` 字段里：`执行器不存在`、`本机执行器不支持此操作`、`容器启动失败：{error}`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "start_executor",
	"id": "id-1"
}
```

### `recreate_executor`

重建执行器的容器：换掉工作容器与网关，保留执行器 ID、关联项目和工作目录。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string |
| 回复请求方 | `error` |
| 广播 | `environment`、`executors`、`projects` |
| 失败文案 | `内部错误：agentDir 未初始化` |

这条消息没有成功时的直接回复。同时向所有控制台广播 `executors`、`projects`、`environment`。失败的原因写在结果消息的 `error` 字段里：`执行器不存在`、`本机执行器不支持此操作`、`工具镜像尚未构建，请先构建镜像后再重建容器`、`容器删除失败：{error}`、`代理容器删除失败：{error}`、`容器重建失败：{error}`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "recreate_executor",
	"id": "id-1"
}
```

### `set_executor_proxy`

设置一个执行器的代理来源或节点。先应用到运行中的网关，再保存选择；失败的更改不会覆盖原设置。

| 项目 | 内容 |
| --- | --- |
| 字段 | `executorId`：string；`proxyId`（可选）：string | null；`proxyNode`（可选）：string |
| 回复请求方 | `error`、`executor_proxy_saved` |
| 广播 | `executors`、`projects` |
| 失败文案 | `内部错误：agentDir 未初始化` |

处理的结果通过 `executor_proxy_saved` 回给发出消息的连接。同时向所有控制台广播 `executors`、`projects`。失败的原因写在结果消息的 `error` 字段里：`执行器不存在`、`本机执行器不支持此操作`、`代理不存在`、`节点不存在`、`网关初始化失败：{error}`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "set_executor_proxy",
	"executorId": "id-1",
	"proxyNode": "text"
}
```

### `switch_executor_node`

立即切换执行器网关正在使用的出口节点，并记录为后续使用的节点。只改变节点，不重建工作容器。

| 项目 | 内容 |
| --- | --- |
| 字段 | `executorId`：string；`nodeTag`：string |
| 回复请求方 | `error`、`executor_proxy_saved` |
| 广播 | `executors`、`projects` |
| 失败文案 | `内部错误：agentDir 未初始化`、`执行器不存在` |

处理的结果通过 `executor_proxy_saved` 回给发出消息的连接。同时向所有控制台广播 `executors`、`projects`。失败的原因写在结果消息的 `error` 字段里：`执行器不存在`、`本机执行器不支持此操作`、`节点不存在`、`网关初始化失败：{error}`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "switch_executor_node",
	"executorId": "id-1",
	"nodeTag": "text"
}
```

### `set_project_executor`

把一个项目切换到另一个执行器，可以是容器执行器或内置本机执行器。不移动项目工作目录和会话；切换后当前项目会退出，需要重新进入。项目已经绑定到目标执行器时不做改动，也不会让当前项目退出。项目还有运行中的工程或会话时拒绝切换。切换会刷新目标执行器和原容器执行器的项目挂载：目标执行器加入该项目目录，原执行器移除它，运行中的容器被重建；刷新失败时回滚项目绑定。浏览器在创建本机项目和跨执行器类型切换前先弹出风险确认：本机环境没有沙箱、回滚或目录限制。

| 项目 | 内容 |
| --- | --- |
| 字段 | `projectId`：string；`executorId`：string |
| 回复请求方 | `error` |
| 广播 | `executors`、`projects`、`snapshot` |
| 失败文案 | `内部错误：agentDir 未初始化`、`项目不存在`、`执行器不存在`、`该项目还有正在运行的内容（{engines} 个工程、{sessions} 个会话）：请先暂停工程或等它结束，再切换执行器`、`容器删除失败：{error}`、`代理容器删除失败：{error}`、`工具镜像尚未构建，请先构建镜像后再重建容器`、`容器重建失败：{error}` |

这条消息没有成功时的直接回复。同时向所有控制台广播 `executors`、`projects`；切换的是当前项目时还会退出它并广播 `snapshot`。项目原本就在目标执行器上时只广播 `executors`、`projects`，不退出项目。失败的原因写在结果消息的 `error` 字段里：`项目不存在`、`执行器不存在`、`该项目还有正在运行的内容（{engines} 个工程、{sessions} 个会话）：请先暂停工程或等它结束，再切换执行器`、`容器删除失败：{error}`、`代理容器删除失败：{error}`、`工具镜像尚未构建，请先构建镜像后再重建容器`、`容器重建失败：{error}`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "set_project_executor",
	"projectId": "id-1",
	"executorId": "executor-1"
}
```

## 下行消息（服务端 → 浏览器）

### `executors`

执行器列表，每个执行器带类型（`kind` 为 `container` 或 `local`）、容器状态、关联项目、代理与出口 IP，以及 `auto`、`manualStop`、`gateway` 等标记。内置本机执行器的 `id` 为 `local`、`name` 为「本机」、`kind` 为 `local`、`container` 为空字符串、`state` 为 `running`；它的 `projectCount` 统计所有本地项目，没有代理或容器操作。本机出口 IP 可记录控制台直接探测的成功结果，只在内存中按执行器共享。

| 项目 | 内容 |
| --- | --- |
| 字段 | `executors`：SentinelExecutorInfo[]；`error`（可选）：string |
| 发送时机 | 连接建立时发给新连接；由 `broadcastExecutors` 在 `list_executors`（只回请求方）、`add_executor`、`rename_executor`、`remove_executor`、`stop_executor`、`start_executor`、`recreate_executor`、`set_executor_proxy`、`switch_executor_node`、`set_project_executor`、`add_project`、`remove_project`、`stop_project`、`start_project`、`recreate_project` 及代理变更后发送 |

```json
{
	"type": "executors",
	"executors": [
		{
			"id": "id-1",
			"name": "示例文本",
			"kind": "container",
			"container": "sentinel-project-1",
			"state": "running",
			"manualStop": false,
			"projectCount": 2,
			"projectNames": [
				"示例文本",
				"示例文本二"
			],
			"gateway": true,
			"proxyId": "proxy-1",
			"proxyName": "示例文本",
			"proxyNode": "text",
			"proxyNodeName": "示例文本",
			"egressIp": {
				"ip": "203.0.113.10",
				"location": "示例位置",
				"testedAt": 1763973000000
			}
		}
	]
}
```

### `executor_proxy_saved`

执行器的代理设置保存后的结果。

| 项目 | 内容 |
| --- | --- |
| 字段 | `executorId`：string；`error`（可选）：string；`applied`（可选）：boolean |
| 发送时机 | 回复 `set_executor_proxy`、`switch_executor_node` 时，只发给发出消息的连接 |

```json
{
	"type": "executor_proxy_saved",
	"executorId": "id-1",
	"applied": true
}
```
