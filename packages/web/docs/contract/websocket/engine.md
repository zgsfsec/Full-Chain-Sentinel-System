# 工程模式

工程模式是一个 Swarm 团队：一个协调者（只做组织工作的 Agent 会话，没有任何技术执行工具）加上若干具名成员。成员分执行者和验证者，各有自己持久的会话，在一块共享的、按序号排列的黑板上协作。协调者组建团队、发布公开分工、协调依赖并收尾；执行者提交候选成果，验证者独立复核。等待中的成员不发任何模型请求，被黑板上的 `@名字`、`@分组`、`@全体` 提及时才带着原会话被唤醒。每个执行者的每个分工另有一块成员私有小黑板（`local_board` 工具读写，隔离于全局大黑板：按成员+分工隔离、不广播、不唤醒成员、不参与资源锁与调度；工具与存储层仅该分工负责人可读写，其他成员不可通过工具或存储读取，本地子代理只读查看；`fork_from` 继承父快照的独立副本，同一成员的新分工空板会从该成员最近一块非空分工板复制独立副本，负责人转移时把来源分工板复制给新负责人）；状态保存在工程存储中，并在成员工作区生成只读镜像文件供上下文压缩或重启后查阅；操作员可用 `engine_local_board` 只读查看某位执行者的小黑板，除此之外它不改变 WebSocket 消息结构。注意：镜像文件位于成员工作区/项目目录，其跨成员不可读性仍受容器与项目文件系统权限约束，不构成文件系统级硬隔离。新建任务（无论工程还是蜂群）默认关闭独立验证者；创建时用 `verifiersEnabled` 选择，开启后才会添加验证者成员并复核，关闭后不能添加验证者成员、分工强制免复核，收尾不要求独立复核。

工程有运行、暂停、定时等状态。列表、状态和事件由工程管理器推送：`engine_update` 是状态变化，`engine_post`、`engine_commander_event` 和 `engine_member_event` 是增量事件，黑板全文和成员的原始执行记录按需拉取。

工程的数据模型是「工作对象 → 分工（事项） → 成果（结论或画像）」。对象是这项工程要处理的东西，分工挂在某个对象下或作为全局事项，成果在提交时确定类型。

工程分两类，由 `kind` 区分：`engagement` 是渗透测试工程（界面显示「工程」），绑定目标清单、指挥思路和必选的报告模板；`team` 是通用多 Agent 团队（界面显示「蜂群」），由任务说明 `brief` 驱动，没有目标清单和指挥思路，报告模板可选。蜂群没有模板时，结束时只保存最终结论（通过 `engine.report` 与各版本报告读取），不归档到报告中心。

Swarm 工程与蜂群（`engagement` 与 `team`）的协调者都有一个只属于协调者的持久 Goal，保存在 `engine.goal`，成员看不到 Goal，仍只接收自包含的分工。协调者启动后先用 `swarm_goal_set` 从目标清单与指挥思路（`engagement`）或任务说明（`team`）提炼唯一目标与逐条验收标准（不能重复设定或覆盖），推进中用 `swarm_goal_progress` 记录已完成、待办与阻塞。全部验收标准有原始证据后用 `swarm_goal_complete` 按原顺序逐条给出判定与证据，Goal 变为 `completed`；确实无法推进时用 `swarm_goal_blocked` 上报原因与证据，Goal 变为 `blocked`。协调者收尾门槛：未设定 Goal 或 Goal 仍为 `active` 时，`swarm_finish` 会被拒绝；Goal 已达成或已上报阻塞后才能收尾。团队静默且 Goal 仍为 `active` 时，系统会自动发起续跑轮次（`roundsUsed` 加 1），上限复用工程的 `limits.roundLimit`；达到上限或连续 3 轮没有任何新进展（没有新消息、成果、复核或分工变化）时，暂停等待操作员，`goal.pauseReason` 记录 `limit`（轮数上限）或 `no-progress`（空转熔断）。操作员继续时清除 `pauseReason` 与连续空转计数；上次是自动暂停时重置自动续跑轮次，手动暂停保留已用轮数。旧版工程没有 Goal，`goal` 恒为 `null`。

工程或蜂群可以在创建时通过 `capabilities.hives` 开启多蜂巢分区（默认关）：协调者仍只有一个，由它决定是否把任务拆进不同蜂巢，并用 `swarm_hive_create` 新建蜂巢（每个蜂巢有名称、句柄和可选说明，最多 64 个，句柄与名称在全工程内不能重复）。开启后每个蜂巢的信息彼此隔离：成员绑定所属蜂巢（协调者不属于任何蜂巢、可服务所有蜂巢），只读写本巢的黑板、对象、分工、成果和复核，看不到别巢也看不到 Goal；协调者可以跨巢读写，`swarm_read_board` 不指定蜂巢时返回各巢摘要总览（只含工程级消息），指定蜂巢时返回该巢完整看板；工程级消息（`hiveId` 为 `null`）只通知协调者，`@全体` 也只覆盖本巢成员与协调者。项目级资产、漏洞、凭据和授权仍然共享；资源锁虽然记录所在蜂巢，但互斥范围仍是整个工程。开启后 Goal 按蜂巢独立保存（`engine.goal` 恒为 `null`，每巢 Goal 在 `hives[].goal`），自动续跑轮次、连续空转熔断和暂停原因也按蜂巢分别计算，一次静默检查只启动一个蜂巢的续跑轮次；Goal 工具与看板工具都接受 `hive` 参数（恰好只有一个蜂巢时可省略，多蜂巢时必须指定）。每个蜂巢收尾前要由协调者调用 `swarm_hive_close` 结案：该巢 Goal 已达成或已阻塞、分工全部结案、需复核的分工有独立的通过记录、没有仍在工作的成员；结案后的蜂巢拒绝一切写入。全部蜂巢结案后 `swarm_finish` 才能收尾。未开启时保持单黑板行为。

旧版指挥官架构的工程（`architecture` 为 `legacy`）只作只读历史保留：可以看总报告、旧任务记录和事件，可以删除；除删除外的每个修改消息都被拒绝，文案是 `旧版指挥官工程为只读历史记录，不能修改或继续运行，请新建 Swarm 工程`。下文各消息的失败文案里不再重复这一条。

| 项目 | 说明 |
| --- | --- |
| 上行消息 | 32 种 |
| 下行消息 | 12 种 |
| 处理代码 | `packages/web/src/server.ts` 第 5038–5040、5041–5071、5072–5099、5100–5107、5108–5115、5116–5129、5130–5137、5138–5145、5146–5153、5154–5161、5162–5169、5170–5177、5178–5186、5187–5195、5196–5204、5205–5215、5216–5218、5219–5228、5229–5231、5232–5240、5241–5249、5250–5255、5256–5258、5259–5266、5267–5274、5275–5283、5284–5292、5293–5302、5303–5311、5312–5320、5321–5330、5331–5341行 |

字段形状以 `packages/web/src/protocol.ts` 为准（浏览器视角在 `packages/web/webui/src/types.ts`）。通用约定见 [README](README.md)。「字段」一行给出字段名、类型和类型定义里的注释。

## 上行消息（浏览器 → 服务端）

### `list_engines`

取工程列表。

| 项目 | 内容 |
| --- | --- |
| 字段 | 无 |
| 回复请求方 | `engines` |
| 广播 | 无 |
| 失败文案 | 无 |

处理的结果通过 `engines` 回给发出消息的连接。

```json
{
	"type": "list_engines"
}
```

### `engine_create`

新建一个工程或蜂群（新建的都是 Swarm 架构），由 `input.kind` 区分：省略或 `engagement` 是工程，`team` 是蜂群。

工程（`engagement`）绑定目标清单、指挥思路和必选的报告模板：每份总报告都按一个模板撰写，没有「不用模板」的取值，也没有默认模板：`input.reportTemplateId` 必填，指定总报告所用的模板，可以是 `/api/reports/templates` 里的 Markdown 模板，也可以是 `/api/reports/html-templates` 里的 HTML 模板。模板属于哪一类，总报告就是哪一类：Markdown 文档，或由 HTML 模板排版的网页。工程创建时把这份模板冻结在自己身上。不传 `reportTemplateId` 回 `请选择报告类型和模板`。名称、目标和指挥思路也有校验：名称为空回 `工程名称不能为空`，目标为空回 `目标列表不能为空（一行一个目标，可带备注）`，指挥思路为空回 `请至少选择一个指挥思路`。

蜂群（`team`）是通用多 Agent 团队：`input.brief` 是任务说明，必填，为空回 `请填写任务说明`；名称为空回 `请填写蜂群名称`。蜂群不读取 `targets` 和 `doctrines`（传了也忽略，保存为空数组）。`input.reportTemplateId` 可选：传了就按该模板归档总报告，不传则结束时只保存最终结论，不归档到报告中心。

`input.capabilities` 是创建时选的工具能力：这个工程的成员会话可以挂载安卓工具集、iOS 工具集、凭据工具，执行者还可使用私有小黑板（`localBoard`），以及是否开启多蜂巢分区（`hives`）。安卓、iOS、凭据、多蜂巢分区省略时按关处理；`localBoard` 省略时由创建时的环境变量 `SENTINEL_SWARM_LOCAL_BOARD` 决定（`0`、`false`、`off` 为关，其余取值或未设置按开），创建后随工程保存、不再受环境变量影响。成员会话自己不能切换这些开关，只有普通对话里的开关可以（`localBoard`、`hives` 固定于工程创建时）。所有值必须是布尔值，否则回 `工程能力开关格式错误`。

`input.gateMode` 是这个工程里成员的命令门，省略按 `auto`，四个取值的含义见 `engine_set_gate_mode`。

`input.presetIds` 是预设 Agent 白名单，空数组表示不限制；`input.presetOptional` 为 `false` 时协调者添加每个成员都必须指定白名单里的一个预设。

`input.verifiersEnabled` 控制本次运行是否启用独立验证者：省略时为关闭（新建任务默认关闭）；`true` 为开启，`false` 为关闭，关闭后不能添加 `role='verifier'` 成员，所有分工强制免复核且不绑定验证者，收尾不要求独立复核（含 `oss-1day-repro` 的独立复核门槛）。创建后固定不变。不是布尔值回 `验证者开关格式错误`。

`input.schedule` 和 `input.manualStart` 都不传（或 `manualStart` 为 `false`）表示立即启动：先检查运行环境，通过后写入工程、启动协调者。协调者模型没有配置，或者启动过程中的其它错误，会让工程停在 `paused`，`pauseNote` 是「启动失败：原因」，原因同时作为 `error` 回给请求方。传了 `schedule` 表示定时启动，创建时不检查环境，到点启动时再检查，计划规则见 `engine_set_schedule`。`input.manualStart` 为 `true` 表示手动启动：创建时不检查环境、不启动协调者，工程保存为 `paused`、`startedAt` 为 `null`、`schedule` 为 `null`，`pauseNote` 是「已保存，等待手动启动」；之后用 `engine_resume` 启动（启动前才检查环境）。`manualStart` 不是布尔值回 `手动启动开关格式错误`；与 `schedule` 同时设置回 `不能同时设置定时计划和手动启动`。

拆分成多个任务时用 `engine_group_create` 一次创建任务组。

| 项目 | 内容 |
| --- | --- |
| 字段 | `input`：SentinelEngineCreateInput |
| 回复请求方 | `error` |
| 广播 | `environment`、`engines`、`engine_update`、`sessions` |
| 失败文案 | `未配置配置目录，无法使用工程模式`、`请先创建或选择一个项目，工程属于项目`、`环境检查未通过`、`Docker 环境不可用（{detail}）。请在「设置 → 环境」中修复后复检。`、`工程能力开关格式错误`、`验证者开关格式错误`、`手动启动开关格式错误`、`不能同时设置定时计划和手动启动`、`工程名称不能为空`、`请填写蜂群名称`、`请填写任务说明`、`目标列表不能为空（一行一个目标，可带备注）`、`请至少选择一个指挥思路`、`未配置守门模型：请在 设置 → 模型 给「守门模型」选一条模型（或让它跟随主模型）后再选「AI 裁判」`、`请选择报告类型和模板`、`报告模板不存在或已删除，请重新选择。`、`定时计划无效`、`计划时区无效，请重新打开页面后再试`、`开始时间必须晚于当前时间`、`暂停时间和恢复时间必须同时填写，或同时留空`、`暂停时间必须晚于开始时间`、`恢复时间必须晚于暂停时间`、`最晚停止时间必须晚于最后一次计划动作`、`协调者模型未配置：请先在「设置 → 模型 → 工程角色分配」给「协调者」选择模型（或让它跟随主模型）` |

这条消息没有成功时的直接回复。环境检查失败时广播 `environment`；工程写入后广播 `engine_update`，创建流程结束时广播 `engines`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "engine_create",
	"input": {
		"kind": "team",
		"brief": "示例文本",
		"name": "示例文本",
		"presetIds": [
			"preset-1"
		],
		"presetOptional": false,
		"verifiersEnabled": false,
		"limits": {
			"concurrency": 2,
			"roundLimit": 3,
			"tokenLimit": 3,
			"timeLimitMin": 3,
			"maxRetries": 100
		},
		"gateMode": "ai",
		"capabilities": {
			"droid": false,
			"ios": false,
			"credentials": true,
			"localBoard": false,
			"hives": false
		},
		"manualStart": false,
		"schedule": {
			"timezone": "text",
			"startAt": 1763973000000,
			"pauseAt": 1763973000000,
			"resumeAt": 1763973000000,
			"deadlineAt": 1763973000000,
			"repeatDaily": false
		}
	}
}
```

### `engine_group_create`

一次创建一个任务组，并把拆出来的多个任务按顺序放进队列。组内的任务一开始都是 `queued`（尚未启动，`startedAt` 为 `null`），任务组按 `concurrency` 并发上限自动调度：只有 `running` 和 `paused` 的任务占名额，`queued` 不占；名额空出时按组内顺序（`groupSeq`）启动下一个。已暂停（`paused`）的任务也继续占名额，直到它被继续、终止或重新完成。

- `name` 是任务组名称，去掉首尾空白后必填，为空回 `任务组名称不能为空`。
- `inputs` 至少 2 个，否则回 `任务组至少需要 2 个任务`；每个输入沿用 `engine_create` 的全部校验规则，任务的 `kind` 必须一致（否则回 `任务组内任务的类型必须一致`）。任务组内任务不接受单独的启动方式：任何一个输入带了 `schedule` 或 `manualStart` 都回 `任务组内任务不能单独设置启动方式`。
- `concurrency` 是并发上限，必须是 1 到 `inputs.length` 之间的整数，否则回 `任务组并发上限超出范围`。
- `start` 省略或为 `"now"` 时立即开始调度：先检查运行环境（与 `engine_create` 相同，检查失败回 `error` 并广播 `environment`，不创建任何记录），通过后在一个事务里写入任务组和全部任务；任务组状态为 `active`、`startedAt` 为当前时间。`start` 为 `"manual"` 时不检查环境、不创建任务运行，任务组保存为 `paused`、`startedAt` 为 `null`、`pauseNote` 为「已保存，等待手动启动」，之后用 `engine_group_resume` 启动。
- 创建成功本身不会立即把成员改成 `running`：调度在后台进行，启动前环境检查失败时任务组变为 `paused`，`pauseNote` 为「启动前环境检查失败：原因」，队列和任务保持 `queued` 不变。单个任务启动失败时，该任务的 `status` 变为 `paused`、`startedAt` 回到 `null`、`pauseNote` 为「启动失败：原因」，继续占名额；任务组同时变为 `paused`，`pauseNote` 为「任务「任务名」启动失败：原因」，不启动新的排队任务。

| 项目 | 内容 |
| --- | --- |
| 字段 | `name`：string；`concurrency`：number；`inputs`：SentinelEngineCreateInput[]；`start`：`"now" \| "manual"`（可选） |
| 回复请求方 | `error` |
| 广播 | `environment`、`engines`、`engine_group_update`、`engine_update`、`sessions` |
| 失败文案 | `未配置配置目录，无法使用工程模式`、`请先创建或选择一个项目，工程属于项目`、`环境检查未通过`、`Docker 环境不可用（{detail}）。请在「设置 → 环境」中修复后复检。`、`任务组名称不能为空`、`任务组至少需要 2 个任务`、`任务组内任务不能单独设置启动方式`、`任务组内任务的类型必须一致`、`任务组并发上限超出范围`、`工程能力开关格式错误`、`验证者开关格式错误`、`工程名称不能为空`、`请填写蜂群名称`、`请填写任务说明`、`目标列表不能为空（一行一个目标，可带备注）`、`请至少选择一个指挥思路`、`未配置守门模型：请在 设置 → 模型 给「守门模型」选一条模型（或让它跟随主模型）后再选「AI 裁判」`、`请选择报告类型和模板`、`报告模板不存在或已删除，请重新选择。` |

这条消息没有成功时的直接回复。创建成功后广播 `engine_group_update` 与 `engines`；后续调度启动或成员状态变化时按变化广播 `engine_update` 与 `sessions`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "engine_group_create",
	"name": "示例文本",
	"concurrency": 2,
	"inputs": [
		{
			"kind": "team",
			"brief": "示例文本",
			"name": "示例文本 1",
			"presetIds": [
				"preset-1"
			],
			"presetOptional": false,
			"verifiersEnabled": false,
			"limits": {
				"concurrency": 2,
				"roundLimit": 3,
				"tokenLimit": 3,
				"timeLimitMin": 3,
				"maxRetries": 100
			},
			"gateMode": "ai",
			"capabilities": {
				"droid": false,
				"ios": false,
				"credentials": true,
				"localBoard": false,
				"hives": false
			}
		},
		{
			"kind": "team",
			"brief": "示例文本",
			"name": "示例文本 2",
			"presetIds": [
				"preset-1"
			],
			"presetOptional": false,
			"verifiersEnabled": false,
			"limits": {
				"concurrency": 2,
				"roundLimit": 3,
				"tokenLimit": 3,
				"timeLimitMin": 3,
				"maxRetries": 100
			},
			"gateMode": "ai",
			"capabilities": {
				"droid": false,
				"ios": false,
				"credentials": true,
				"localBoard": false,
				"hives": false
			}
		}
	],
	"start": "now"
}
```

### `engine_group_set_concurrency`

调整任务组的并发上限。只对 `active` 或 `paused` 的任务组有效；`completed` 或 `stopped` 的任务组回 `已完成或已终止的任务组不能调整并发上限`。`concurrency` 必须是 1 到组内任务数之间的整数，否则回 `任务组并发上限超出范围`；与当前值相同则不做任何事。

调高不会终止已有任务，只会触发一次补位，按组内顺序启动排队任务直到占名额达到新上限；调低也不会终止已有任务，只是不再启动新的排队任务，直到占名额降到新上限以下。运行中与已暂停的任务都算占名额。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string；`concurrency`：number |
| 回复请求方 | `error` |
| 广播 | `engines`、`engine_group_update`、`engine_update`、`sessions` |
| 失败文案 | `未配置配置目录，无法使用工程模式`、`任务组不存在`、`已完成或已终止的任务组不能调整并发上限`、`任务组并发上限超出范围` |

这条消息没有成功时的直接回复。有效变更后广播 `engine_group_update` 与 `engines`，补位启动成员时还会广播 `engine_update` 与 `sessions`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "engine_group_set_concurrency",
	"id": "group-1",
	"concurrency": 2
}
```

### `engine_group_pause`

只暂停任务组的调度，不停止正在运行的任务：已经在运行或已暂停的成员保持原状并继续占名额，排队中的任务不会启动。只有 `active` 的任务组可以暂停；其他状态回 `只有调度中的任务组才能暂停调度`。暂停后 `pauseNote` 为「操作员暂停调度」。之后用 `engine_group_resume` 继续调度；暂停期间成员自然结束，全部成员都结束时任务组也会自动变为 `completed`。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string |
| 回复请求方 | `error` |
| 广播 | `engines`、`engine_group_update` |
| 失败文案 | `未配置配置目录，无法使用工程模式`、`任务组不存在`、`只有调度中的任务组才能暂停调度` |

这条消息没有成功时的直接回复。暂停后广播 `engine_group_update` 与 `engines`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "engine_group_pause",
	"id": "group-1"
}
```

### `engine_group_resume`

启动一个手动保存、尚未启动的任务组，或恢复一个暂停调度的任务组。`stopped` 回 `任务组已终止，不能继续`，`completed` 回 `任务组已结束，不能继续`，已经 `active` 时直接返回（不重复触发调度）。首次启动会记录 `startedAt`；恢复时清除 `pauseNote` 与 `endedAt`，状态回到 `active`，然后立刻按组内顺序补位启动排队任务。

恢复前先检查运行环境；检查失败时回 `error`（与 `engine_resume` 相同，不改变任务组状态）。检查通过后 `running` 与 `paused` 成员继续占名额，空位按顺序启动排队任务。暂停期间全部成员已结束时，恢复会先把任务组标记为 `completed`，不再启动任何任务。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string |
| 回复请求方 | `error` |
| 广播 | `engines`、`engine_group_update`、`engine_update`、`sessions` |
| 失败文案 | `未配置配置目录，无法使用工程模式`、`环境检查未通过`、`Docker 环境不可用（{detail}）。请在「设置 → 环境」中修复后复检。`、`任务组不存在`、`任务组已终止，不能继续`、`任务组已结束，不能继续` |

这条消息没有成功时的直接回复。恢复后广播 `engine_group_update` 与 `engines`，补位启动成员时还会广播 `engine_update` 与 `sessions`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "engine_group_resume",
	"id": "group-1"
}
```

### `engine_group_stop`

终止整个任务组：先把任务组本身标记为 `stopped`（`pauseNote` 为「操作员终止任务组」，记录 `endedAt`），再终止所有 `running` 与 `paused` 成员，并把 `queued` 成员直接标记为 `stopped`（`pauseNote` 为「任务组已终止，任务未启动」）。终止后任务组不能恢复，也不能再调整并发上限；`completed` 或 `stopped` 的任务组回 `已完成或已终止的任务组不能终止`。任务组内成员也可以按单任务规则单独终止，但整组终止请用这条消息。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string |
| 回复请求方 | `error` |
| 广播 | `engines`、`engine_group_update`、`engine_update`、`sessions` |
| 失败文案 | `未配置配置目录，无法使用工程模式`、`任务组不存在`、`已完成或已终止的任务组不能终止` |

这条消息没有成功时的直接回复。终止后广播 `engine_group_update`、`engine_update` 与 `engines`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "engine_group_stop",
	"id": "group-1"
}
```

### `engine_group_delete`

删除一个已结束的任务组，以及组内全部任务（成员、黑板消息、分工、成果、复核记录与报告版本一并删除）。只允许删除 `completed` 或 `stopped` 的任务组，否则回 `只有已终止或已完成的任务组才能删除`。删除后任务组从列表消失，相关任务也不能再单独访问。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string |
| 回复请求方 | `error` |
| 广播 | `engines` |
| 失败文案 | `未配置配置目录，无法使用工程模式`、`任务组不存在`、`只有已终止或已完成的任务组才能删除` |

这条消息没有成功时的直接回复。同时向所有控制台广播 `engines`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "engine_group_delete",
	"id": "group-1"
}
```

### `engine_group_start_members`

在任务组里启动勾选中的排队中任务。`ids` 必须非空且每个 id 都属于该任务组：为空回 `请选择要操作的任务`，任一 id 不属于该任务组回 `选中的任务不属于该任务组`。任务组已终止回 `任务组已终止，不能继续`，已结束回 `任务组已结束，不能继续`，尚未启动（`paused` 且 `startedAt` 为 `null`）回 `任务组尚未启动，请先启动任务组`；勾选的任务里没有 `queued` 成员回 `选中的任务中没有排队中的任务`。

可用空位按 `running + paused` 占用的名额计算：没有空位时直接返回、不报错，任务保持 `queued`。有空位时按组内顺序只启动勾选中的排队任务，超出空位的其余任务保持 `queued`。启动前检查运行环境（与 `engine_group_resume` 相同）；检查失败时任务组变为 `paused`，`pauseNote` 为「启动前环境检查失败：原因」，并把同一句话作为 `error` 返回。任务组处于暂停调度时同样允许手动启动；手动启动不会改变任务组自身的调度状态，其他排队任务仍不会自动调度。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string；`ids`：string[] |
| 回复请求方 | `error` |
| 广播 | `engines`、`engine_group_update`、`engine_update`、`sessions` |
| 失败文案 | `未配置配置目录，无法使用工程模式`、`任务组不存在`、`请选择要操作的任务`、`选中的任务不属于该任务组`、`任务组已终止，不能继续`、`任务组已结束，不能继续`、`任务组尚未启动，请先启动任务组`、`选中的任务中没有排队中的任务`、`启动前环境检查失败：{error}` |

这条消息没有成功时的直接回复。成功后广播 `engines`，启动成员时还会广播 `engine_update` 与 `sessions`，环境检查失败暂停任务组时广播 `engine_group_update`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "engine_group_start_members",
	"id": "group-1",
	"ids": [
		"id-1"
	]
}
```

### `engine_group_resume_members`

继续任务组里勾选中的已暂停任务。`ids` 必须非空且每个 id 都属于该任务组：为空回 `请选择要操作的任务`，任一 id 不属于该任务组回 `选中的任务不属于该任务组`。任务组已终止回 `任务组已终止，不能继续`，已结束回 `任务组已结束，不能继续`，尚未启动回 `任务组尚未启动，请先启动任务组`；勾选的任务里没有 `paused` 成员回 `选中的任务中没有已暂停的任务`。

只对勾选中的 `paused` 成员调用单任务继续逻辑；任务组处于暂停调度时同样允许，任务组自身的调度状态与 `pauseNote` 不变。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string；`ids`：string[] |
| 回复请求方 | `error` |
| 广播 | `engines`、`engine_update`、`sessions` |
| 失败文案 | `未配置配置目录，无法使用工程模式`、`任务组不存在`、`请选择要操作的任务`、`选中的任务不属于该任务组`、`任务组已终止，不能继续`、`任务组已结束，不能继续`、`任务组尚未启动，请先启动任务组`、`选中的任务中没有已暂停的任务`、`工程不存在`、`只有已暂停的工程或已终止的蜂群才能继续`、`工程还没有报告模板：请先选择报告类型和模板` |

这条消息没有成功时的直接回复。成功后广播 `engines`，恢复成员时还会广播 `engine_update` 与 `sessions`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "engine_group_resume_members",
	"id": "group-1",
	"ids": [
		"id-1"
	]
}
```

### `engine_group_pause_members`

暂停任务组里勾选中的运行中任务（批量「暂停」，不是终止）。`ids` 必须非空且每个 id 都属于该任务组：为空回 `请选择要操作的任务`，任一 id 不属于该任务组回 `选中的任务不属于该任务组`；勾选的任务里没有 `running` 成员回 `选中的任务中没有运行中的任务`。只对勾选中的 `running` 成员调用单任务暂停，变成 `paused` 并保留并发名额，之后可以继续。暂停不会改变任务组自身的调度状态与 `pauseNote`；任务组处于暂停调度时也可以暂停其中的运行中任务。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string；`ids`：string[] |
| 回复请求方 | `error` |
| 广播 | `engines`、`engine_update`、`sessions` |
| 失败文案 | `未配置配置目录，无法使用工程模式`、`任务组不存在`、`请选择要操作的任务`、`选中的任务不属于该任务组`、`选中的任务中没有运行中的任务`、`工程不存在`、`只有运行中的工程才能暂停` |

这条消息没有成功时的直接回复。暂停后广播 `engines`、`engine_update` 与 `sessions`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "engine_group_pause_members",
	"id": "group-1",
	"ids": [
		"id-1"
	]
}
```

### `engine_group_abort_members`

终止任务组里勾选中的未结束任务（批量「终止」，不是暂停）。`ids` 必须非空且每个 id 都属于该任务组：为空回 `请选择要操作的任务`，任一 id 不属于该任务组回 `选中的任务不属于该任务组`。任务组已终止回 `任务组已终止，不能终止任务`，已结束回 `任务组已结束，不能终止任务`；勾选的任务里没有未结束（`queued`、`running`、`paused`）成员回 `选中的任务中没有可终止的任务`。

对勾选中的未结束成员逐个调用单任务终止：`queued` 成员变成 `stopped`（`pauseNote` 为「操作员取消排队」），`running` 或 `paused` 成员停止成员与协调者并变成 `stopped`（`pauseNote` 为「操作员终止」）。终止后的任务不能继续（`engine_resume` 回 `任务组内已终止的任务不能单独继续`），也不能再向协调者追加消息。`running` 或 `paused` 成员释放占用的并发名额，任务组处于调度中时立即按组内顺序补入后续排队任务；任务组自身的调度状态与 `pauseNote` 不变，全部成员都结束时任务组变为 `completed`。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string；`ids`：string[] |
| 回复请求方 | `error` |
| 广播 | `engines`、`engine_group_update`、`engine_update`、`sessions` |
| 失败文案 | `未配置配置目录，无法使用工程模式`、`任务组不存在`、`请选择要操作的任务`、`选中的任务不属于该任务组`、`任务组已终止，不能终止任务`、`任务组已结束，不能终止任务`、`选中的任务中没有可终止的任务`、`工程不存在` |

这条消息没有成功时的直接回复。终止后广播 `engines`，成员结束释放名额时按变化广播 `engine_update`、`sessions`，全部成员结束导致任务组变为 `completed` 时广播 `engine_group_update`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "engine_group_abort_members",
	"id": "group-1",
	"ids": [
		"id-1"
	]
}
```

### `engine_set_gate_mode`

设置一个工程的命令门模式，也就是成员的命令执行前过什么：`auto` 直接执行，`ai` 每条命令先由守门模型判定，`rule-block` 只有命中危险命令规则的命令被拦截，`rule-ai` 只有命中的命令交给守门模型判定。规则本身在 [command-rules.md](command-rules.md)。

工程不等人工，所以没有「询问操作员」的取值。两种规则取值下，没命中任何启用中规则的命令都直接执行；`rule-block` 的命中和 `rule-ai` 下守门模型未配置或判定失败的命中都按拦截处理，成员收到：「您的操作触发风险控制：命令命中规则「{title}」（{level}），未执行。原因：{reason}。工程成员不等待人工审批，这条命令按拦截处理；确需执行时向操作员说明。」选 `rule-block` 或 `rule-ai` 不要求已配置守门模型。旧工程里保存的 `rule` 读成 `rule-ai`。

成员会话在创建时取当时的命令门，所以有成员正在执行时不能改。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string；`gateMode`：SentinelEngineGateMode |
| 回复请求方 | `error` |
| 广播 | `engines`、`engine_update`、`sessions` |
| 失败文案 | `未配置配置目录，无法使用工程模式`、`工程不存在`、`有成员正在执行，请先暂停工程并等成员停止后再修改`、`未配置守门模型：请在 设置 → 模型 给「守门模型」选一条模型（或让它跟随主模型）后再选「AI 裁判」` |

这条消息没有成功时的直接回复。同时向所有控制台广播 `engines`。

```json
{
	"type": "engine_set_gate_mode",
	"id": "id-1",
	"gateMode": "ai"
}
```

### `engine_set_presets`

设置一个工程的协调者可以给成员使用的预设 Agent。空数组表示不限制，可以用任何启用中的预设。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string；`presetIds`：string[] |
| 回复请求方 | `error` |
| 广播 | `engines`、`engine_update`、`sessions` |
| 失败文案 | `未配置配置目录，无法使用工程模式`、`工程不存在` |

这条消息没有成功时的直接回复。同时向所有控制台广播 `engines`。

```json
{
	"type": "engine_set_presets",
	"id": "id-1",
	"presetIds": [
		"preset-1"
	]
}
```

### `engine_set_preset_optional`

设置协调者添加成员时是否必须指定预设 Agent。`false` 表示必须指定，而且只能指定白名单里的；添加时没有指定的会被拒绝，并附上可选的预设清单。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string；`optional`：boolean |
| 回复请求方 | `error` |
| 广播 | `engines`、`engine_update`、`sessions` |
| 失败文案 | `未配置配置目录，无法使用工程模式`、`工程不存在` |

这条消息没有成功时的直接回复。同时向所有控制台广播 `engines`。

```json
{
	"type": "engine_set_preset_optional",
	"id": "id-1",
	"optional": true
}
```

### `engine_set_report_template`

更换工程总报告所用的模板。模板属于哪一类，总报告就是哪一类：换成 Markdown 模板，总报告是一份 Markdown 文档；换成 HTML 模板，总报告是由它排版的网页，它要求的章节和由 Agent 上报的字段会写进协调者的指令。

- 只有 `scheduled` 和 `paused` 的工程可以更换。协调者在会话启动时读取模板：未启动的工程在计划到点启动时用新模板，已暂停的工程在 `engine_resume` 时用新模板。
- `running` 的工程不能更换：它的协调者已经拿着启动时的模板。`completed` 和 `stopped` 的工程也不能：总报告已经写完。
- `templateId` 是两类模板里的任何一个。早于模板必填的工程没有模板（`reportTemplate` 为 `null`），启动或继续之前要先在这里选一个。蜂群可以没有模板（结束时只保存最终结论）；给蜂群设置模板后，结束时按模板归档总报告。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string；`templateId`：string |
| 回复请求方 | `error` |
| 广播 | `engines`、`engine_update`、`sessions` |
| 失败文案 | `未配置配置目录，无法使用工程模式`、`工程不存在`、`运行中或已结束的工程不能更换报告模板`、`报告模板不存在或已删除，请重新选择。` |

这条消息没有成功时的直接回复。成功时向所有控制台广播 `engine_update` 和 `engines`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "engine_set_report_template",
	"id": "id-1",
	"templateId": "id-1"
}
```

### `engine_pause`

暂停一个工程。

- 正在执行的成员停下，状态是等待，原因是暂停；他们这一轮没处理完的黑板通知原样放回，等 `engine_resume` 时接着处理。
- 协调者当前这一轮也停下。黑板、成员会话和待处理通知都保留。
- 生效中的定时计划同时停用，结束原因是 `manual`。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string |
| 回复请求方 | 无 |
| 广播 | 无 |
| 失败文案 | `工程不存在`、`只有运行中的工程才能暂停` |

这条消息没有成功时的直接回复。

```json
{
	"type": "engine_pause",
	"id": "id-1"
}
```

### `engine_resume`

继续一个已暂停的工程，或一个已终止的蜂群。

- 协调者重新启动，拿到当前团队成员、分工和复核进度的清单，并处理它暂停期间积压的黑板通知。
- 被暂停打断的成员每人收到一条系统消息，要求从中断处继续自己的分工。中断来自服务重启时，消息里还会列出中断前没有确认完成的写操作（`bash`、`write`、`edit` 等），要求先核对证据再决定是否重试。
- 因模型错误或额度耗尽而停在等待态的成员解除错误状态，积压的通知可以再试一次。
- 蜂群有进行中的 Goal 时，恢复会清除 `pauseReason` 与连续空转计数 `noProgressStreak`；上次是自动暂停（`pauseReason` 为 `limit` 或 `no-progress`）时重置自动续跑轮次 `roundsUsed`，手动暂停保留已用轮数。
- 协调者启动失败时（例如没有配置协调者模型），工程回到 `paused`，`pauseNote` 是「继续失败：原因」；原因同时作为 `error` 回给请求方。
- 工程（不是蜂群）还没有模板（早于模板必填的工程，`reportTemplate` 为 `null`）时什么都不做，直接回 `工程还没有报告模板：请先选择报告类型和模板`：先用 `engine_set_report_template` 选一个。蜂群没有模板也能继续。
- 生效中的定时计划同时停用，结束原因是 `manual`。
- 手动保存尚未启动的工程（`engine_create` 传了 `manualStart: true`，状态为 `paused`、`startedAt` 为 `null`、`schedule` 为 `null`）也通过这条消息首次启动：环境检查通过后清除 `pauseNote`、记录 `startedAt`，协调者按初始启动开始。
- 已终止（`stopped`）的蜂群（`kind` 为 `team`）也可以用这条消息继续：保留原有成员、分工、成果、报告和协调者会话，清除 `pauseNote` 与 `endedAt`，状态回到 `running`；终止时作废的待处理通知不会恢复，等待中的成员从 `stopped` 状态解除，协调者恢复后重新检查黑板与未结案分工并继续推进。已终止的非蜂群工程不能继续。

- 任务组内的任务：`queued` 的不能单独继续，回 `任务正在任务组排队，达到并发上限后会自动启动`；`stopped` 的不能单独继续，回 `任务组内已终止的任务不能单独继续`；所属任务组已终止或已结束时分别回 `任务组已终止，不能继续任务`、`任务组已结束，不能继续任务`。`paused` 的组内任务可以在任务组仍处于 `active` 或 `paused` 时单独继续，继续后仍占名额。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string |
| 回复请求方 | `error` |
| 广播 | 无 |
| 失败文案 | `环境检查未通过`、`Docker 环境不可用（{detail}）。请在「设置 → 环境」中修复后复检。`、`工程不存在`、`只有已暂停的工程或已终止的蜂群才能继续`、`工程还没有报告模板：请先选择报告类型和模板`、`协调者模型未配置：请先在「设置 → 模型 → 工程角色分配」给「协调者」选择模型（或让它跟随主模型）`、`任务正在任务组排队，达到并发上限后会自动启动`、`任务组内已终止的任务不能单独继续`、`任务组已终止，不能继续任务`、`任务组已结束，不能继续任务` |

这条消息没有成功时的直接回复。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "engine_resume",
	"id": "id-1"
}
```

### `engine_abort`

终止一个工程。若工程已完成，仅取消仍在进行的协调者对话，保留完成态及历史报告；后续仍可发送新消息。已经终止的工程不做任何事。

终止时正在执行的成员停下，所有待处理的黑板通知作废，`pauseNote` 是「操作员终止」。生效中的定时计划同时停用。已终止的蜂群可以用 `engine_resume` 继续，保留原有成员、分工、成果、报告和协调者会话；已终止的非蜂群工程保持终止态。任务组内的排队任务（`status` 为 `queued`）调用这条消息只会取消排队：任务变为 `stopped`，`pauseNote` 为「操作员取消排队」，不影响正在运行的任务，并触发任务组补位或完成判定；要一次终止整个任务组用 `engine_group_stop`。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string |
| 回复请求方 | 无 |
| 广播 | 无 |
| 失败文案 | `工程不存在` |

这条消息没有成功时的直接回复。

```json
{
	"type": "engine_abort",
	"id": "id-1"
}
```

### `engine_set_schedule`

为一个工程设置定时计划。只有还没启动的计划工程可以修改；已经启动的要先停用计划。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string；`schedule`：SentinelEngineScheduleInput |
| 回复请求方 | `error` |
| 广播 | `engines`、`engine_update`、`sessions` |
| 失败文案 | `工程不存在`、`只有尚未启动的计划工程才能修改计划；运行中的工程请先停用计划`、`定时计划无效`、`计划时区无效，请重新打开页面后再试`、`开始时间必须晚于当前时间`、`暂停时间和恢复时间必须同时填写，或同时留空`、`暂停时间必须晚于开始时间`、`恢复时间必须晚于暂停时间`、`最晚停止时间必须晚于最后一次计划动作` |

这条消息没有成功时的直接回复。同时向所有控制台广播 `engines`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "engine_set_schedule",
	"id": "id-1",
	"schedule": {
		"timezone": "text",
		"startAt": 1763973000000,
		"pauseAt": 1763973000000,
		"resumeAt": 1763973000000,
		"deadlineAt": 1763973000000,
		"repeatDaily": false
	}
}
```

### `engine_cancel_schedule`

取消一个工程的定时计划。

- 工程还在等计划启动时，取消后计划不再执行，工程标记为已终止，`pauseNote` 是「计划已取消」。
- 工程已经启动时，只停用后面的计划动作，当前的运行不受影响。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string |
| 回复请求方 | `error` |
| 广播 | `engines`、`engine_update`、`sessions` |
| 失败文案 | `工程不存在`、`该工程没有生效中的定时计划` |

这条消息没有成功时的直接回复。同时向所有控制台广播 `engines`。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "engine_cancel_schedule",
	"id": "id-1"
}
```

### `engine_delete`

删除一个工程。工程的成员、黑板消息、分工、成果、复核记录和各版总报告一并删除；运行中的工程先终止。任务组内的任务不能单独删除，会回 `任务组内的任务不能单独删除，请在任务组中管理`；删除整个任务组用 `engine_group_delete`。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string |
| 回复请求方 | 无 |
| 广播 | `engines`、`sessions` |
| 失败文案 | `工程不存在`、`任务组内的任务不能单独删除，请在任务组中管理` |

这条消息没有成功时的直接回复。同时向所有控制台广播 `engines`。

```json
{
	"type": "engine_delete",
	"id": "id-1"
}
```

### `engine_add_targets`

给一个工程追加目标。追加的目标写进工程的目标清单，同时在黑板上发一条操作员消息，列出新增目标并提及协调者；工程运行中时协调者随即被唤醒。蜂群没有目标清单，调用会失败并回 `蜂群没有目标清单，请直接向协调者追加要求`，追加要求用 `engine_steer_coordinator`。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string；`targets`：string |
| 回复请求方 | 无 |
| 广播 | `engine_post`、`engine_update`、`sessions` |
| 失败文案 | `工程不存在`、`蜂群没有目标清单，请直接向协调者追加要求`、`追加的目标列表为空` |

这条消息没有成功时的直接回复。

```json
{
	"type": "engine_add_targets",
	"id": "id-1",
	"targets": "text"
}
```

### `engine_steer_coordinator`

`replaceBrief: true` 仅用于已暂停的蜂群（`kind: team`）：将 `text` 保存为当前任务说明，再建立协调者和成员的待投递消息。后续恢复时，协调者的系统提示使用新任务说明，第一次模型调用就处理待投递上下文；无需先完成一次通用恢复调用。原有成员、会话、分工和成果保留。客户端应等待匹配的 `engine_post` 和任务说明已更新的 `engine_update`，再发送 `engine_resume`。省略该字段时保持追加消息语义。

操作员向协调者追加要求或提问。操作员不直接往黑板上给成员发消息，也不和成员对话，介入一律经过协调者。暂停中的蜂群也可以接收消息：消息会先排入蜂群成员和协调者的待投递队列，恢复后各成员先收到新上下文再继续工作，适合在更换外部运行环境后更新靶场地址、进度和时限。

运行中和已完成的工程使用同一份持久化协调者会话，重启后继续保留上下文。操作员的话作为一条操作员消息记进协调者的决策日志（`engine_commander_event`），同时作为一条操作员消息发到黑板上（`engine_post`）；运行中或已完成时不直接唤醒成员，由协调者决定如何安排。暂停中则向当前成员和协调者建立待投递消息，恢复后成员可先读到更新后的外部运行上下文。

已完成后，普通问答保持 `completed`，不添加成员、不发布分工、不生成报告版本。协调者根据操作员的追加工作添加成员或发布分工时，先检查运行环境；通过后恢复为 `running`，清除 `endedAt`，保留原有成员、分工和报告。环境失败保持完成态，原因作为工具结果和协调者事件返回。暂停、终止或删除会阻止尚未完成的恢复操作。恢复执行不重新激活已结束的定时计划，也不重复创建下一轮每日工程。每次再次完成均追加一份总报告版本。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string；`text`：string；`replaceBrief?`：boolean |
| 回复请求方 | `error` |
| 广播 | `engine_commander_event`、`engine_post`、`engine_update`、`sessions` |
| 失败文案 | `工程不存在`、`消息不能为空`、`只有已暂停、运行中或已完成的工程可以向协调者追加要求`、`只有已暂停的蜂群可以替换任务说明`、`协调者模型未配置：请先在「设置 → 模型 → 工程角色分配」给「协调者」选择模型（或让它跟随主模型）` |

这条消息没有成功时的直接回复。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "engine_steer_coordinator",
	"id": "id-1",
	"text": "示例文本",
	"replaceBrief": true
}
```

### `engine_board`

取一个工程的黑板：最近的黑板消息（最多 1000 条，按序号升序）、每条消息的投递状态，以及当前的独占资源锁。打开工程页时拉一次，之后的新消息由 `engine_post` 增量推送。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string |
| 回复请求方 | `engine_board` |
| 广播 | 无 |
| 失败文案 | 无 |

处理的结果通过 `engine_board` 回给发出消息的连接。工程不存在时回一份空黑板。

```json
{
	"type": "engine_board",
	"id": "id-1"
}
```

### `engine_member_events`

取一个成员的原始执行记录：工具调用的参数和输出、状态变化。工程页打开成员的执行记录时拉一次，之后的新记录由 `engine_member_event` 增量推送。

| 项目 | 内容 |
| --- | --- |
| 字段 | `memberId`：string |
| 回复请求方 | `engine_member_events` |
| 广播 | 无 |
| 失败文案 | 无 |

处理的结果通过 `engine_member_events` 回给发出消息的连接。成员不存在时回一份空列表。

```json
{
	"type": "engine_member_events",
	"memberId": "member-2"
}
```

### `engine_local_board`

取一个执行者的私有小黑板（只读）：按分工各返回一块，包含该成员的事实、待探索意图、死路和线索条目。工程页打开成员的小黑板时拉一次，小黑板抽屉打开期间按需刷新。fork 继承的临时快照不返回；协调者、验证者或未知成员回空数组。

| 项目 | 内容 |
| --- | --- |
| 字段 | `memberId`：string |
| 回复请求方 | `engine_local_board` |
| 广播 | 无 |
| 失败文案 | 无 |

处理的结果通过 `engine_local_board` 回给发出消息的连接。

```json
{
	"type": "engine_local_board",
	"memberId": "member-2"
}
```

### `engine_open_member_session`

把控制台的对话切到一个成员的会话。成员的会话是项目里的一份普通会话，可以翻看它的完整上下文；但不能在对话页给它发消息，操作员要追加要求得找协调者。

| 项目 | 内容 |
| --- | --- |
| 字段 | `memberId`：string |
| 回复请求方 | `error` |
| 广播 | `snapshot`、`sessions`、`session_event` |
| 失败文案 | `该成员没有会话（可能尚未启动或已被删除）`、`所属工程不存在`、`会话文件不存在（可能已被删除）`、`工程所属项目「{project}」已不存在，无法继续执行` |

这条消息没有成功时的直接回复。状态实际发生变化时，还会向所有控制台广播 `snapshot`、`sessions`、`session_event`；什么都没变时不发。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "engine_open_member_session",
	"memberId": "member-2"
}
```

### `engine_task_events`

取一个旧版任务的事件记录。只用于只读历史：Swarm 工程没有任务，成员的执行记录用 `engine_member_events`。

| 项目 | 内容 |
| --- | --- |
| 字段 | `taskId`：string |
| 回复请求方 | `engine_task_events` |
| 广播 | 无 |
| 失败文案 | 无 |

处理的结果通过 `engine_task_events` 回给发出消息的连接。

```json
{
	"type": "engine_task_events",
	"taskId": "task-1"
}
```

### `engine_commander_events`

取工程协调者的事件记录；旧版工程是其指挥官的历史记录。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string |
| 回复请求方 | `engine_commander_events` |
| 广播 | 无 |
| 失败文案 | 无 |

处理的结果通过 `engine_commander_events` 回给发出消息的连接。

```json
{
	"type": "engine_commander_events",
	"id": "id-1"
}
```

### `engine_open_task_session`

把控制台的对话切到一个旧版任务的会话，只用于只读历史。

| 项目 | 内容 |
| --- | --- |
| 字段 | `taskId`：string |
| 回复请求方 | `error` |
| 广播 | `snapshot`、`sessions`、`session_event` |
| 失败文案 | `该任务没有会话（可能尚未启动或已被删除）`、`所属工程不存在`、`会话文件不存在（可能已被删除）`、`工程所属项目「{project}」已不存在，无法继续执行` |

这条消息没有成功时的直接回复。状态实际发生变化时，还会向所有控制台广播 `snapshot`、`sessions`、`session_event`；什么都没变时不发。处理中抛出的其它异常，原文作为 `error` 的文案返回。

```json
{
	"type": "engine_open_task_session",
	"taskId": "task-1"
}
```

### `engine_report_snapshot`

不传 `version` 时取当前进度快照；传正整数 `version` 时取已归档的该版本总报告。版本列表来自 `engine.reportVersions`，按版本升序，不包含历史正文。最新总报告仍由 `engine.report` 提供，恢复执行期间保留上一次完成的报告。

进度快照按架构不同：Swarm 工程列出团队成员、分工与复核；旧版工程列出历史任务看板。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string；`version?`：number（正整数） |
| 回复请求方 | `engine_report` |
| 广播 | 无 |
| 失败文案 | `工程不存在`、`报告版本不存在` |

处理的结果通过 `engine_report` 回给发出消息的连接。

```json
{
	"type": "engine_report_snapshot",
	"id": "id-1",
	"version": 1
}
```

## 下行消息（服务端 → 浏览器）

### `engine_group_update`

一个任务组的调度状态、并发上限、暂停说明或起止时间发生了变化。`group` 是完整的任务组：`id`、所属项目 `projectId`/`projectName`、名称 `name`、任务类型 `kind`（`engagement` 或 `team`）、并发上限 `concurrency`、状态 `status`（`active` 调度中、`paused` 已暂停调度、`completed` 全部成员已结束、`stopped` 已终止）、暂停说明 `pauseNote`、创建时间 `createdAt`、首次开始调度时间 `startedAt`（手动保存未启动时为 `null`）与结束时间 `endedAt`。`pauseNote` 会写明暂停原因（操作员暂停调度、启动前环境检查失败、某个任务启动失败、已保存等待手动启动等）。

| 项目 | 内容 |
| --- | --- |
| 字段 | `group`：SentinelEngineGroup |
| 发送时机 | 任务组状态、并发上限、暂停说明或起止时间变化时由工程管理器广播；`engine_group_create`、`engine_group_set_concurrency`、`engine_group_pause`、`engine_group_resume`、`engine_group_start_members`、`engine_group_abort_members`、`engine_group_stop` 直接触发；成员全部结束、启动前环境检查失败或成员启动失败导致任务组变化时也会广播 |

```json
{
	"type": "engine_group_update",
	"group": {
		"id": "group-1",
		"projectId": "project-1",
		"projectName": "示例文本",
		"name": "示例文本",
		"kind": "team",
		"concurrency": 2,
		"status": "active",
		"pauseNote": null,
		"createdAt": 1763973000000,
		"startedAt": 1763973000000,
		"endedAt": null
	}
}
```

### `engine_update`

一个工程的状态发生了变化。

`architecture` 说明工程的架构：`swarm` 是新工程，`legacy` 是只读的旧版指挥官工程。

`kind` 说明工程的类型：`engagement` 是渗透测试工程（工程），`team` 是通用多 Agent 团队（蜂群）。`brief` 是蜂群的必填任务说明；工程为 `null`。工程的 `targets` 是目标清单、`doctrines` 是指挥思路 id；蜂群两者都是空数组，任务说明在 `brief`。

`status` 为 `queued` 表示任务在任务组里排队等待启动，此时 `startedAt` 为 `null`。`groupId` 是所属任务组的 id（独立任务为 `null`），`groupSeq` 是该任务在任务组内从 1 开始的顺序。

`goal` 是蜂群协调者的 Goal：尚未提炼、工程（`engagement`）或旧版工程为 `null`。开启多蜂巢分区时 `goal` 恒为 `null`，每个蜂巢各自的 Goal 在 `hives[].goal`。已有 Goal 时包含 `id`、目标 `objective`、验收标准 `criteria`、状态 `status`（`active` 进行中、`completed` 已完成、`blocked` 已阻塞）、已用自动续跑轮次 `roundsUsed`、连续没有工具调用的续跑轮次 `noProgressStreak`、可选的自动暂停原因 `pauseReason`（`limit` 轮数上限、`no-progress` 空转熔断）、进度 `progress`（`done`、`todo`、`blockers`）、可选的完成记录 `completion`（`summary`、`evidence`、`criteria` 数组，每项含 `criterion`、`met`、`evidence`）、可选的阻塞记录 `blocked`（`reason`、`evidence`）、`createdAt`、`updatedAt` 和可选 `endedAt`。Goal 设定、更新、达成、阻塞或自动续跑轮次变化时都会广播 `engine_update`。

`hives` 是多蜂巢分区的蜂巢列表；未开启多蜂巢分区或尚未创建时为空数组。每项含 `id`、所属工程 `engineId`、工程内从 1 递增的创建序号 `seq`、名称 `name`、用于提及和解析的规范化小写句柄 `handle`、可选说明 `description`、状态 `status`（`open` 进行中、`closed` 已结案）、该巢协调者的 Goal `goal`（结构同 `goal`，未设定为 `null`）、结案时间 `closedAt`、结案说明 `closeNote`，以及 `createdAt`、`updatedAt`。协调者创建或结案蜂巢、蜂巢 Goal 变化时都会广播 `engine_update`。

`objects` 是工作对象，代表这项工程要处理的东西：`id`、所属工程 `engineId`、开放词表类型 `kind`（默认 `general`，常见值有 `host`、`service`、`repository`、`document`、`account`、`cloud`、`process`、`dataset`，也可自定义）、可读名称 `label`、可选标识 `ref`、备注 `note`、可选的资产库条目引用 `assetId`（只是松散引用，不会自动关联资产库）、来源 `source`（`target` 来自工程目标、`assignment` 来自分工目标、`tool` 由协调者工具 `swarm_object` 创建、`manual` 其他手动创建）以及 `createdAt`、`updatedAt`。对象的去重键由规范化后的 `ref`（为空时用 `label`）得到：去除首尾空白、合并连续空白、转小写、去掉结尾的 `/`；开启多蜂巢分区后去重只在对象所属蜂巢内进行，对象通过 `hiveId` 归属某个蜂巢（工程级目标对象为 `null`）。对象不设状态，也不会被自动删除。旧版工程的 `objects` 是空数组。

`members` 是团队成员，第一项是协调者。每个成员有角色 `role`（`coordinator`、`executor`、`verifier`）、名字 `name` 和用于提及的小写句柄 `handle`、可选的分组 `groupName`、可选的预设（成员按角色使用「设置 → 模型 → 工程角色分配」里的执行者或验证者模型，成员记录不单独保存模型；协调者使用该页的协调者模型）、对外状态 `status`（`working` 工作中、`waiting` 等待、`removed` 已移除），以及停在当前状态的细化原因 `stateReason`（`idle` 空闲、`working` 执行中、`queued_slot` 等并发槽位、`paused` 已暂停、`model_error` 模型错误、`quota_error` 额度耗尽、`budget_exhausted` 预算用尽、`removed` 已移除、`stopped` 已停止）和补充说明 `stateDetail`。`hiveId` 是成员所属蜂巢：开启多蜂巢分区时由协调者在添加成员时指定，协调者成员和未开启多蜂巢分区的成员为 `null`。`usage` 是累计用量，`vulns` 是提交到漏洞中枢的条数，`sessionId` 是成员会话的 ID。

`assignments` 是公开分工（事项）：负责人 `ownerMemberId`、可选的独立验证者 `verifierMemberId`、范围与禁止操作 `scopeRules`、验收要求 `criteria`、是否必须独立复核 `requiresReview`、是否由协调者为本分工开启多意图并发派发 `parallelIntents`（默认 `false`，通过 `swarm_assign` / `swarm_spawn_group` 任务的 `parallel_intents` 或 `swarm_update_assignment` 显式开关），以及状态 `status`（`assigned` 已分配、`in_progress` 进行中、`submitted` 已提交成果、`in_review` 复核中、`approved` 复核通过、`rework_required` 需返工、`insufficient_evidence` 证据不足、`cancelled` 已取消）。免复核的分工在提交成果后就算结案，状态仍是 `submitted`。`objectId` 是关联的工作对象（为空表示全局事项）；`kind` 是开放词表的事项类型（默认 `general`，常见值有 `test`、`audit`、`check`、`incident`、`remediate`、`model`，也可自定义）；`sourceArtifactId` 和 `sourceReviewId` 二选一，记录这个事项是从哪份成果或哪条复核派生出来的，二者同时为空表示不是派生事项。`hiveId` 是分工所属蜂巢：开启多蜂巢分区后，派生分工的来源成果与复核、负责人和验证者都必须和分工在同一蜂巢。

`artifacts` 是候选成果（结论或画像），按分工带版本号 `version`；同一分工提交新版本时旧版本变为 `superseded`，旧版本上的复核通过不会沿用到新版本。`kind` 是结论类型，固定为 `general`（未分类）、`finding`（发现）、`profile`（画像）或 `record`（记录），提交后不可更改。`reviews` 是验证者的复核记录，绑定具体的成果版本。开启多蜂巢分区后，成果与复核都带 `hiveId`，继承自所属分工的蜂巢。

`tasks` 只在旧版工程里有内容。`postCount` 是黑板消息总数。

工程带着它冻结的模板 `reportTemplate`：总报告按它撰写，可以是 Markdown 模板，也可以是 HTML 模板（连同章节表和字段表，其中由 Agent 上报的字段会写进协调者的指令）。模板属于哪一类，总报告就是哪一类。它在工程创建或更换模板时冻结，之后改模板、删模板都影响不到它。早于模板必填的工程没有模板，值为 `null`：这样的工程要先选一个模板才能启动或继续。蜂群可以没有模板，值为 `null`：结束时只保存最终结论，不归档到报告中心；给蜂群选了模板后，总报告按模板撰写并归档。

`reportVersions` 是总报告版本摘要数组，每项含正整数 `version` 和毫秒时间戳 `createdAt`。未完成过的工程为空数组。每次完成追加版本，即使正文相同也保留；旧工程已有的总报告自动保存为第 1 版。报告中心每个版本独立归档，工程删除会删除版本记录，报告中心的归档仍按报告中心清理规则管理。

`capabilities` 是这个工程的成员会话可以挂载的工具能力：安卓工具集、iOS 工具集、凭据工具、多蜂巢分区 `hives`，以及执行者私有小黑板 `localBoard`。它在工程创建时选定，之后不变；成员会话自己不能切换这些开关，只有普通对话里的开关可以。安卓、iOS、凭据三项全关是这些开关出现之前所有工程的行为，早于它们的工程读出来也是全关；多蜂巢分区默认关闭，旧工程或旧记录缺少 `hives` 时读作关闭；`localBoard` 默认开启，旧工程或旧记录缺少该字段时读作开启，为 `false` 时是纯大黑板模式（不挂载 `local_board` 工具、不注入小黑板提示与镜像、不创建私有小黑板记录）。

`verifiersEnabled` 表示这个工程是否启用独立验证者：创建时选定，之后不变；新任务省略时为关闭，旧记录缺少该字段时读作开启，`false` 表示关闭独立验证者，相关行为见 `engine_create`。

| 项目 | 内容 |
| --- | --- |
| 字段 | `engine`：SentinelEngine |
| 发送时机 | 工程的状态、对象、成员、分工、成果或复核发生变化时，由工程管理器广播；每次广播后紧接着广播一次 `sessions` |

```json
{
	"type": "engine_update",
	"engine": {
		"reportTemplate": {
			"name": "示例文本",
			"id": "id-1",
			"markdown": "text",
			"revision": "text"
		},
		"id": "id-1",
		"architecture": "swarm",
		"kind": "engagement",
		"brief": null,
		"goal": null,
		"hives": [
			{
				"id": "hive-1",
				"engineId": "id-1",
				"seq": 1,
				"name": "web",
				"handle": "web",
				"description": "登录面与认证边界",
				"status": "open",
				"goal": {
					"id": "goal-1",
					"objective": "完成登录面越权验证",
					"criteria": [
						"复现越权请求并附响应"
					],
					"status": "active",
					"roundsUsed": 1,
					"noProgressStreak": 0,
					"progress": {
						"done": [],
						"todo": [
							"复现越权请求"
						],
						"blockers": []
					},
					"createdAt": 1763973000000,
					"updatedAt": 1763973000000
				},
				"closedAt": null,
				"closeNote": null,
				"createdAt": 1763973000000,
				"updatedAt": 1763973000000
			}
		],
		"submissionSource": "text",
		"projectId": "project-1",
		"projectName": "示例文本",
		"name": "示例文本",
		"groupId": "group-1",
		"groupSeq": 1,
		"status": "completed",
		"pauseNote": "示例文本",
		"targets": [
			{
				"target": "text"
			}
		],
		"doctrines": [
			"text"
		],
		"presetIds": [
			"preset-1"
		],
		"presetOptional": true,
		"verifiersEnabled": true,
		"limits": {
			"concurrency": 2,
			"roundLimit": 3,
			"tokenLimit": 3,
			"timeLimitMin": 3,
			"maxRetries": 100
		},
		"gateMode": "ai",
		"capabilities": {
			"droid": false,
			"ios": false,
			"credentials": true,
			"localBoard": true,
			"hives": true
		},
		"createdAt": 1763973000000,
		"startedAt": 1763973000000,
		"endedAt": 1763973000000,
		"schedule": {
			"timezone": "text",
			"startAt": 1763973000000,
			"pauseAt": 1763973000000,
			"resumeAt": 1763973000000,
			"deadlineAt": 1763973000000,
			"repeatDaily": true,
			"phase": "finished",
			"applied": [
				"start"
			],
			"finishedReason": "completed",
			"finishedAt": 1763973000000
		},
		"report": "text",
		"reportVersions": [
			{
				"version": 1,
				"createdAt": 1763973000000
			}
		],
		"reproduction": {
			"outcome": "confirmed",
			"summary": "示例文本",
			"pocPath": "/work/evidence/notes.md",
			"vulnerableEvidence": "text",
			"fixedEvidence": "text"
		},
		"objects": [
			{
				"id": "obj-1",
				"engineId": "id-1",
				"hiveId": "hive-1",
				"kind": "host",
				"label": "example.com",
				"ref": "https://example.com",
				"note": null,
				"assetId": null,
				"source": "target",
				"createdAt": 1763973000000,
				"updatedAt": 1763973000000
			}
		],
		"members": [
			{
				"id": "member-2",
				"engineId": "id-1",
				"hiveId": "hive-1",
				"role": "executor",
				"name": "web1",
				"handle": "web1",
				"groupName": "web",
				"presetId": "preset-1",
				"presetName": "示例文本",
				"workspace": "/work/web1",
				"sessionId": "session-1",
				"status": "waiting",
				"stateReason": "idle",
				"stateDetail": null,
				"lastPostSeq": 1,
				"usage": {
					"input": 2,
					"output": 2,
					"total": 2,
					"cost": 0.0125
				},
				"vulns": 1,
				"createdAt": 1763973000000,
				"updatedAt": 1763973000000,
				"removedAt": null
			}
		],
		"assignments": [
			{
				"id": "assign-1",
				"engineId": "id-1",
				"hiveId": "hive-1",
				"seq": 1,
				"title": "登录面排查",
				"objective": "验证认证边界",
				"target": "https://example.com",
				"objectId": "obj-1",
				"kind": "test",
				"sourceArtifactId": null,
				"sourceReviewId": null,
				"ownerMemberId": "member-2",
				"ownerName": "web1",
				"verifierMemberId": "member-3",
				"verifierName": "verifier1",
				"scopeRules": "只测目标域名",
				"criteria": [
					"提供复现请求与响应"
				],
				"requiresReview": true,
				"parallelIntents": false,
				"status": "approved",
				"latestArtifactId": "art-1",
				"latestReviewId": "rev-1",
				"createdAt": 1763973000000,
				"updatedAt": 1763973000000
			}
		],
		"artifacts": [
			{
				"id": "art-1",
				"engineId": "id-1",
				"hiveId": "hive-1",
				"assignmentId": "assign-1",
				"kind": "finding",
				"version": 1,
				"authorMemberId": "member-2",
				"authorName": "web1",
				"summary": "确认登录接口存在越权",
				"conclusion": "已复现并记录证据",
				"evidenceRefs": [
					{
						"kind": "file",
						"ref": "/work/evidence/login.txt",
						"label": "请求样本"
					}
				],
				"status": "approved",
				"createdAt": 1763973000000
			}
		],
		"reviews": [
			{
				"id": "rev-1",
				"engineId": "id-1",
				"hiveId": "hive-1",
				"assignmentId": "assign-1",
				"artifactId": "art-1",
				"artifactVersion": 1,
				"verifierMemberId": "member-3",
				"verifierName": "verifier1",
				"verdict": "approved",
				"summary": "独立复测一致",
				"issues": [],
				"checkedEvidence": [
					{
						"kind": "file",
						"ref": "/work/evidence/login.txt",
						"label": "请求样本"
					}
				],
				"createdAt": 1763973000000
			}
		],
		"postCount": 1,
		"tasks": [
			{
				"id": "id-1",
				"engineId": "engine-1",
				"title": "示例文本",
				"objective": "示例文本",
				"target": "text",
				"workspace": "text",
				"status": "done",
				"attempt": 2,
				"criteria": [
					"text"
				],
				"roundLimit": 3,
				"pendingContinue": {
					"instruction": "text",
					"criteria": [
						"text"
					],
					"roundLimit": 3,
					"requestedAt": 1763973000000
				},
				"presetId": "preset-1",
				"presetName": "示例文本",
				"sessionId": "session-1",
				"startedAt": 1763973000000,
				"endedAt": 1763973000000,
				"summary": "示例文本",
				"error": "示例错误信息",
				"usage": {
					"input": 2,
					"output": 2,
					"total": 2,
					"cost": 0.0125
				},
				"vulns": 2,
				"autoResume": true
			}
		]
	}
}
```

### `engine_commander_event`

协调者的一条事件：它说的话和思考、每次工具调用的参数和结果，以及状态提示。

| 项目 | 内容 |
| --- | --- |
| 字段 | `engineId`：string；`event`：SentinelEngineEvent |
| 发送时机 | 协调者产生一条事件时，由工程管理器广播 |

```json
{
	"type": "engine_commander_event",
	"engineId": "engine-1",
	"event": {
		"seq": 2,
		"kind": "status",
		"at": 1763973000000,
		"text": "示例文本",
		"toolName": "示例文本",
		"args": null,
		"output": "text",
		"isError": false,
		"status": "done",
		"note": "示例文本",
		"durationMs": 1250,
		"from": "operator",
		"truncated": false
	}
}
```

### `engine_post`

黑板上新增了一条消息。`seq` 是消息在工程内的序号，从 1 递增，按它排列就是黑板的顺序。

`authorRole` 是作者的角色：`coordinator` 协调者、`executor` 执行者、`verifier` 验证者、`operator` 操作员、`system` 系统。`kind` 是消息的种类：`brief` 成员入队说明、`message` 一般消息、`assignment` 分工、`artifact` 候选成果、`review` 独立复核、`steering` 操作员要求、`system` 系统提示。

`mentions` 是这条消息解析出的提及，每项有原文 `raw`、种类 `kind`（`member`、`group`、`all`）和实际被投递到的成员 `memberIds`；作者自己不在其中。提及只决定谁被唤醒，不限制谁能读到：未开启多蜂巢分区时任何成员都可以读整块黑板；开启后提及只在消息所属蜂巢内解析，`@全体` 也只覆盖本巢成员与协调者，成员只能读本巢黑板。`hiveId` 是消息所属蜂巢：开启多蜂巢分区时属于某个蜂巢，工程级消息（例如系统提示）为 `null` 且只通知协调者；未开启时为 `null`。`evidenceRefs` 是消息附带的证据引用（文件、漏洞、资产、命令、URL 等）。消息属于某项分工、成果或复核时，带上对应的 `assignmentId`、`artifactId`、`reviewId`。

| 项目 | 内容 |
| --- | --- |
| 字段 | `engineId`：string；`post`：SentinelSwarmPost |
| 发送时机 | 工程管理器每写入一条黑板消息时广播，不论是协调者、成员、操作员还是系统发的 |

```json
{
	"type": "engine_post",
	"engineId": "id-1",
	"post": {
		"id": "post-1",
		"engineId": "id-1",
		"hiveId": "hive-1",
		"seq": 1,
		"authorMemberId": "member-1",
		"authorName": "coordinator",
		"authorRole": "coordinator",
		"kind": "assignment",
		"mentions": [
			{
				"raw": "@web1",
				"kind": "member",
				"target": "web1",
				"memberIds": [
					"member-2"
				]
			}
		],
		"body": "@web1 负责登录面排查",
		"evidenceRefs": [
			{
				"kind": "file",
				"ref": "/work/evidence/login.txt",
				"label": "请求样本"
			}
		],
		"assignmentId": "assign-1",
		"artifactId": null,
		"reviewId": null,
		"createdAt": 1763973000000
	}
}
```

### `engine_board`

一个工程的黑板全文：`posts` 是消息，`deliveries` 是每条消息对各接收成员的投递状态（`pending` 待处理、`delivered` 已送达正在处理、`acked` 已处理、`skipped` 已作废），`locks` 是当前的独占资源锁及其持有成员，`vulns` 是本工程成员提交到漏洞中枢的漏洞（不含回收站中的记录），`assets` 是本工程成员上报或测试过的资产，每项的 `memberIds` 是归属成员（首次上报的成员，以及时间线条目来源指向的成员）。开启多蜂巢分区后，`posts` 带各自所属蜂巢的 `hiveId`（工程级消息为 `null`），`locks` 带持锁成员所在蜂巢的 `hiveId`，但锁的互斥范围仍是整个工程。

| 项目 | 内容 |
| --- | --- |
| 字段 | `board`：SentinelSwarmBoardSnapshot |
| 发送时机 | 回复 `engine_board` 时，只发给发出消息的连接 |

```json
{
	"type": "engine_board",
	"board": {
		"engineId": "id-1",
		"posts": [
			{
				"id": "post-1",
				"engineId": "id-1",
				"hiveId": "hive-1",
				"seq": 1,
				"authorMemberId": "member-1",
				"authorName": "coordinator",
				"authorRole": "coordinator",
				"kind": "assignment",
				"mentions": [
					{
						"raw": "@web1",
						"kind": "member",
						"target": "web1",
						"memberIds": [
							"member-2"
						]
					}
				],
				"body": "@web1 负责登录面排查",
				"evidenceRefs": [
					{
						"kind": "file",
						"ref": "/work/evidence/login.txt",
						"label": "请求样本"
					}
				],
				"assignmentId": "assign-1",
				"artifactId": null,
				"reviewId": null,
				"createdAt": 1763973000000
			}
		],
		"deliveries": [
			{
				"id": "del-1",
				"engineId": "id-1",
				"postId": "post-1",
				"postSeq": 1,
				"recipientMemberId": "member-2",
				"status": "acked",
				"createdAt": 1763973000000,
				"deliveredAt": 1763973001000,
				"ackedAt": 1763973002000
			}
		],
		"locks": [
			{
				"engineId": "id-1",
				"hiveId": "hive-1",
				"resourceKey": "account:admin",
				"ownerMemberId": "member-2",
				"ownerName": "web1",
				"assignmentId": "assign-1",
				"acquiredAt": 1763973000000
			}
		],
		"vulns": [
			{
				"number": 1,
				"description": "登录接口路径穿越，可读取任意文件",
				"status": "confirmed",
				"source": "工程成员「@web1」",
				"id": "vuln-1",
				"label": "E2E-PROJECT-0001",
				"projectId": "project-1",
				"projectName": "示例工程",
				"sessionId": "session-1",
				"engineId": "id-1",
				"taskId": "member-2",
				"assetId": "asset-1",
				"assetLabel": "E2E-PROJECT-A0001",
				"title": "登录接口路径穿越",
				"severity": "high",
				"cvss": 7.5,
				"cvssVector": "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:N/A:N",
				"target": "https://example.com/login",
				"category": "路径穿越",
				"platform": "web",
				"createdAt": "2026-11-24T08:30:00.000Z",
				"updatedAt": "2026-11-24T08:30:00.000Z",
				"review": {
					"state": "done",
					"severity": "high",
					"cvss": 7.5,
					"verdict": "solid",
					"at": 1763973000000
				},
				"severityMismatch": false
			}
		],
		"assets": [
			{
				"asset": {
					"id": "asset-1",
					"label": "E2E-PROJECT-A0001",
					"number": 1,
					"projectId": "project-1",
					"projectName": "示例工程",
					"kind": "url",
					"name": "https://example.com/login",
					"host": "example.com",
					"url": "https://example.com/login",
					"title": "登录页",
					"tags": [
						"login"
					],
					"status": "tested",
					"source": "工程成员「@web1」",
					"engineId": "id-1",
					"taskId": "member-2",
					"testCount": 2,
					"lastOutcome": "vulnerable",
					"lastTestedAt": "2026-11-24T08:35:00.000Z",
					"firstSeenAt": "2026-11-24T08:30:00.000Z",
					"lastSeenAt": "2026-11-24T08:35:00.000Z",
					"createdAt": "2026-11-24T08:30:00.000Z",
					"updatedAt": "2026-11-24T08:35:00.000Z"
				},
				"memberIds": [
					"member-2"
				]
			}
		]
	}
}
```

### `engine_member_event`

一个成员的一条原始执行事件：工具调用的开始和结束、状态提示。

| 项目 | 内容 |
| --- | --- |
| 字段 | `memberId`：string；`event`：SentinelEngineEvent |
| 发送时机 | 一个成员产生一条事件时，由工程管理器广播 |

```json
{
	"type": "engine_member_event",
	"memberId": "member-2",
	"event": {
		"seq": 2,
		"kind": "status",
		"at": 1763973000000,
		"text": "示例文本",
		"toolName": "示例文本",
		"args": null,
		"output": "text",
		"isError": false,
		"status": "done",
		"note": "示例文本",
		"durationMs": 1250,
		"from": "operator",
		"truncated": false
	}
}
```

### `engine_member_events`

一个成员的原始执行记录。

| 项目 | 内容 |
| --- | --- |
| 字段 | `memberId`：string；`events`：SentinelEngineEvent[] |
| 发送时机 | 回复 `engine_member_events` 时，只发给发出消息的连接 |

```json
{
	"type": "engine_member_events",
	"memberId": "member-2",
	"events": [
		{
			"seq": 2,
			"kind": "status",
			"at": 1763973000000,
			"text": "示例文本",
			"toolName": "示例文本",
			"args": null,
			"output": "text",
			"isError": false,
			"status": "done",
			"note": "示例文本",
			"durationMs": 1250,
			"from": "operator",
			"truncated": false
		}
	]
}
```

### `engine_local_board`

一个执行者的私有小黑板集合，只读。每个分工一块板：`assignmentId` 是所属分工，`goal` 是这块板的短目标，`origin` 是来源说明，`facts`（事实）、`intents`（待探索意图）、`deadEnds`（死路）、`hints`（线索）是四组条目，每条有稳定的 `key`、`content` 和创建/更新时间，并可带可选的 `source` 来源标记（`"manual"` 手动写入、`"auto"` 引擎自动捕获、`"fork"` 来自 fork 或负责人转移的继承副本）；`intents` 条目还可带可选的 `status`（`"open"` 或 `"blocked"`）与 `requires`（最多 8 个它等待的事实 key，旧数据缺省读作 `open` 与空数组）；写事实或死路会自动关闭同 key 的意图，写事实时命中的 `requires` 会自动解除并在全部满足时重新打开意图。`revision` 每次写入递增。板本身只有该分工的负责执行者能读写（其本地子代理只读），这里只供控制台展示。

| 项目 | 内容 |
| --- | --- |
| 字段 | `memberId`：string；`boards`：SentinelSwarmLocalBoard[] |
| 发送时机 | 回复 `engine_local_board` 时，只发给发出消息的连接 |

```json
{
	"type": "engine_local_board",
	"memberId": "member-2",
	"boards": [
		{
			"engineId": "id-1",
			"memberId": "member-2",
			"assignmentId": "assign-1",
			"goal": "[assign-1] 登录面排查",
			"origin": "assignment:assign-1，负责人:@web1",
			"facts": [
				{
					"key": "login-endpoint",
					"content": "POST /api/login 未携带 token 时返回 401",
					"createdAt": 1763973000000,
					"updatedAt": 1763973001000
				}
			],
			"intents": [
				{
					"key": "sso-bypass",
					"content": "验证 SSO 回调是否复用 state",
					"status": "blocked",
					"requires": [
						"login-endpoint"
					],
					"source": "manual",
					"createdAt": 1763973000000,
					"updatedAt": 1763973001000
				}
			],
			"deadEnds": [
				{
					"key": "default-creds",
					"content": "admin/admin、root/root 均被拒绝",
					"createdAt": 1763973000000,
					"updatedAt": 1763973001000
				}
			],
			"hints": [
				{
					"key": "error-leak",
					"content": "500 响应栈信息提到 /internal/debug",
					"createdAt": 1763973000000,
					"updatedAt": 1763973001000
				}
			],
			"revision": 3,
			"createdAt": 1763973000000,
			"updatedAt": 1763973001000
		}
	]
}
```

### `engines`

工程列表与任务组列表。每个工程的 `reportTemplate` 同 `engine_update`；`groups` 是全部任务组，结构见 `engine_group_update`。

| 项目 | 内容 |
| --- | --- |
| 字段 | `engines`：SentinelEngine[]；`groups`：SentinelEngineGroup[] |
| 发送时机 | 由 `broadcastEngines` 发送：连接建立时发给新连接；回复 `list_engines` 时发给发出消息的连接；任何修改工程或任务组的消息（`engine_*` 与 `engine_group_*`）处理之后广播 |

```json
{
	"type": "engines",
	"engines": [
		{
			"reportTemplate": {
				"name": "示例文本",
				"id": "id-1",
				"markdown": "text",
				"revision": "text"
			},
			"id": "id-1",
			"architecture": "swarm",
			"kind": "engagement",
			"brief": null,
			"goal": null,
			"hives": [
				{
					"id": "hive-1",
					"engineId": "id-1",
					"seq": 1,
					"name": "web",
					"handle": "web",
					"description": "登录面与认证边界",
					"status": "open",
					"goal": {
						"id": "goal-1",
						"objective": "完成登录面越权验证",
						"criteria": [
							"复现越权请求并附响应"
						],
						"status": "active",
						"roundsUsed": 1,
						"noProgressStreak": 0,
						"progress": {
							"done": [],
							"todo": [
								"复现越权请求"
							],
							"blockers": []
						},
						"createdAt": 1763973000000,
						"updatedAt": 1763973000000
					},
					"closedAt": null,
					"closeNote": null,
					"createdAt": 1763973000000,
					"updatedAt": 1763973000000
				}
			],
			"submissionSource": "text",
			"projectId": "project-1",
			"projectName": "示例文本",
			"name": "示例文本",
			"groupId": "group-1",
			"groupSeq": 1,
			"status": "completed",
			"pauseNote": "示例文本",
			"targets": [
				{
					"target": "text"
				}
			],
			"doctrines": [
				"text"
			],
			"presetIds": [
				"preset-1"
			],
			"presetOptional": true,
			"verifiersEnabled": true,
			"limits": {
				"concurrency": 2,
				"roundLimit": 3,
				"tokenLimit": 3,
				"timeLimitMin": 3,
				"maxRetries": 100
			},
			"gateMode": "ai",
			"capabilities": {
				"droid": false,
				"ios": false,
				"credentials": true,
				"localBoard": true,
				"hives": true
			},
			"createdAt": 1763973000000,
			"startedAt": 1763973000000,
			"endedAt": 1763973000000,
			"schedule": {
				"timezone": "text",
				"startAt": 1763973000000,
				"pauseAt": 1763973000000,
				"resumeAt": 1763973000000,
				"deadlineAt": 1763973000000,
				"repeatDaily": true,
				"phase": "finished",
				"applied": [
					"start"
				],
				"finishedReason": "completed",
				"finishedAt": 1763973000000
			},
			"report": "text",
			"reportVersions": [
				{
					"version": 1,
					"createdAt": 1763973000000
				}
			],
			"reproduction": {
				"outcome": "confirmed",
				"summary": "示例文本",
				"pocPath": "/work/evidence/notes.md",
				"vulnerableEvidence": "text",
				"fixedEvidence": "text"
			},
			"objects": [
				{
					"id": "obj-1",
					"engineId": "id-1",
					"hiveId": "hive-1",
					"kind": "host",
					"label": "example.com",
					"ref": "https://example.com",
					"note": null,
					"assetId": null,
					"source": "target",
					"createdAt": 1763973000000,
					"updatedAt": 1763973000000
				}
			],
			"members": [
				{
					"id": "member-2",
					"engineId": "id-1",
					"hiveId": "hive-1",
					"role": "executor",
					"name": "web1",
					"handle": "web1",
					"groupName": "web",
					"presetId": "preset-1",
					"presetName": "示例文本",
					"workspace": "/work/web1",
					"sessionId": "session-1",
					"status": "waiting",
					"stateReason": "idle",
					"stateDetail": null,
					"lastPostSeq": 1,
					"usage": {
						"input": 2,
						"output": 2,
						"total": 2,
						"cost": 0.0125
					},
					"vulns": 1,
					"createdAt": 1763973000000,
					"updatedAt": 1763973000000,
					"removedAt": null
				}
			],
			"assignments": [
				{
					"id": "assign-1",
					"engineId": "id-1",
					"hiveId": "hive-1",
					"seq": 1,
					"title": "登录面排查",
					"objective": "验证认证边界",
					"target": "https://example.com",
					"objectId": "obj-1",
					"kind": "test",
					"sourceArtifactId": null,
					"sourceReviewId": null,
					"ownerMemberId": "member-2",
					"ownerName": "web1",
					"verifierMemberId": "member-3",
					"verifierName": "verifier1",
					"scopeRules": "只测目标域名",
					"criteria": [
						"提供复现请求与响应"
					],
					"requiresReview": true,
					"parallelIntents": false,
					"status": "approved",
					"latestArtifactId": "art-1",
					"latestReviewId": "rev-1",
					"createdAt": 1763973000000,
					"updatedAt": 1763973000000
				}
			],
			"artifacts": [
				{
					"id": "art-1",
					"engineId": "id-1",
					"hiveId": "hive-1",
					"assignmentId": "assign-1",
					"kind": "finding",
					"version": 1,
					"authorMemberId": "member-2",
					"authorName": "web1",
					"summary": "确认登录接口存在越权",
					"conclusion": "已复现并记录证据",
					"evidenceRefs": [
						{
							"kind": "file",
							"ref": "/work/evidence/login.txt",
							"label": "请求样本"
						}
					],
					"status": "approved",
					"createdAt": 1763973000000
				}
			],
			"reviews": [
				{
					"id": "rev-1",
					"engineId": "id-1",
					"hiveId": "hive-1",
					"assignmentId": "assign-1",
					"artifactId": "art-1",
					"artifactVersion": 1,
					"verifierMemberId": "member-3",
					"verifierName": "verifier1",
					"verdict": "approved",
					"summary": "独立复测一致",
					"issues": [],
					"checkedEvidence": [
						{
							"kind": "file",
							"ref": "/work/evidence/login.txt",
							"label": "请求样本"
						}
					],
					"createdAt": 1763973000000
				}
			],
			"postCount": 1,
			"tasks": [
				{
					"id": "id-1",
					"engineId": "engine-1",
					"title": "示例文本",
					"objective": "示例文本",
					"target": "text",
					"workspace": "text",
					"status": "done",
					"attempt": 2,
					"criteria": [
						"text"
					],
					"roundLimit": 3,
					"pendingContinue": {
						"instruction": "text",
						"criteria": [
							"text"
						],
						"roundLimit": 3,
						"requestedAt": 1763973000000
					},
					"presetId": "preset-1",
					"presetName": "示例文本",
					"sessionId": "session-1",
					"startedAt": 1763973000000,
					"endedAt": 1763973000000,
					"summary": "示例文本",
					"error": "示例错误信息",
					"usage": {
						"input": 2,
						"output": 2,
						"total": 2,
						"cost": 0.0125
					},
					"vulns": 2,
					"autoResume": true
				}
			]
		}
	],
	"groups": [
		{
			"id": "group-1",
			"projectId": "project-1",
			"projectName": "示例文本",
			"name": "示例文本",
			"kind": "team",
			"concurrency": 2,
			"status": "active",
			"pauseNote": null,
			"createdAt": 1763973000000,
			"startedAt": 1763973000000,
			"endedAt": null
		}
	]
}
```

### `engine_task_events`

一个旧版任务的事件记录。

| 项目 | 内容 |
| --- | --- |
| 字段 | `taskId`：string；`events`：SentinelEngineEvent[] |
| 发送时机 | 回复 `engine_task_events` 时，只发给发出消息的连接 |

```json
{
	"type": "engine_task_events",
	"taskId": "task-1",
	"events": [
		{
			"seq": 2,
			"kind": "status",
			"at": 1763973000000,
			"text": "示例文本",
			"toolName": "示例文本",
			"args": null,
			"output": "text",
			"isError": false,
			"status": "done",
			"note": "示例文本",
			"durationMs": 1250,
			"from": "operator",
			"truncated": false
		}
	]
}
```

### `engine_commander_events`

协调者的事件记录；旧版工程是其指挥官的历史记录。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string；`events`：SentinelEngineEvent[] |
| 发送时机 | 回复 `engine_commander_events` 时，只发给发出消息的连接 |

```json
{
	"type": "engine_commander_events",
	"id": "id-1",
	"events": [
		{
			"seq": 2,
			"kind": "status",
			"at": 1763973000000,
			"text": "示例文本",
			"toolName": "示例文本",
			"args": null,
			"output": "text",
			"isError": false,
			"status": "done",
			"note": "示例文本",
			"durationMs": 1250,
			"from": "operator",
			"truncated": false
		}
	]
}
```

### `engine_report`

工程的报告快照。蜂群没有模板时的最终结论也通过它返回；已归档版本的文件名在蜂群没有模板时用「最终结论」，其余用「总报告」。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string；`markdown`：string；`filename`：string |
| 发送时机 | 回复 `engine_report_snapshot` 时，只发给发出消息的连接 |

```json
{
	"type": "engine_report",
	"id": "id-1",
	"markdown": "text",
	"filename": "示例文本"
}
```
