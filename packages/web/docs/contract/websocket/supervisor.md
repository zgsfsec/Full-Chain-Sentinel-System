# 监督

监督是会话级的开关：由独立的监督模型定期读取工具调用的摘要，给出阶段、意图、进度和下一步建议。观察模式只显示，介入模式把建议发给 Agent，不阻断任何工具调用。状态、片段、日志和建议都由运行时钩子实时广播。

工程（引擎）派发的任务会话也受监督：工程页的开关一开，该工程所有任务会话立即开始采集，新派发的任务自动挂上；另有一个跨任务观察器读任务看板和各任务的监督状态，判断重复劳动、方向跑偏、该换思路和该收尾，建议发给指挥官或运行中的任务。工程级建议同样不阻断任何东西。

监督者还把打法卡带给主 Agent。一次工具调用的返回内容命中了 [playbooks.md](playbooks.md) 里某张启用中的卡的触发条件时，监督者立刻分析一次（触发原因 `knowledge-cue`），把这张卡、它的适用情况和命中片段列给监督模型，只判断一件事：它和主 Agent 正在做的事是否直接相关。直接相关指主 Agent 正在测试一个目标，命中的内容来自目标返回的页面、接口响应、报错或响应头；读本地文件（源码、依赖清单、配置、日志、文档，从目标下载的除外）命中的，或任务本身不是对目标的安全测试的，不算。相关才提醒：发一条带「知识库提示」标记的消息，内容是卡的摘要和读取它的工具调用，读不读由主 Agent 自己决定。每张卡每个对话最多提醒一次，重开对话也不重复；判为不相关的卡等到阶段变了再看一次。观察模式只记日志，不提醒。

| 项目 | 说明 |
| --- | --- |
| 上行消息 | 15 种 |
| 下行消息 | 11 种 |
| 处理代码 | `packages/web/src/server.ts` 第 4942–4953、4954–4958、4959–4963、4964–4973、4974–4976、4977–4996、4997–5013、5014–5022、5023–5030、5031–5036、5037–5044、5045–5053、5054–5058、5059–5064、5065–5075行 |

字段形状以 `packages/web/src/protocol.ts` 为准（浏览器视角在 `packages/web/webui/src/types.ts`）。通用约定见 [README](README.md)。「字段」一行给出字段名、类型和类型定义里的注释。

## 上行消息（浏览器 → 服务端）

### `supervisor_arm`

为当前会话开启监督。

| 项目 | 内容 |
| --- | --- |
| 字段 | `mode`：SentinelSupervisorMode；`delivery`：SentinelSupervisorDelivery；`strategy`：SentinelSupervisorStrategy；`strategies`（可选）：SentinelSupervisorStrategyRef[]。Multiple selections; takes precedence over the legacy singular fields.；`customStrategyId`（可选）：string | null。Set when the operator picked a saved custom strategy.；`note`（可选）：string。Optional operator note, capped at 200 characters. |
| 回复请求方 | 无 |
| 广播 | `supervisor_state` |
| 失败文案 | `会话尚未就绪，请重新选择项目`、`工程任务的会话不能单独开启监督`、`监督功能已在 设置 → 模型 中关闭`、`自定义监督策略不存在或已被删除`、`请至少选择一个监督策略`、`本次会话的监督已停止；请在新对话重新开启`、`监督只能在开始对话前开启` |

这条消息没有成功时的直接回复。同时向所有控制台广播 `supervisor_state`。

```json
{
	"type": "supervisor_arm",
	"mode": "observe",
	"delivery": "confirm",
	"strategy": "steady",
	"strategies": [
		{
			"strategy": "steady",
			"customStrategyId": "custom-strategy-1"
		}
	],
	"note": "示例文本"
}
```

### `supervisor_stop`

停止当前会话的监督。停止之后不能恢复。等待确认的建议和排队中的知识库提示一并作废。

| 项目 | 内容 |
| --- | --- |
| 字段 | 无 |
| 回复请求方 | 无 |
| 广播 | `supervisor_state` |
| 失败文案 | 无 |

这条消息没有成功时的直接回复。同时向所有控制台广播 `supervisor_state`。

```json
{
	"type": "supervisor_stop"
}
```

### `supervisor_set_mode`

设置监督的介入模式：只观察，或者提建议。切到介入模式时，观察期间被判为相关的打法卡会立刻重新判断一次；切到观察模式时，等待确认的建议和排队中的知识库提示一并作废。

| 项目 | 内容 |
| --- | --- |
| 字段 | `mode`：SentinelSupervisorMode；`delivery`：SentinelSupervisorDelivery |
| 回复请求方 | 无 |
| 广播 | `supervisor_state` |
| 失败文案 | `会话尚未就绪，请重新选择项目` |

这条消息没有成功时的直接回复。同时向所有控制台广播 `supervisor_state`。

```json
{
	"type": "supervisor_set_mode",
	"mode": "observe",
	"delivery": "confirm"
}
```

### `supervisor_set_strategy`

设置监督使用的策略。

| 项目 | 内容 |
| --- | --- |
| 字段 | `strategy`：SentinelSupervisorStrategy；`customStrategyId`（可选）：string | null；`strategies`（可选）：SentinelSupervisorStrategyRef[]；`note`（可选）：string |
| 回复请求方 | 无 |
| 广播 | `supervisor_state` |
| 失败文案 | `会话尚未就绪，请重新选择项目`、`自定义监督策略不存在或已被删除`、`请至少选择一个监督策略`、`本次会话的监督已停止` |

这条消息没有成功时的直接回复。同时向所有控制台广播 `supervisor_state`。

```json
{
	"type": "supervisor_set_strategy",
	"strategy": "steady",
	"strategies": [
		{
			"strategy": "steady",
			"customStrategyId": "custom-strategy-1"
		}
	],
	"note": "示例文本"
}
```

### `supervisor_run_now`

立即做一次监督分析。

| 项目 | 内容 |
| --- | --- |
| 字段 | 无 |
| 回复请求方 | 无 |
| 广播 | 无 |
| 失败文案 | `会话尚未就绪，请重新选择项目`、`对话开始后才能分析`、`监督分析正在进行`、`还没有可分析的调用` |

这条消息没有成功时的直接回复。

```json
{
	"type": "supervisor_run_now"
}
```

### `supervisor_call_output`

取监督记录里一次工具调用的输出。

| 项目 | 内容 |
| --- | --- |
| 字段 | `callId`：string |
| 回复请求方 | `supervisor_call_output` |
| 广播 | 无 |
| 失败文案 | `会话尚未就绪，请重新选择项目`、`这次调用的完整输出已不在当前会话文件中` |

处理的结果通过 `supervisor_call_output` 回给发出消息的连接。

```json
{
	"type": "supervisor_call_output",
	"callId": "call-1"
}
```

### `supervisor_audit`

分页查询监督审计。

| 项目 | 内容 |
| --- | --- |
| 字段 | `page`（可选）：number；`pageSize`（可选）：number；`projectId`（可选）：string；`engineId`（可选）：string。Keep only the worker sessions of this engineering run.；`taskId`（可选）：string；`search`（可选）：string；`mode`（可选）：SentinelSupervisorMode；`progress`（可选）：SentinelSupervisorProgress；`strategy`（可选）：SentinelSupervisorStrategy；`customStrategyId`（可选）：string |
| 回复请求方 | `supervisor_audit` |
| 广播 | 无 |
| 失败文案 | 无 |

处理的结果通过 `supervisor_audit` 回给发出消息的连接。

```json
{
	"type": "supervisor_audit",
	"page": 1,
	"pageSize": 50,
	"engineId": "engine-1",
	"taskId": "task-1",
	"search": "text",
	"mode": "observe",
	"progress": "advancing",
	"strategy": "steady"
}
```

### `supervisor_detail`

取一个监督片段的详情。

| 项目 | 内容 |
| --- | --- |
| 字段 | `sessionId`：string |
| 回复请求方 | `error`、`supervisor_detail` |
| 广播 | 无 |
| 失败文案 | `监督记录不存在` |

处理的结果通过 `supervisor_detail` 回给发出消息的连接。

```json
{
	"type": "supervisor_detail",
	"sessionId": "session-1"
}
```

### `supervisor_advice_action`

对一条监督建议作出处理：发给 Agent，或者忽略。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string；`action`："send" | "ignore" |
| 回复请求方 | 无 |
| 广播 | `supervisor_advice` |
| 失败文案 | `会话尚未就绪，请重新选择项目`、`监督建议不存在`、`这条建议已被忽略` |

这条消息没有成功时的直接回复。同时向所有控制台广播 `supervisor_advice`。

```json
{
	"type": "supervisor_advice_action",
	"id": "id-1",
	"action": "ignore"
}
```

### `save_supervisor_config`

保存监督的全局配置。

| 项目 | 内容 |
| --- | --- |
| 字段 | `config`：SentinelSupervisorConfig |
| 回复请求方 | 无 |
| 广播 | `supervisor_config`、`snapshot` |
| 失败文案 | 无 |

这条消息没有成功时的直接回复。同时向所有控制台广播 `supervisor_config`。状态实际发生变化时，还会向所有控制台广播 `snapshot`；什么都没变时不发。

```json
{
	"type": "save_supervisor_config",
	"config": {
		"enabled": true,
		"batchToolCalls": 2,
		"duplicateThreshold": 2,
		"noProgressCalls": 2,
		"errorStreak": 2,
		"longToolCallMs": 1250,
		"timeoutMs": 1250,
		"redactSecrets": true,
		"engineTaskEpisodesPerHour": 60,
		"engineAnalysesPerHour": 6,
		"defaultStrategy": "steady",
		"defaultStrategies": [
			{
				"strategy": "steady",
				"customStrategyId": "custom-strategy-1"
			}
		],
		"customStrategies": [
			{
				"id": "id-1",
				"name": "示例文本",
				"base": "steady",
				"description": "nmap -sV -p 443 example.com",
				"instructions": "text",
				"createdAt": 1763973000000,
				"updatedAt": 1763973000000
			}
		],
		"defaultCustomStrategyId": "default-custom-strategy-1"
	}
}
```

### `test_supervisor`

测试监督模型的连接。

| 项目 | 内容 |
| --- | --- |
| 字段 | 无 |
| 回复请求方 | `supervisor_test_result` |
| 广播 | 无 |
| 失败文案 | 无 |

处理的结果通过 `supervisor_test_result` 回给发出消息的连接。

```json
{
	"type": "test_supervisor"
}
```

### `engine_supervision_set`

开启、关闭或修改一个工程的监督。开启时该工程所有正在运行的任务会话立即开始采集，之后派发的任务自动挂上；关闭时它们停止采集，跨任务观察器进入空闲。`supervision` 为 null 表示关闭。

| 项目 | 内容 |
| --- | --- |
| 字段 | `engineId`：string；`supervision`：SentinelEngineSupervision | null。null turns it off: every worker session of the engine stops collecting and the cross-task observer goes idle. |
| 回复请求方 | `error` |
| 广播 | `engines`、`engine_supervision` |
| 失败文案 | `工程不存在`、`监督功能已在 设置 → 模型 中关闭`、`未配置配置目录，无法使用工程模式` |

这条消息没有成功时的直接回复。工程状态与该工程的监督视图都会广播给所有控制台。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "engine_supervision_set",
	"engineId": "engine-1",
	"supervision": {
		"enabled": true,
		"mode": "intervene",
		"delivery": "auto",
		"strategies": [
			{
				"strategy": "steady",
				"customStrategyId": null
			}
		],
		"note": "示例文本"
	}
}
```

### `engine_supervision_run_now`

立即对整个工程做一次跨任务分析，不受定时器与每小时预算限制。

| 项目 | 内容 |
| --- | --- |
| 字段 | `engineId`：string |
| 回复请求方 | 无 |
| 广播 | `engine_supervision` |
| 失败文案 | `这个工程没有开启监督` |

这条消息没有成功时的直接回复。分析过程与结果通过 `engine_supervision` 广播。

```json
{
	"type": "engine_supervision_run_now",
	"engineId": "engine-1"
}
```

### `engine_supervision_state`

取所有工程的监督视图。

| 项目 | 内容 |
| --- | --- |
| 字段 | 无 |
| 回复请求方 | `engine_supervision_list` |
| 广播 | 无 |
| 失败文案 | 无 |

处理的结果通过 `engine_supervision_list` 回给发出消息的连接。连接建立时服务端也会主动推一次。

```json
{
	"type": "engine_supervision_state"
}
```

### `engine_supervision_advice_action`

处理一条等待确认的工程级建议：发给指挥官或任务，或者忽略。

| 项目 | 内容 |
| --- | --- |
| 字段 | `engineId`：string；`id`：string；`action`："send" | "ignore" |
| 回复请求方 | 无 |
| 广播 | `engine_supervision` |
| 失败文案 | `监督建议不存在`、`这条建议已处理` |

这条消息没有成功时的直接回复。发送成功时还会广播 `engines`。

```json
{
	"type": "engine_supervision_advice_action",
	"engineId": "engine-1",
	"id": "id-1",
	"action": "send"
}
```

## 下行消息（服务端 → 浏览器）

### `supervisor_state`

当前会话的监督状态。

| 项目 | 内容 |
| --- | --- |
| 字段 | `supervisor`：SentinelSupervisorView | null |
| 发送时机 | 处理 `supervisor_arm`、`supervisor_stop`、`supervisor_set_mode`、`supervisor_set_strategy` 时广播；运行时钩子 `onSupervisorState` 触发时广播 |

```json
{
	"type": "supervisor_state",
	"supervisor": {
		"sessionId": "session-1",
		"sessionPath": "/home/operator/.sentinel/agent/sessions/01933f2c-8a6b-7c1d-9e2f-5b4a3c6d8e0f.jsonl",
		"sessionName": "示例文本",
		"projectId": "project-1",
		"projectName": "示例文本",
		"engineId": "engine-1",
		"taskId": "task-1",
		"mode": "observe",
		"delivery": "confirm",
		"strategy": "steady",
		"strategyCustomId": "strategy-custom-1",
		"strategyName": "示例文本",
		"strategyInstructions": "text",
		"strategies": [
			{
				"name": "示例文本",
				"instructions": "text",
				"strategy": "steady",
				"customStrategyId": "custom-strategy-1"
			}
		],
		"strategyNote": "示例文本",
		"status": "waiting",
		"armedAt": 1763973000000,
		"startedAt": 1763973000000,
		"endedAt": 1763973000000,
		"model": {
			"entryId": "entry-1",
			"entryName": "示例文本",
			"modelId": "model-1",
			"followedMain": true
		},
		"state": {
			"phase": "text",
			"intent": "text",
			"progress": "advancing",
			"tested": [
				{
					"target": "text",
					"test": "text",
					"result": "text"
				}
			],
			"deadEnds": [
				"text"
			],
			"newEvidence": [
				"text"
			],
			"openQuestions": [
				"text"
			],
			"nextCandidates": [
				"2026-11-24T08:30:00.000Z"
			],
			"duplicateSignals": [
				"text"
			]
		},
		"episodeCount": 2,
		"callCount": 2,
		"lastEpisodeAt": 1763973000000,
		"lastCallAt": 1763973000000,
		"usage": {
			"input": 2,
			"output": 2,
			"total": 2
		},
		"lastError": "示例错误信息",
		"running": true,
		"pendingAdvice": {
			"id": "id-1",
			"sessionId": "session-1",
			"episodeId": "episode-1",
			"at": 1763973000000,
			"delivery": "confirm",
			"status": "pending",
			"text": "示例文本",
			"sentAt": 1763973000000
		},
		"recentCalls": [
			{
				"callId": "call-1",
				"at": 1763973000000,
				"tool": "text",
				"args": "text",
				"status": "ok",
				"durationMs": 1250,
				"outputBytes": 2,
				"outputHash": "text",
				"outputHead": "text",
				"outputTail": "text",
				"httpStatus": 2,
				"newEndpoints": [
					"text"
				],
				"newParams": [
					"text"
				],
				"newEvidence": true,
				"signals": [
					"text"
				]
			}
		],
		"logs": [
			{
				"at": 1763973000000,
				"kind": "text",
				"text": "示例文本"
			}
		]
	}
}
```

### `supervisor_episode`

一个监督片段和它包含的工具调用。

`trigger` 是这次分析的原因：`batch`（攒够一批调用）、`duplicate`（重复调用）、`no-progress`（连续没有新证据）、`error-streak`（连续出错）、`long-call`（单次调用超时）、`manual`（操作员点了立即分析）、`settled`（一轮调用结束）、`knowledge-cue`（工具调用命中了打法卡）。

有打法卡交给监督模型判断时，片段带 `knowledgeCandidates`（候选卡的 `id`）和 `knowledge`（其中被判为相关的卡 `id`，空数组表示都不相关）。监督模型只能从候选里选，它点了候选之外的卡不算。模型把 id 和名称连着写（`shiro「Shiro rememberMe 反序列化」`）也按这张卡算，发出来的仍是 id：真实模型会照抄它看到的那一行。没有候选时这两个字段不发。

| 项目 | 内容 |
| --- | --- |
| 字段 | `episode`：SentinelSupervisorEpisode；`calls`：SentinelSupervisorCall[] |
| 发送时机 | 运行时钩子 `onSupervisorEpisode` 触发时广播 |

```json
{
	"type": "supervisor_episode",
	"episode": {
		"id": "id-1",
		"sessionId": "session-1",
		"seq": 2,
		"at": 1763973000000,
		"trigger": "knowledge-cue",
		"phase": "text",
		"intent": "text",
		"actions": [
			"text"
		],
		"outcomes": [
			"text"
		],
		"tested": [
			{
				"target": "text",
				"test": "text",
				"result": "text"
			}
		],
		"deadEnds": [
			"text"
		],
		"newEvidence": [
			"text"
		],
		"openQuestions": [
			"text"
		],
		"nextCandidates": [
			"2026-11-24T08:30:00.000Z"
		],
		"duplicateSignals": [
			"text"
		],
		"progress": "advancing",
		"confidence": 2,
		"advice": {
			"needed": true,
			"reason": "示例错误信息",
			"doNotRepeat": [
				"2026-11-24T08:30:00.000Z"
			],
			"nextActions": [
				"text"
			]
		},
		"model": "text",
		"usage": {
			"input": 2,
			"output": 2,
			"total": 2
		},
		"error": "示例错误信息",
		"durationMs": 1250,
		"knowledgeCandidates": [
			"fastjson"
		],
		"knowledge": [
			"fastjson"
		]
	},
	"calls": [
		{
			"callId": "call-1",
			"at": 1763973000000,
			"tool": "text",
			"args": "text",
			"status": "ok",
			"durationMs": 1250,
			"outputBytes": 2,
			"outputHash": "text",
			"outputHead": "text",
			"outputTail": "text",
			"httpStatus": 2,
			"newEndpoints": [
				"text"
			],
			"newParams": [
				"text"
			],
			"newEvidence": true,
			"signals": [
				"text"
			]
		}
	]
}
```

### `supervisor_log`

监督的一条日志。`kind` 是日志的种类，和打法卡有关的是 `knowledge-cue`（一次工具调用命中了某张卡）、`knowledge-reject`（监督模型判它和当前测试关系不大）、`knowledge-observe`（观察模式下命中，不提醒）；知识库提示的发送和等待确认沿用 `advice-sent`、`advice-pending`。

| 项目 | 内容 |
| --- | --- |
| 字段 | `sessionId`：string；`log`：SentinelSupervisorLog |
| 发送时机 | 运行时钩子 `onSupervisorLog` 触发时广播 |

```json
{
	"type": "supervisor_log",
	"sessionId": "session-1",
	"log": {
		"at": 1763973000000,
		"kind": "text",
		"text": "示例文本"
	}
}
```

### `supervisor_advice`

一条监督建议和它的处理状态。

知识库提示也走这条消息，区别是它带 `playbooks`：它所指的每张打法卡的 `id` 和 `name`。普通建议没有这个字段。提示不受建议的五分钟冷却限制。「确认后发送」时，如果已经有一条建议在等确认，提示排在它后面，等那条被发送或忽略之后才出现在待确认的位置上。

| 项目 | 内容 |
| --- | --- |
| 字段 | `advice`：SentinelSupervisorAdvice |
| 发送时机 | 处理 `supervisor_advice_action` 时广播；运行时钩子 `onSupervisorAdvice` 触发时广播 |

```json
{
	"type": "supervisor_advice",
	"advice": {
		"id": "id-1",
		"sessionId": "session-1",
		"episodeId": "episode-1",
		"at": 1763973000000,
		"delivery": "confirm",
		"status": "pending",
		"text": "示例文本",
		"sentAt": 1763973000000,
		"playbooks": [
			{
				"id": "fastjson",
				"name": "Fastjson 反序列化"
			}
		]
	}
}
```

### `supervisor_call_output`

监督记录里一次工具调用的输出。

| 项目 | 内容 |
| --- | --- |
| 字段 | `callId`：string；`text`：string；`truncated`：boolean；`error`（可选）：string |
| 发送时机 | 回复 `supervisor_call_output` 时，只发给发出消息的连接 |

```json
{
	"type": "supervisor_call_output",
	"callId": "call-1",
	"text": "示例文本",
	"truncated": true,
	"error": "示例错误信息"
}
```

### `supervisor_audit`

监督审计的一页。

| 项目 | 内容 |
| --- | --- |
| 字段 | `page`：SentinelSupervisorAuditPage |
| 发送时机 | 回复 `supervisor_audit` 时，只发给发出消息的连接 |

```json
{
	"type": "supervisor_audit",
	"page": {
		"items": [
			{
				"sessionId": "session-1",
				"sessionPath": "/home/operator/.sentinel/agent/sessions/01933f2c-8a6b-7c1d-9e2f-5b4a3c6d8e0f.jsonl",
				"sessionName": "示例文本",
				"projectId": "project-1",
				"projectName": "示例文本",
				"engineId": "engine-1",
				"taskId": "task-1",
				"mode": "observe",
				"delivery": "confirm",
				"strategy": "steady",
				"strategyCustomId": "strategy-custom-1",
				"strategyName": "示例文本",
				"strategyInstructions": "text",
				"strategyNote": "示例文本",
				"status": "waiting",
				"armedAt": 1763973000000,
				"startedAt": 1763973000000,
				"endedAt": 1763973000000,
				"updatedAt": 1763973000000,
				"episodeCount": 2,
				"callCount": 2,
				"phase": "text",
				"intent": "text",
				"progress": "advancing",
				"adviceCount": 2,
				"usage": {
					"input": 2,
					"output": 2,
					"total": 2
				},
				"lastError": "示例错误信息"
			}
		],
		"total": 2,
		"page": 1,
		"pageSize": 50,
		"stats": {
			"total": 2,
			"advancing": 2,
			"stalled": 2,
			"looping": 2,
			"stopped": 2,
			"pendingAdvice": 2
		}
	}
}
```

### `supervisor_detail`

一个监督片段的详情。

| 项目 | 内容 |
| --- | --- |
| 字段 | `detail`：SentinelSupervisorDetail |
| 发送时机 | 回复 `supervisor_detail` 时，只发给发出消息的连接 |

```json
{
	"type": "supervisor_detail",
	"detail": {
		"session": {
			"sessionId": "session-1",
			"sessionPath": "/home/operator/.sentinel/agent/sessions/01933f2c-8a6b-7c1d-9e2f-5b4a3c6d8e0f.jsonl",
			"sessionName": "示例文本",
			"projectId": "project-1",
			"projectName": "示例文本",
			"engineId": "engine-1",
			"taskId": "task-1",
			"mode": "observe",
			"delivery": "confirm",
			"strategy": "steady",
			"strategyCustomId": "strategy-custom-1",
			"strategyName": "示例文本",
			"strategyInstructions": "text",
			"strategies": [
				{
					"name": "示例文本",
					"instructions": "text",
					"strategy": "steady",
					"customStrategyId": "custom-strategy-1"
				}
			],
			"strategyNote": "示例文本",
			"status": "waiting",
			"armedAt": 1763973000000,
			"startedAt": 1763973000000,
			"endedAt": 1763973000000,
			"updatedAt": 1763973000000,
			"episodeCount": 2,
			"callCount": 2,
			"phase": "text",
			"intent": "text",
			"progress": "advancing",
			"adviceCount": 2,
			"usage": {
				"input": 2,
				"output": 2,
				"total": 2
			},
			"lastError": "示例错误信息"
		},
		"episodes": [
			{
				"id": "id-1",
				"sessionId": "session-1",
				"seq": 2,
				"at": 1763973000000,
				"trigger": "settled",
				"phase": "text",
				"intent": "text",
				"actions": [
					"text"
				],
				"outcomes": [
					"text"
				],
				"tested": [
					{
						"target": "text",
						"test": "text",
						"result": "text"
					}
				],
				"deadEnds": [
					"text"
				],
				"newEvidence": [
					"text"
				],
				"openQuestions": [
					"text"
				],
				"nextCandidates": [
					"2026-11-24T08:30:00.000Z"
				],
				"duplicateSignals": [
					"text"
				],
				"progress": "advancing",
				"confidence": 2,
				"advice": {
					"needed": true,
					"reason": "示例错误信息",
					"doNotRepeat": [
						"2026-11-24T08:30:00.000Z"
					],
					"nextActions": [
						"text"
					]
				},
				"model": "text",
				"usage": {
					"input": 2,
					"output": 2,
					"total": 2
				},
				"error": "示例错误信息",
				"durationMs": 1250
			}
		],
		"logs": [
			{
				"at": 1763973000000,
				"kind": "text",
				"text": "示例文本"
			}
		],
		"advice": [
			{
				"id": "id-1",
				"sessionId": "session-1",
				"episodeId": "episode-1",
				"at": 1763973000000,
				"delivery": "confirm",
				"status": "pending",
				"text": "示例文本",
				"sentAt": 1763973000000
			}
		]
	}
}
```

### `supervisor_config`

监督的全局配置。

| 项目 | 内容 |
| --- | --- |
| 字段 | `config`：SentinelSupervisorConfig |
| 发送时机 | 处理 `save_supervisor_config` 时广播 |

```json
{
	"type": "supervisor_config",
	"config": {
		"enabled": true,
		"batchToolCalls": 2,
		"duplicateThreshold": 2,
		"noProgressCalls": 2,
		"errorStreak": 2,
		"longToolCallMs": 1250,
		"timeoutMs": 1250,
		"redactSecrets": true,
		"engineTaskEpisodesPerHour": 60,
		"engineAnalysesPerHour": 6,
		"defaultStrategy": "steady",
		"defaultStrategies": [
			{
				"strategy": "steady",
				"customStrategyId": "custom-strategy-1"
			}
		],
		"customStrategies": [
			{
				"id": "id-1",
				"name": "示例文本",
				"base": "steady",
				"description": "nmap -sV -p 443 example.com",
				"instructions": "text",
				"createdAt": 1763973000000,
				"updatedAt": 1763973000000
			}
		],
		"defaultCustomStrategyId": "default-custom-strategy-1"
	}
}
```

### `supervisor_test_result`

监督模型连接测试的结果。

| 项目 | 内容 |
| --- | --- |
| 字段 | `result`：SentinelTestResult；`raw`（可选）：string |
| 发送时机 | 回复 `test_supervisor` 时，只发给发出消息的连接 |

```json
{
	"type": "supervisor_test_result",
	"result": {
		"ok": true,
		"message": "示例文本",
		"detail": "示例文本"
	},
	"raw": "text"
}
```

### `engine_supervision`

一个工程的监督视图发生变化。`view` 为 null 表示该工程没有开启监督。

| 项目 | 内容 |
| --- | --- |
| 字段 | `engineId`：string；`view`：SentinelEngineSupervisionView | null |
| 发送时机 | 处理 `engine_supervision_set`、`engine_supervision_advice_action` 时广播；跨任务观察器每次状态变化时广播 |

```json
{
	"type": "engine_supervision",
	"engineId": "engine-1",
	"view": {
		"engineId": "engine-1",
		"enabled": true,
		"mode": "intervene",
		"delivery": "auto",
		"strategies": [
			{
				"strategy": "steady",
				"customStrategyId": null
			}
		],
		"note": "示例文本",
		"status": "idle",
		"running": false,
		"lastAnalysisAt": 1763973000000,
		"analysisCount": 2,
		"usage": {
			"input": 2,
			"output": 2,
			"total": 2
		},
		"state": {
			"progress": "advancing",
			"summary": "示例文本",
			"findings": [
				"text"
			],
			"duplicateWork": [
				"text"
			],
			"nextActions": [
				"text"
			]
		},
		"advice": [
			{
				"id": "id-1",
				"engineId": "engine-1",
				"at": 1763973000000,
				"target": "task",
				"taskId": "task-1",
				"kind": "duplicate",
				"text": "示例文本",
				"status": "sent",
				"sentAt": 1763973000000
			}
		],
		"lastError": "示例错误信息",
		"budget": {
			"used": 2,
			"limit": 6
		},
		"model": {
			"entryId": "entry-1",
			"entryName": "示例文本",
			"modelId": "model-1",
			"followedMain": true
		}
	}
}
```

### `engine_supervision_list`

所有工程的监督视图。

| 项目 | 内容 |
| --- | --- |
| 字段 | `views`：SentinelEngineSupervisionView[] |
| 发送时机 | 连接建立时；回复 `engine_supervision_state` 时，只发给发出消息的连接 |

```json
{
	"type": "engine_supervision_list",
	"views": []
}
```
