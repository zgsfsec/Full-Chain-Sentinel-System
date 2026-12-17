# 项目

项目隔离工作目录、会话和漏洞记录。项目可以使用容器执行器（一个 Kali 工作容器，由关联的执行器管理）或内置本机执行器。本机项目直接使用宿主工作目录，不需要容器或代理；所有本地项目共用本机执行器。项目的增删启停都会广播新的 `projects` 列表；当前项目变化时还会广播 `snapshot` 和 `sessions`。

| 项目 | 说明 |
| --- | --- |
| 上行消息 | 7 种 |
| 下行消息 | 1 种 |
| 处理代码 | `packages/web/src/server.ts` 第 3546–3549、3791–3809、3810–3884、3885–3925、3926–3946、3947–3967、3968–4003行 |

字段形状以 `packages/web/src/protocol.ts` 为准（浏览器视角在 `packages/web/webui/src/types.ts`）。通用约定见 [README](README.md)。「字段」一行给出字段名、类型和类型定义里的注释。

## 上行消息（浏览器 → 服务端）

### `list_projects`

取项目列表，每个项目带容器状态和统计。

| 项目 | 内容 |
| --- | --- |
| 字段 | 无 |
| 回复请求方 | 无 |
| 广播 | `projects` |
| 失败文案 | 无 |

这条消息没有成功时的直接回复。同时向所有控制台广播 `projects`。

```json
{
	"type": "list_projects"
}
```

### `add_project`

新建一个项目：一个工作目录，并关联已有执行器（`executorId`）或随项目创建一个独立容器执行器。`executorId` 为 `local` 时使用内置本机执行器，不创建容器或代理；项目工作目录仍是共享项目根下的短 hash 子目录，容器项目在容器内看到 `/work/<hash>`，本机项目直接看到宿主绝对路径。关联已有容器执行器时会只把该执行器的关联项目目录挂进其 `/work/<hash>`，并重建运行中的容器以加入新项目；容器不存在时不立即创建，刷新失败则回滚项目注册并返回错误。浏览器创建本机项目前先弹风险确认。

| 项目 | 内容 |
| --- | --- |
| 字段 | `name`：string；`proxyId`（可选）：string | null；`proxyNode`（可选）：string；`executorId`（可选）：string |
| 回复请求方 | `error` |
| 广播 | `executors`、`projects` |
| 失败文案 | `内部错误：agentDir 未初始化` |

这条消息没有成功时的直接回复。同时向所有控制台广播 `executors`、`projects`。失败的原因写在结果消息的 `error` 字段里：`项目名称不能为空`、`已存在同名项目`、`执行器不存在`、`工具镜像尚未构建，请先构建镜像后再创建项目`、`代理镜像 {image} 尚未拉取，请先到「代理」页拉取镜像`、`容器创建失败：{error}`、`代理配置无法生成：{error}`、`隧道 DNS 无法写入：{error}`、`代理容器启动失败：{error}`；关联已有容器执行器刷新挂载失败时还可能是 `容器删除失败：{error}`、`代理容器删除失败：{error}`、`工具镜像尚未构建，请先构建镜像后再重建容器`、`容器重建失败：{error}`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "add_project",
	"name": "示例文本",
	"proxyNode": "text"
}
```

### `remove_project`

删除一个项目，可以选择只删容器还是连数据一起删。需要输入完整的项目名确认。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string；`confirmName`：string；`scope`："container" | "data" |
| 回复请求方 | `error` |
| 广播 | `projects`、`executors`、`snapshot`、`vulns`、`assets_changed` |
| 失败文案 | `内部错误：agentDir 未初始化`、`项目不存在`、`确认失败：请输入完整项目名「{name}」`、`工程不存在` |

这条消息没有成功时的直接回复。同时向所有控制台广播 `executors`、`projects`、`snapshot`。状态实际发生变化时，还会向所有控制台广播 `vulns`、`assets_changed`；什么都没变时不发。删除数据范围的项目时，若其容器执行器仍保留，会重建运行中的执行器容器以移除该项目挂载。失败的原因写在结果消息的 `error` 字段里：`项目不存在`、`本机执行器不支持此操作`、`容器删除失败：{error}`、`工具镜像尚未构建，请先构建镜像后再重建容器`、`代理容器删除失败：{error}`、`容器重建失败：{error}`、`工作目录为空，拒绝删除`、`工作目录不在项目根目录下，拒绝删除：{dir}`。本机项目没有容器，只能使用 `scope: "data"`；`scope: "container"` 返回 `本机执行器不支持此操作`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "remove_project",
	"id": "id-1",
	"confirmName": "示例文本",
	"scope": "data"
}
```

### `stop_project`

停止容器项目的容器。本机项目没有容器，拒绝该操作。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string |
| 回复请求方 | `error` |
| 广播 | `snapshot`、`projects`、`executors` |
| 失败文案 | `内部错误：agentDir 未初始化`、`项目不存在`、`该项目还有正在运行的内容（{engines} 个工程、{sessions} 个会话）：请先暂停工程或等它结束，再停止容器` |

这条消息没有成功时的直接回复。同时向所有控制台广播 `snapshot`、`projects`。失败的原因写在结果消息的 `error` 字段里：`项目不存在`、`本机执行器不支持此操作`、`容器停止失败：{error}`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "stop_project",
	"id": "id-1"
}
```

### `start_project`

启动容器项目的容器。本机项目没有容器，拒绝该操作。

开启「禁止内网连接」的项目先验证工作容器权限和网关规则；旧权限或 host 网络容器拒绝启动，须显式重建。安全验证完成后，此操作可恢复已暂停的容器；后台环境复检不会自动恢复暂停的容器。验证或恢复失败返回 `容器启动失败：{error}`，保留原容器。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string |
| 回复请求方 | `error` |
| 广播 | `environment`、`projects`、`executors` |
| 失败文案 | `内部错误：agentDir 未初始化` |

这条消息没有成功时的直接回复。同时向所有控制台广播 `environment`、`projects`。失败的原因写在结果消息的 `error` 字段里：`项目不存在`、`本机执行器不支持此操作`、`容器启动失败：{error}`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "start_project",
	"id": "id-1"
}
```

### `recreate_project`

重建容器项目的容器：换掉容器，保留项目和工作目录。本机项目没有容器，拒绝该操作。

开启「禁止内网连接」时，新容器使用网关网络命名空间、`--cap-drop ALL` 后仅保留 `DAC_OVERRIDE`、`CHOWN`、`FOWNER` 文件能力，使用 `no-new-privileges` 和固定 `0:0` 用户组；关闭时按普通容器权限创建。重建删除可写层，保留 `/work`。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string |
| 回复请求方 | `error` |
| 广播 | `projects`、`environment`、`executors` |
| 失败文案 | `内部错误：agentDir 未初始化` |

这条消息没有成功时的直接回复。同时向所有控制台广播 `projects`、`environment`。失败的原因写在结果消息的 `error` 字段里：`项目不存在`、`本机执行器不支持此操作`、`工具镜像尚未构建，请先构建镜像后再重建容器`、`容器删除失败：{error}`、`代理容器删除失败：{error}`、`容器重建失败：{error}`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "recreate_project",
	"id": "id-1"
}
```

### `switch_project`

切换当前项目。本机项目不启动容器；切换后环境检查改为本机检查（Shell、项目目录、配置目录、磁盘和模型配置）。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string |
| 回复请求方 | `error` |
| 广播 | `projects`、`sessions`、`snapshot` |
| 失败文案 | `内部错误：agentDir 未初始化`、`项目不存在` |

这条消息没有成功时的直接回复。同时向所有控制台广播 `projects`、`sessions`。状态实际发生变化时，还会向所有控制台广播 `snapshot`；什么都没变时不发。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "switch_project",
	"id": "id-1"
}
```

## 下行消息（服务端 → 浏览器）

### `projects`

项目列表，每个项目带容器状态、统计、代理信息和执行器类型，以及当前项目。`executorKind` 为 `local` 时没有容器，`state` 固定为 `running`，存储统计不查询容器可写层，`trafficAudit` 固定关闭且流量审计接口拒绝修改。`trafficAudit` 在容器项目默认关闭；通过 `POST /api/projects/traffic-audit` 或当前项目流量设置修改，两处共享配置并广播此列表，不切换当前项目。

`POST /api/projects/network-security` 保存内网限制后也广播此列表，反映安全应用期间暂停或停止后的容器状态；安全配置由独立 HTTP 接口读取。

| 项目 | 内容 |
| --- | --- |
| 字段 | `projects`：SentinelProjectInfo[]；`activeProjectId`：string | null |
| 发送时机 | 连接建立时发给新连接；由 `broadcastProjects` 发送 |

```json
{
	"type": "projects",
	"projects": [
		{
			"id": "id-1",
			"name": "示例文本",
			"cwd": "/work",
			"storage": {
				"bytes": 2,
				"hostBytes": 2,
				"containerBytes": 2,
				"partial": true,
				"measuredAt": 1763973000000
			},
			"container": "sentinel-project-1",
			"executorId": "executor-1",
			"executorKind": "container",
			"executorName": "示例执行器",
			"executorProjectCount": 2,
			"sessionCount": 2,
			"state": "missing",
			"manualStop": false,
			"trafficAudit": false,
			"vulnCount": 2,
			"assetCount": 2,
			"gateCount": 2,
			"proxyName": "示例文本",
			"proxyNode": "text",
			"proxyNodeName": "示例文本"
		}
	],
	"activeProjectId": "active-project-1"
}
```
