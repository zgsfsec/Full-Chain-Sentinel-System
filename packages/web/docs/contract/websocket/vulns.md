# 漏洞

Agent 用工具提交漏洞，操作员在控制台复核。新提交必须包含 `poc`：`filename`、完整 `script`、已执行的 `command`、`successCriteria` 和实际 `output`，缺失或空白即拒绝上报。POC 随记录持久保存，详情可复制和下载脚本，Markdown 导出包含脚本、命令、成功判定与输出。历史无 POC 记录保留并明确标注。

漏洞生命周期仅有 `confirmed`、`false_positive`、`fixed`，上报即 `confirmed`。评审进度独立于生命周期：`queued`（排队）、`running`（模型请求中）、`done`（完成）、`failed`（失败）、`skipped`（未评审）。Agent 原始等级与评分保存在 `review.agentSeverity`、`review.agentCvss`，成功评审后以模型给出的指标计算最终等级、CVSS 与向量，支持升级或降级；Agent 不得覆盖已有模型评级。人工仍可修改并留痕，人工在评审期间处理记录会跳过本次自动评审；手动重新评审会覆盖评级并保留生命周期状态。

钉钉、飞书和企微的漏洞类别通知在评审成功完成后发送，所有等级均发送，采用最终评级与评审意见。排队、运行、失败、跳过或关闭自动评审时均不发送漏洞通知；同一次成功评审重复回调不重复发送。成功重新评审可发送新的结果。任务运行报告等其他通知类别继续使用各自的规则。

启动时把历史 `pending` 转为 `confirmed`：已有完整成功评审结果的直接采用模型评级，其余排队重新评审（自动评审开启时执行）。历史时间线仍可保留 `statusFrom`、`statusTo` 的 `pending` 值，用于准确呈现旧操作。开了 `vuln_update` 和 `vuln_delete` 权限时，Agent 还能更正自己提交、操作员还没处理过的记录，或把它移入回收站，都要写明原因；时间线里有操作员记录的漏洞，只有操作员能改。确认、改级、改分、标误报和备注，每次改动都追加到时间线。

删除不直接抹掉记录，而是把它移入当前项目的回收站：记录退出列表、统计、导出和报告包，证据和备注都还在。操作员在回收站里恢复它，或彻底删除。

复测由操作员在漏洞页发起：选中一条或多条记录后，服务端在当前项目下开启一个新对话，Agent 在其中逐条重新执行 POC，并把结论追加到每条记录的时间线。复测对话只能读取漏洞和记录复测结论，不能改状态、等级、CVSS，也不能提交或删除漏洞；复测完成后由操作员手动更改状态。结论有三种：仍存在、已修复、无法确认，连同实际执行的命令和输出一起记入时间线。

记录属于会话创建时的项目，绑定在当前项目下。

| 项目 | 说明 |
| --- | --- |
| 上行消息 | 11 种 |
| 下行消息 | 11 种 |
| 处理代码 | `packages/web/src/server.ts` 第 3597–3601、3602–3610、3611–3639、3640–3653、3654–3664、3665–3680、3681–3689、3690–3698、3699–3703、3704–3708、3709–3713行 |

字段形状以 `packages/web/src/protocol.ts` 为准（浏览器视角在 `packages/web/webui/src/types.ts`）。通用约定见 [README](README.md)。「字段」一行给出字段名、类型和类型定义里的注释。

## 上行消息（浏览器 → 服务端）

### `list_vulns`

按条件列出当前项目的漏洞，一次一页。页码从 1 开始，默认第 1 页；每页默认 50 条，最多 200 条。筛选、排序和分页都在数据库里做，一页只读出一页的记录。

`withIds` 为 `true` 时回复里多一个 `ids`：符合条件的全部编号，漏洞页用它做「全选筛选结果」。这一项只查编号，不带记录。

`filters.deleted` 为 `true` 时列的是回收站里的记录，而不是在册的漏洞。两种列表互不重叠，其余筛选条件照常生效。

| 项目 | 内容 |
| --- | --- |
| 字段 | `filters`（可选）：SentinelVulnFilters；`page`（可选）：number；`pageSize`（可选）：number；`withIds`（可选）：boolean |
| 回复请求方 | `vulns` |
| 广播 | 无 |
| 失败文案 | 无 |

处理的结果通过 `vulns` 回给发出消息的连接。

```json
{
	"type": "list_vulns",
	"filters": {
		"ids": [
			"id-1"
		],
		"status": "fixed",
		"severity": [
			"low"
		],
		"target": "text",
		"search": "text",
		"dubious": false
	},
	"page": 1,
	"pageSize": 50,
	"withIds": false
}
```

### `get_vuln`

取一条漏洞记录的详情。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string |
| 回复请求方 | `error`、`vuln` |
| 广播 | 无 |
| 失败文案 | `该漏洞记录不存在（可能属于其他项目，或已被删除）` |

处理的结果通过 `vuln` 回给发出消息的连接。回收站里的记录也取得到，带 `deletedAt`、`deletedBy`、`deleteReason`；彻底删除后才是「不存在」。

```json
{
	"type": "get_vuln",
	"id": "id-1"
}
```

### `update_vuln`

复核一条漏洞：确认、改等级、改 CVSS、标误报、写备注。回收站里的记录不能复核，要先恢复。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string；`patch`：SentinelVulnUpdate |
| 回复请求方 | `vuln_result`、`vuln` |
| 广播 | `vulns_changed` |
| 失败文案 | 无 |

处理的结果通过 `vuln_result`、`vuln` 回给发出消息的连接。状态实际发生变化时，还会向所有控制台广播 `vulns_changed`；什么都没变时不发。失败不回 `error`，而是回 `vuln_result`，其中 `ok` 为 `false`，`error` 是：`该漏洞记录不存在（可能属于其他项目，或已被删除）`、`该漏洞在回收站里，恢复后才能修改`、`漏洞状态无效。`。

```json
{
	"type": "update_vuln",
	"id": "id-1",
	"patch": {
		"status": "fixed",
		"severity": "low",
		"cvss": 2,
		"note": "示例文本"
	}
}
```

### `retry_vuln_review`

让评审模型重新评审一条漏洞。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string；`force`（可选）：boolean |
| 回复请求方 | `error`、`vuln_review_result` |
| 广播 | 无 |
| 失败文案 | `未配置配置目录，无法评审` |

处理的结果通过 `vuln_review_result` 回给发出消息的连接。失败的原因写在结果消息的 `error` 字段里：`该记录正在评审中`、`该记录无法重试（未评审失败、正在评审中，或已被操作员处理）`。

```json
{
	"type": "retry_vuln_review",
	"id": "id-1",
	"force": false
}
```

### `review_confirmed_vulns`

让评审模型重新处理当前项目全部在册的 `confirmed` 漏洞，不受列表筛选与分页影响；已在队列中或运行中的不重复入队，误报、已修复和回收站记录不进入此次批量操作。

| 项目 | 内容 |
| --- | --- |
| 字段 | 无 |
| 回复请求方 | `error` |
| 广播 | `vulns_changed` |
| 失败文案 | `未配置配置目录，无法评审` |

这条消息没有成功时的直接回复。同时向所有控制台广播 `vulns_changed`。

```json
{
	"type": "review_confirmed_vulns"
}
```

### `retest_vulns`

对选中的漏洞发起复测：服务端在当前项目下开启一个新对话，把这些漏洞交给 Agent 逐条复测。

| 项目 | 内容 |
| --- | --- |
| 字段 | `ids`：string[] |
| 回复请求方 | `error`、`vuln_retest_started` |
| 广播 | `vulns_changed` |
| 失败文案 | `请先创建或选择一个项目`、`没有可以复测的漏洞记录（可能已被删除、移入回收站，或属于其他项目）`、`复测对话创建失败` |

处理的结果通过 `vuln_retest_started` 回给发出消息的连接，带上复测对话的 `sessionId`、`sessionPath`、实际参与复测的 `ids` 和条数 `count`。Agent 开始运行后，每条参与复测的漏洞追加一条时间线记录「发起复测（对话：…）」，并向所有控制台广播 `vulns_changed`。复测在后台进行，结束时的通知与普通对话相同。回收站里的记录、属于其他项目的编号和已彻底删除的记录不参与复测；一个都复测不了时回 `error`，对话不会创建。环境检查不通过时同样回 `error`。

复测对话的漏洞工具只有 `vuln_list`、`vuln_get` 和 `vuln_retest_report`：Agent 能读记录、能把结论追加到时间线，不能改状态、等级和 CVSS，也不能提交或删除漏洞。结论写进时间线后，状态由操作员手动更改。

```json
{
	"type": "retest_vulns",
	"ids": [
		"id-1"
	]
}
```

### `preview_vuln_delete`

预览一次删除会影响什么。请求带 `purge` 时，统计的是把这些记录从回收站里彻底删除；否则统计的是把它们移入回收站。

| 项目 | 内容 |
| --- | --- |
| 字段 | `ids`：string[]；`purge`（可选）：boolean |
| 回复请求方 | `vuln_delete_preview` |
| 广播 | 无 |
| 失败文案 | 无 |

处理的结果通过 `vuln_delete_preview` 回给发出消息的连接。只统计当前项目里、且在对应一侧的记录：预览移入回收站时只计在册的，预览彻底删除时只计已在回收站里的。预览不改动任何记录。

```json
{
	"type": "preview_vuln_delete",
	"ids": [
		"id-1"
	],
	"purge": false
}
```

### `delete_vulns`

把若干条漏洞移入回收站。

| 项目 | 内容 |
| --- | --- |
| 字段 | `ids`：string[] |
| 回复请求方 | `vulns_deleted` |
| 广播 | `vulns_changed` |
| 失败文案 | 无 |

处理的结果通过 `vulns_deleted` 回给发出消息的连接，`count` 是实际移入的条数：已在回收站里的、属于其他项目的不计。记录带着证据和备注一起保留，时间线追加一条「移入回收站」，作者是操作员。有记录移入时，还会向所有控制台广播 `vulns_changed`；一条都没移时不发。

```json
{
	"type": "delete_vulns",
	"ids": [
		"id-1"
	]
}
```

### `restore_vulns`

把若干条漏洞从回收站恢复。

| 项目 | 内容 |
| --- | --- |
| 字段 | `ids`：string[] |
| 回复请求方 | `vulns_restored` |
| 广播 | `vulns_changed` |
| 失败文案 | 无 |

处理的结果通过 `vulns_restored` 回给发出消息的连接，`count` 是实际恢复的条数：只有在回收站里、且属于当前项目的记录才计。记录回到移入之前的状态，时间线追加一条「从回收站恢复」，作者是操作员；从这条起，Agent 不能再修改它。有记录恢复时，还会向所有控制台广播 `vulns_changed`；一条都没恢复时不发。

```json
{
	"type": "restore_vulns",
	"ids": [
		"id-1"
	]
}
```

### `purge_vulns`

把若干条已在回收站里的漏洞彻底删除。

| 项目 | 内容 |
| --- | --- |
| 字段 | `ids`：string[] |
| 回复请求方 | `vulns_purged` |
| 广播 | `vulns_changed` |
| 失败文案 | 无 |

处理的结果通过 `vulns_purged` 回给发出消息的连接，`count` 是实际删除的条数。只有已在回收站里、且属于当前项目的记录会被删除：在册的记录不会经这条消息绕过回收站，其他项目的记录也删不到。记录连同证据和备注一起消失，无法恢复。有记录删除时，还会向所有控制台广播 `vulns_changed`；一条都没删时不发。

```json
{
	"type": "purge_vulns",
	"ids": [
		"id-1"
	]
}
```

### `export_vulns`

把当前筛选出的漏洞导出成 Markdown 报告，包含已保存的完整 POC 内容。

| 项目 | 内容 |
| --- | --- |
| 字段 | `filters`（可选）：SentinelVulnFilters |
| 回复请求方 | `vulns_export` |
| 广播 | 无 |
| 失败文案 | 无 |

处理的结果通过 `vulns_export` 回给发出消息的连接。

```json
{
	"type": "export_vulns",
	"filters": {
		"ids": [
			"id-1"
		],
		"status": "fixed",
		"severity": [
			"low"
		],
		"target": "text",
		"search": "text",
		"dubious": false
	}
}
```

## 下行消息（服务端 → 浏览器）

### `vulns`

漏洞的一页，按编号从新到旧。`total` 是符合筛选条件的总数，不是本页的条数；`hasMore` 表示后面还有页。`ids` 只在请求带了 `withIds` 时出现，是符合条件的全部编号。`stats` 始终是整个项目在册漏洞的计数，不受筛选影响，也不随回收站视图变化；`stats.recycled` 是回收站里的条数，不计入 `stats.total`。

| 项目 | 内容 |
| --- | --- |
| 字段 | `items`：SentinelVulnSummary[]；`stats`：SentinelVulnStats；`total`：number；`page`：number；`pageSize`：number；`hasMore`：boolean；`ids`（可选）：string[] |
| 发送时机 | 回复 `list_vulns` 时，只发给发出消息的连接。列表本身不广播 |

```json
{
	"type": "vulns",
	"items": [
		{
			"number": 2,
			"description": "nmap -sV -p 443 example.com",
			"status": "fixed",
			"source": "text",
			"id": "id-1",
			"projectId": "project-1",
			"target": "text",
			"title": "示例文本",
			"label": "示例文本",
			"createdAt": "2026-11-24T08:30:00.000Z",
			"updatedAt": "text",
			"review": {
				"state": "done",
				"at": 1763973000000
			},
			"projectName": "示例文本",
			"sessionName": "示例文本",
			"assetLabel": "示例文本",
			"severity": "low",
			"cvss": 2,
			"cvssVector": "text",
			"category": "text",
			"platform": "android",
			"appPackage": "text",
			"appVersion": "text",
			"repro": "text",
			"remediation": "text",
			"references": [
				"text"
			],
			"severityMismatch": true
		}
	],
	"stats": {
		"total": 2,
		"bySeverity": {
			"low": 2,
			"high": 2,
			"info": 2,
			"medium": 2,
			"critical": 2
		},
		"byStatus": {
			"fixed": 2,
			"confirmed": 2,
			"false_positive": 2
		},
		"recycled": 2
	},
	"total": 2,
	"page": 1,
	"pageSize": 50,
	"hasMore": false,
	"ids": [
		"id-1"
	]
}
```
### `vulns_changed`

漏洞发生了变化。列表是分页的，所以变化时只发通知和最新的计数，不发列表：漏洞页收到后按自己的筛选条件和页码重新请求 `list_vulns`。计数随通知一起发，是因为侧栏角标和项目概览要显示它们，而漏洞页不一定开着。

| 项目 | 内容 |
| --- | --- |
| 字段 | `stats`：SentinelVulnStats |
| 发送时机 | 有漏洞被提交、修改、评审、发起复测、移入回收站、从回收站恢复或彻底删除后，由 `broadcastVulns` 发给所有连接 |

```json
{
	"type": "vulns_changed",
	"stats": {
		"total": 2,
		"bySeverity": {
			"low": 2,
			"high": 2,
			"info": 2,
			"medium": 2,
			"critical": 2
		},
		"byStatus": {
			"fixed": 2,
			"confirmed": 2,
			"false_positive": 2
		},
		"recycled": 2
	}
}
```

### `vuln`

一条漏洞记录的详情，带完整 `poc`（历史记录可缺失）。列表摘要不携带 POC 脚本与输出。回收站里的记录带有 `deletedAt`、`deletedBy`、`deleteReason`：何时被谁因何移入回收站。

| 项目 | 内容 |
| --- | --- |
| 字段 | `vuln`：SentinelVulnerability |
| 发送时机 | 回复 `get_vuln`、`update_vuln` 时，只发给发出消息的连接 |

```json
{
	"type": "vuln",
	"vuln": {
		"review": {
			"state": "done",
			"severity": "low",
			"cvss": 2,
			"cvssVector": "text",
			"verdict": "solid",
			"reason": "示例错误信息",
			"model": "text",
			"error": "示例错误信息",
			"agentSeverity": "low",
			"agentCvss": 2,
			"at": 1763973000000
		},
		"id": "id-1",
		"label": "示例文本",
		"number": 2,
		"projectId": "project-1",
		"projectName": "示例文本",
		"sessionName": "示例文本",
		"assetLabel": "示例文本",
		"source": "text",
		"title": "示例文本",
		"severity": "low",
		"cvss": 2,
		"cvssVector": "text",
		"status": "fixed",
		"target": "text",
		"category": "text",
		"platform": "android",
		"appPackage": "text",
		"appVersion": "text",
		"description": "nmap -sV -p 443 example.com",
		"packet": "text",
		"poc": { "filename": "poc.sh", "script": "#!/bin/sh\necho proof\n", "command": "sh poc.sh", "successCriteria": "输出 proof", "output": "proof" },
		"repro": "text",
		"remediation": "text",
		"references": [
			"text"
		],
		"createdAt": "2026-11-24T08:30:00.000Z",
		"updatedAt": "text",
		"evidence": [
			{
				"kind": "file"
			}
		],
		"notes": [
			{
				"at": "2026-11-24T08:30:00.000Z",
				"author": "system",
				"text": "示例文本"
			}
		],
		"severityMismatch": true,
		"deletedAt": "2026-11-24T08:30:00.000Z",
		"deletedBy": "操作员",
		"deleteReason": "示例文本"
	}
}
```

### `vuln_result`

一次漏洞复核操作的结果。

| 项目 | 内容 |
| --- | --- |
| 字段 | `action`：string；`id`（可选）：string；`ok`：boolean；`error`（可选）：string |
| 发送时机 | 回复 `update_vuln` 时，只发给发出消息的连接 |

```json
{
	"type": "vuln_result",
	"action": "text",
	"ok": true,
	"error": "示例错误信息"
}
```

### `vuln_review_result`

评审模型对一条漏洞的评审结果。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string；`ok`：boolean；`error`（可选）：string |
| 发送时机 | 回复 `retry_vuln_review` 时，只发给发出消息的连接 |

```json
{
	"type": "vuln_review_result",
	"id": "id-1",
	"ok": true,
	"error": "示例错误信息"
}
```

### `vuln_retest_started`

一次复测已经开始：复测对话已经创建并命名，Agent 正在其中逐条复测这些漏洞。漏洞页收到后留在本页，提示复测已启动，并给出打开这个对话的入口。

| 项目 | 内容 |
| --- | --- |
| 字段 | `sessionId`：string；`sessionPath`：string；`ids`：string[]；`count`：number |
| 发送时机 | 回复 `retest_vulns` 时，只发给发出消息的连接 |

```json
{
	"type": "vuln_retest_started",
	"sessionId": "session-1",
	"sessionPath": "/sessions/session-1.jsonl",
	"ids": [
		"id-1"
	],
	"count": 2
}
```

### `vuln_delete_preview`

删除预览：这一次会移入回收站（请求带 `purge` 时是彻底删除）多少条记录，连同多少份证据和多少条备注。

| 项目 | 内容 |
| --- | --- |
| 字段 | `count`：number；`evidence`：number；`notes`：number |
| 发送时机 | 回复 `preview_vuln_delete` 时，只发给发出消息的连接 |

```json
{
	"type": "vuln_delete_preview",
	"count": 2,
	"evidence": 2,
	"notes": 2
}
```

### `vulns_deleted`

移入了多少条漏洞（回收站）。

| 项目 | 内容 |
| --- | --- |
| 字段 | `count`：number |
| 发送时机 | 回复 `delete_vulns` 时，只发给发出消息的连接 |

```json
{
	"type": "vulns_deleted",
	"count": 2
}
```

### `vulns_restored`

从回收站恢复了多少条漏洞。

| 项目 | 内容 |
| --- | --- |
| 字段 | `count`：number |
| 发送时机 | 回复 `restore_vulns` 时，只发给发出消息的连接 |

```json
{
	"type": "vulns_restored",
	"count": 2
}
```

### `vulns_purged`

彻底删除了多少条漏洞。

| 项目 | 内容 |
| --- | --- |
| 字段 | `count`：number |
| 发送时机 | 回复 `purge_vulns` 时，只发给发出消息的连接 |

```json
{
	"type": "vulns_purged",
	"count": 2
}
```

### `vulns_export`

导出的 Markdown 报告。

| 项目 | 内容 |
| --- | --- |
| 字段 | `filename`：string；`markdown`：string |
| 发送时机 | 回复 `export_vulns` 时，只发给发出消息的连接 |

```json
{
	"type": "vulns_export",
	"filename": "示例文本",
	"markdown": "text"
}
```
