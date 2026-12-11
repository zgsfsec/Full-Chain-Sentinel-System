# 验收

验收回答一个问题：新后端接上现有前端之后，行为是否和契约一致。前端一行不改。

分三层，从自动到人工：

| 层 | 做什么 | 能发现什么 |
| --- | --- | --- |
| 1. 自动验收套件 | 一组测试直接对后端跑，只走 HTTP 和 WebSocket | 三道门、登录、连接、错误、语言、会话失效这些约定的逐条偏差 |
| 2. 记录代理 | 架在前端和后端之间，记下每一帧 | 协议之外的消息；文档里没有的 HTTP 路径；哪些消息和路径这次没有走到 |
| 3. 人工走查 | 人用浏览器把每个页面操作一遍 | 需要模型和 Docker 才能出现的流程，以及页面上看得出的差异 |

三层都通过才算验收通过。

## 1. 自动验收套件

测试文件是 `packages/web/test/contract/acceptance.test.ts`。它不 import 后端的任何代码来驱动功能，只像浏览器一样发 HTTP 请求和 WebSocket 消息。

### 对现有后端跑（回归）

不需要任何设置：

```sh
cd packages/web
node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run test/contract/acceptance.test.ts
```

测试会在进程内启动真实的后端：临时配置目录、入口串、登录和授权承诺全部打开，用一个假的 `docker` 顶替容器后端。

### 对新后端跑（验收）

新后端先按它自己的方式启动好。然后用环境变量告诉测试它在哪：

```sh
cd packages/web
export SENTINEL_CONTRACT_URL="https://10.0.0.5:7770/AbCdEfGhIjKl"
export SENTINEL_CONTRACT_USERNAME=operator
export SENTINEL_CONTRACT_PASSWORD='the-password'
node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run test/contract/acceptance.test.ts
```

| 变量 | 必填 | 含义 |
| --- | --- | --- |
| `SENTINEL_CONTRACT_URL` | 是 | 后端的入口地址（启动日志里打印的那一条）。入口串关掉时填 `https://主机:端口` |
| `SENTINEL_CONTRACT_USERNAME`、`SENTINEL_CONTRACT_PASSWORD` | 后端已有账号时是 | 用来登录。后端还没有账号时，测试用它们创建 |
| `SENTINEL_CONTRACT_ACCEPT_CONSENT=1` | 否 | 允许测试替这个账号接受首次使用的授权承诺。不设时，如果承诺还没接受，需要登录的用例会被跳过 |
| `SENTINEL_CONTRACT_DESTRUCTIVE=1` | 否 | 允许测试退出登录、重复登录、修改密码和开关免密登录。不设时这些用例会被跳过 |

说明：

- 后端用自签证书提供 HTTPS 也可以，测试不校验证书。
- 不设后两个变量时，测试不改动后端的任何配置，除了界面语言：语言切换的用例结束时会把语言改回原值。
- 设了 `SENTINEL_CONTRACT_DESTRUCTIVE=1`，测试会退出登录、重复登录、修改密码、开关免密登录，并发送 11 种修改配置的消息。用例结束时账号密码会被改成「原密码加 `-next`」，免密登录是关闭状态。

### 测试检查什么

按执行顺序：

| 用例 | 对应契约 |
| --- | --- |
| 不带入口 Cookie 时，`/`、`/api/*`、静态资源和 WebSocket 握手一律是纯文本 `404` | 入口串 |
| 打开入口地址：`302` 到 `/`，下发 `sentinel-gate`，属性是 `Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000` | 入口串 |
| `/` 返回页面；`/api/auth/state` 返回账号状态 | HTTP 接口 |
| 没有会话 Cookie：`/api/*` 回 `401`，WebSocket 握手回 `401` | 会话 Cookie |
| 首次使用创建账号，第二次创建回 `409`；或者用已有账号登录，错误密码回 `401`。Cookie 属性与「记住登录」的关系 | 会话 Cookie |
| `/api/auth/session` 的结构 | HTTP 接口 |
| 接受授权承诺之前：`/api/*` 回 `403` 且正文是 `consent_required`，WebSocket 握手回 `403`，声明可读，未勾选的接受回 `400`；接受之后放行 | 授权承诺 |
| 新连接先收到 `ui_config`、`snapshot`，随后是 `projects`、`engines`、`doctrines` 和五个设置页的配置 | 连接建立后的推送 |
| 未知消息和不是 JSON 的帧各回一条 `error`，文案正确 | 出错 |
| 一个控制台切换语言，所有控制台都收到 `ui_config`，之后服务端的文案换成新语言 | 界面语言 |
| 36 种只读消息：把文档里的样例发过去，收到的回复是文档里列出的消息类型之一 | 各功能域文档 |
| 11 种修改配置的消息（保存模型、权限、通知、预设、指挥思路、监督和守门配置、构建源、容器网络、MCP 服务器）：同上。只对测试自己启动的后端执行，或者设了 `SENTINEL_CONTRACT_DESTRUCTIVE=1` 时 | 各功能域文档 |
| 退出登录：所有连接以 `4001`、`session_expired` 关闭 | 关闭码 |
| 再次登录：旧连接以 `4001`、`session_replaced` 关闭 | 关闭码 |
| 修改密码：所有连接以 `4001`、`session_expired` 关闭，旧密码失效 | 关闭码 |
| 免密登录：`GET /api/auth/passwordless` 的结构；开启后打开 `/auth/auto/<字符串>`，`302` 到 `/`，下发 `sentinel-auth`，入口串开着时另下发 `sentinel-gate`；字符串不对、关闭后或 `HEAD` 请求都是纯文本 `404`。只对测试自己启动的后端执行，或者设了 `SENTINEL_CONTRACT_DESTRUCTIVE=1` 时 | 免密登录入口 |

只读消息那一项用的是各功能域文档里的 JSON 样例，所以文档、样例和后端三者被同一项检查串起来。修改配置的那一项同理，它留下的配置会写进后端的配置目录。

### 测试不检查什么

需要模型端点和 Docker 容器才会发生的流程不在自动套件里：发消息、Agent 执行、审批、子代理、工程任务。这些靠第 2 层和第 3 层。

要先选中一个对话才能发送的消息（例如开关凭证、开关报告中心）也不在自动套件里，因为测试用的后端还没有任何对话。

## 2. 记录代理

`packages/web/scripts/contract-proxy.mjs` 是一个反向代理。浏览器访问代理，代理把请求转给后端，同时记下经过的每一个 WebSocket 消息和 HTTP 请求。

```sh
cd packages/web
node scripts/contract-proxy.mjs --target "https://10.0.0.5:7770/AbCdEfGhIjKl" \
  --listen 127.0.0.1:7788 --record frames.jsonl --report report.json --insecure
```

| 参数 | 含义 |
| --- | --- |
| `--target` | 后端的地址。带入口串时代理会提示改用哪个地址打开 |
| `--listen` | 代理监听的地址，默认 `127.0.0.1:7788` |
| `--record` | 把每个 WebSocket 消息按行写成 JSON |
| `--report` | 退出时写出报告 |
| `--insecure` | 接受不受信任的证书 |
| `--seconds` | 到时间自动停止，等同于按 Ctrl+C |

用法：启动代理，用浏览器打开代理提示的地址，像平常一样操作前端。结束时按 Ctrl+C，代理打印摘要并写出报告。自动验收套件也可以指向代理（把 `SENTINEL_CONTRACT_URL` 设成代理的地址），这样一次运行既做检查又留下记录。

报告里有四份名单：

| 名单 | 含义 | 出现条目意味着 |
| --- | --- | --- |
| 协议之外的消息 | 方向和 `type` 不在契约里的帧，包括不是 JSON 的帧 | 后端发出了或前端发出了契约里没有的消息。先看是不是前端发了服务端没实现的消息（已知有 `ios_token_delete`） |
| 文档没有的 HTTP 路径 | 请求的路径和 `openapi.yaml` 里的任何一条都对不上 | 后端或前端用了一个没写进契约的路由 |
| 没有出现的消息 | 这次操作里没有经过的消息类型 | 不代表有问题，说明这次没走到那个功能。把各个页面都点一遍，名单会变短 |
| 没有请求到的路径 | 同上，针对 HTTP 路由 | 同上 |

退出码：出现协议之外的消息或文档没有的路径时退出码是 1，适合放进脚本。

## 3. 人工走查

用浏览器对着新后端，把下表每一行操作一遍。每行的「应看到」只是最低要求，细节以对应的功能域文档为准。需要模型和 Docker 的行已标注。

| 功能 | 操作 | 应看到 | 文档 |
| --- | --- | --- | --- |
| 入口与登录 | 打开入口地址，登录；在「设置 → 安全」开启免密登录后打开免密链接 | 跳回控制台；密码错误有提示；免密链接直接进入控制台，其它终端被退出 | [http-api.md](http-api.md) |
| 界面语言 | 切到英文，再切回中文 | 服务端的提示和错误文案跟着换 | [connection.md](websocket/connection.md) |
| 发送消息（需要模型和 Docker） | 发一句话，中途点中止 | 流式输出思考、正文和工具调用；中止后状态回到空闲 | [session.md](websocket/session.md) |
| 防诱导与配置加载 | 在目标目录放置 AGENTS.md、系统提示词、技能与带副作用的扩展；查看默认、自定义、完整替换提示词及委派和压缩路径 | 目标配置不自动加载或执行；操作员配置保留；公共规则要求外部内容保持数据身份、摘要保留来源、授权不明时暂停相关动作。提示词只提供模型约束，不构成硬隔离保证 | [安全边界](../../../../docs/security.md) |
| 持续目标（需要模型和 Docker） | 暂停后聊天、继续；运行中重启后聊天或继续；压缩时继续；普通聊天中清除旧目标 | 普通聊天不恢复目标、不计入目标用量；旧轮次已结束，继续只打开一轮；压缩期间拒绝启动；清除旧目标不打断普通聊天；同一终止状态只通知一次；累计轮数到 99 后追加 3 轮能运行到 102 | [session.md](websocket/session.md) |
| 审批（需要模型和 Docker） | 审批模式下触发一条命令；批准、改写后批准、拒绝各试一次 | 弹出审批；`decide` 后命令执行或被拒绝 | [session.md](websocket/session.md) |
| 会话管理 | 新建、切换、重命名、标状态、删除会话；打开分支树并分叉 | 列表和状态实时更新 | [session.md](websocket/session.md) |
| 子代理（需要模型和 Docker） | 触发一次派发，查看过程，中止一个 | 过程按轮次展示，可中止、可追加指令 | [subagents.md](websocket/subagents.md) |
| 模型 | 增、改、复制、删一条模型；换各角色；测试连接；拉取远端模型列表 | 角色解析结果随之变化；被角色使用的模型删不掉 | [models.md](websocket/models.md) |
| 守门 | 改守门配置；测试判定；打开守门审计 | 改完立即生效；审计页逐条显示 | [gatekeeper.md](websocket/gatekeeper.md) |
| 权限、预设、通知、指挥思路 | 各保存一次；发一条测试通知 | 保存后重建会话；通知结果回显 | [permissions-presets.md](websocket/permissions-presets.md) |
| 环境 | 复检；改构建源和容器网络；构建镜像后中止 | 检查项逐条更新；构建日志滚动 | [environment.md](websocket/environment.md) |
| 代理 | 新建、编辑、删除档案；切换节点；测试连通 | 运行中的项目可以切节点 | [proxy.md](websocket/proxy.md) |
| MITM 下游代理（需要 Docker） | 分别保存 HTTP、HTTPS、SOCKS5 下游；验证账号密码、运行中修改、下游停机、切换项目 | HTTP/HTTPS/Upgrade 均走指定下游；失败不直连；密码不回显、不入抓包；留空保留、清空账号删除认证；设置按项目保存；变更自动重启，失败恢复旧配置 | [openapi.yaml](openapi.yaml) |
| 流量（需要 Docker） | 项目流量审计默认关闭；项目页开启，与右侧设置同步；默认只记 HTTP/HTTPS；开启其他协议后检查 UDP/ICMP；调容量和天数限制；查看左右请求响应 | 流量位于执行与审计；不开启时不捕获；默认不存其他协议；HTTP2、JS、WebSocket 握手保留，CSS/媒体过滤；容量或天数任一超限清理最旧记录、报文和数据库空间；筛选使用联合索引；旁路遵循指定出口 | [http-api.md](http-api.md#工作容器自动流量) |
| 项目（需要 Docker） | 新建、启动、停止、重建、切换、删除项目 | 容器状态与列表一致 | [projects.md](websocket/projects.md) |
| 容器出网限制（需要 Docker） | 执行与审计 → 出网管理分别测试禁止内网与出网白名单；模式切换显式重建；测试 IPv4/IPv6、内网组、宿主机、其他容器、元数据、IP/CIDR、协议端口；受控 DNS 的根域名、多层通配符、CNAME、TTL 过期；Agent 自动／人工审批、并发添加与跨项目隔离；原始 SYN、UDP、ICMP；切代理、流量审计、停止／启动和规则缺失 | 默认关闭，项目独立；private 保持公网可用、收紧权限；allowlist 默认拒绝、工作与网关分离并保留原始扫描；内网组不放行元数据，域名共享 IP 限制明确；待审批不授权、拒绝不放行、并发不丢规则；验证成功才显示已生效；失败断网或暂停，不自动丢弃可写层 | [http-api.md](http-api.md#项目容器网络隔离) |
| 流量正文搜索与导出 | 搜索请求体/响应体（含压缩内容），组合协议、时间条件；导出多页、空结果、无筛选结果 | 正文不含报文头；导出全部匹配页且保留完整已保存字节；零匹配不扩大为全部；无筛选必须确认「您还没有筛选，确定导出全部流量吗？」 | [http-api.md](http-api.md#工作容器自动流量) |
| 文件与终端 | 浏览、预览、编辑、上传、下载文件；打包下载文件夹；打开终端并输入命令 | 文件面板和终端实时更新 | [files-terminal.md](websocket/files-terminal.md) |
| 漏洞 POC 与评审通知 | 缺失或空白 POC 上报；完整 POC 上报后查看、下载、导出；模拟评审排队、运行、失败、升级与降级；检查旧记录迁移 | 不完整 POC 拒绝入库；新漏洞为已确认，评审进度独立；最终评级以模型为准，Agent 无法覆盖；所有等级仅成功评审后通知，失败或跳过不通知；旧记录按已有成功结果转换或重评 | [vulns.md](websocket/vulns.md) |
| 运行漏洞 POC（需要 Docker） | 在详情里点「在终端中运行」，确认前核对命令、运行位置和目标；确认后到终端面板看输出：停止一次、等它自然结束一次、重新运行一次；脚本缺依赖时看提示；停掉容器后再试；刷新页面后再点一次运行 | 确认框里的命令是记录的命令指向本次写入的脚本副本，不是容器里的同名文件；输出实时到达，结束有退出码和用时；停止后进程结束并报告为已停止；回到详情留一行「上次运行」，可再看输出；时间线多一条操作员记录，状态、等级和评审进度不变；刷新后再点运行接回同一次运行，不另起一个；容器未运行时说明原因并可重试；回收站里的记录不能运行 | [vulns.md](websocket/vulns.md) |
| 漏洞与资产 | （需要模型和 Docker）提交后复核、改级、标误报、导出；翻到下一页、改每页条数、点「全选筛选结果」；资产改状态和标签 | 时间线记录每次改动；导出可下载；列表每页只收到当前页的记录，页脚的总数是筛选结果的总数，「全选筛选结果」选中全部符合条件的记录 | [vulns.md](websocket/vulns.md)、[assets.md](websocket/assets.md) |
| 资产测绘与搜索 | 保存平台和密钥，测试连接，测试搜索密钥 | 密钥不回显；验证结果立即生效 | [discovery.md](websocket/discovery.md) |
| POC | 导入模板；新增订阅源并同步；同步官方 POC | 进度和结果回显 | [pocs.md](websocket/pocs.md) |
| 业务建模（需要模型和 Docker） | 开始建模；查看记录的接口文档、业务实体、API 源码映射、业务逻辑模型和时间线；悬停并复制一个源码位置；导出 OpenAPI 和完整记录；标记已结束、删除；在工程里把「做业务建模」写进任务指令派发 | 没有提交内容的这一轮不留下记录；没有权限校验的接口被标出；页面上没有代码框，源码位置显示为相对记录公共目录的路径，悬停和复制得到完整的绝对路径；执行 Agent、子代理和指挥官都能用 `api_model_read`，子代理和指挥官不能提交 | [modeling.md](websocket/modeling.md) |
| 设备 | 安卓和 iOS 页各操作令牌与监听地址 | 状态实时更新 | [devices.md](websocket/devices.md) |
| 凭证、报告开关、MCP | 启用并验证凭证；开关报告；增删改 MCP 服务器并测试连接 | 验证结果逐条显示 | [credentials-mcp.md](websocket/credentials-mcp.md) |
| 代码情报 | 新建监控、立即检查、查看判定与日志 | 列表和判定结果实时更新 | [code-intel.md](websocket/code-intel.md) |
| 工程模式（需要模型和 Docker） | 新建工程，切换指挥官／任务页，暂停、继续、中止；完成后提问，再追加工作；重启后追问；查看与下载各版总报告 | 两页全宽且切换保留输入草稿；问答保持完成态，执行前检查环境并恢复同一工程；会话上下文持久化；每次完成新增报告版本，历史不覆盖；已结束计划不重启 | [engine.md](websocket/engine.md) |
| 工作链路归属（需要工程任务会话） | 从工程任务会话打开工作链路；再查看普通独立对话 | 工程任务会话显示所属工程汇总，不另建对话链路；独立对话仍显示自己的链路 | HTTP API 工作链路 |
| 插件 | 添加插件主机，安装、启停、配置插件，打开插件界面 | 插件列表、日志和界面正常 | [plugins.md](websocket/plugins.md) |
| 监督（需要模型和 Docker） | 开启监督，观察悬浮窗，停止 | 状态、片段和建议实时出现 | [supervisor.md](websocket/supervisor.md) |

## 已知缺口

iOS 设备页删除令牌时，前端发的 `ios_token_delete` 当前后端没有实现，会提示「未知消息类型」。这是现有后端的缺口，不是新后端的偏差。见 [devices.md](websocket/devices.md)。
