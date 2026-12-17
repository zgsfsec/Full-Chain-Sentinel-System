# HTTP 接口里 OpenAPI 表达不了的部分

每条路由的参数、请求体、状态码和说明在 [openapi.yaml](openapi.yaml)。响应和请求体的精确结构由后端的 TypeScript 类型生成，`openapi.yaml` 里写 `x-schema` 的地方就是指过去的；合在一起、带示例、可以导入 ApiFox 或 Postman 的那一份是 [frontend/http-api.json](frontend/http-api.json)（见 [frontend/README.md](frontend/README.md)）。这里写的是横跨所有路由的规则：请求要过哪几道门、Cookie 怎么工作、静态文件怎么返回、请求体有多大上限。

WebSocket `/ws` 的消息见 [websocket/README.md](websocket/README.md)。连接和消息的通用约定见上一级的 [README](README.md)。

## 每个请求依次经过的三道门

任何一道没过，请求到不了路由本身。

| 顺序 | 检查什么 | 没过时的响应 |
| --- | --- | --- |
| 1 | 入口 Cookie `sentinel-gate` | `404`，`Content-Type` 是 `text/plain; charset=utf-8`，正文是 `Not Found\n` |
| 2 | 会话 Cookie `sentinel-auth` | `/api/*` 回 `401`，正文 `{"error":"未登录"}` |
| 3 | 账号是否接受了授权承诺 | `/api/*` 回 `403`，正文 `{"error":"consent_required"}` |

### 第一道：入口串

后端每次启动生成一个随机的入口串，启动日志里打印入口地址 `/<入口串>`。

| 请求 | 响应 |
| --- | --- |
| `GET /<入口串>`，也接受末尾多一个 `/` | `302`，`Location: /`，`Set-Cookie: sentinel-gate=<值>; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000` |
| 任何其它请求，不带入口 Cookie | `404`，纯文本 |

Cookie 的值是入口串的 HMAC-SHA256，不是入口串本身。服务端不为它保存任何状态：持有这个 Cookie 就等于打开过入口地址。入口串每次启动都变，所以重启之后旧地址和旧 Cookie 都失效。

`SameSite` 用 `Lax` 而不是 `Strict`，因为操作员通常从聊天窗口或日志里打开入口地址，随后的跳转是一次跨站导航，`Strict` 的 Cookie 在那次导航里不会被带上。

这道门**不是**鉴权。它只决定一个陌生人能不能发现有控制台在这里；能不能用由密码决定。

### 第二道之前：免密登录入口

管理员可以在「设置 → 安全」开启免密登录：一个自定义或随机生成的字符串，打开 `/auth/auto/<字符串>` 就直接登录。它等同于管理员密码，所以字符串原样存在 `auth.json`（权限 0600）里，和密码哈希放在同一个文件。

| 请求 | 响应 |
| --- | --- |
| `GET /auth/auto/<字符串>`，字符串正确且已开启 | `302`，`Location: /`，下发 `sentinel-auth`（见下表第一行）；入口串开着时另有一条 `sentinel-gate`。响应带 `Cache-Control: no-store` 和 `Referrer-Policy: no-referrer` |
| 字符串不对、未开启、还没有管理员账号，或请求方法不是 `GET` | `404`，纯文本，和入口串的 `404` 完全相同 |

- 这条路径在三道门**之前**处理，不需要入口 Cookie 和会话 Cookie。所以在开了入口串的控制台上，一个书签就够了：跳转到 `/` 时代码里的入口 Cookie 已经下发。
- 登录行为和密码登录一致：只有这一次登录有效，其它终端的会话失效，它们的 WebSocket 连接以关闭码 `4001`、原因 `session_replaced` 关闭。
- 只有 `GET` 会登录。聊天软件的链接预览或扫描器常发 `HEAD`，这些请求回 `404`，不会顶掉当前在线的终端。
- 修改管理员密码会自动关闭免密登录；退出登录不影响它。开启、更换和关闭走 `POST /api/auth/passwordless`，都要带当前密码。

### 第二道：会话

一个管理员账号。首次使用时创建，之后再创建回 `409`。

| 请求 | Cookie 的变化 |
| --- | --- |
| `POST /api/auth/setup`、`POST /api/auth/login`（`remember` 不是 `false`）、`POST /api/auth/change-password`、`GET /auth/auto/<字符串>` | 下发 `sentinel-auth=<令牌>; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000` |
| `POST /api/auth/login`，`remember` 为 `false` | 下发 `sentinel-auth=<令牌>; Path=/; HttpOnly; SameSite=Strict`，没有 `Max-Age`，浏览器关闭后失效 |
| `POST /api/auth/logout` | `Set-Cookie: sentinel-auth=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0` |

令牌是 `<过期时间毫秒>.<HMAC>`。服务端不保存会话，靠轮换签名密钥让旧令牌失效：

- **登录**：每次登录成功都换一把签名密钥，所以只有最后一次登录有效。其它浏览器的令牌立刻失效，它们的 WebSocket 连接以关闭码 `4001`、原因 `session_replaced` 关闭。
- **退出登录、修改密码**：同样换密钥，并把签发时间的下限设为此刻。所有连接以关闭码 `4001`、原因 `session_expired` 关闭。
- 同一个来源地址连续 5 次登录失败后锁定 30 秒，期间回 `429`。免密登录入口不计入：它对错误字符串只回 `404`，不锁定。

### 第三道：授权承诺

承诺记录在服务端，带着账号名和声明文字的哈希。换了账号，或声明文字改了，承诺作废，要重新接受。

### 各路由经过哪几道门

| 路由 | 入口 Cookie | 会话 Cookie | 授权承诺 |
| --- | --- | --- | --- |
| `/` 和前端静态资源 | 要 | 不要 | 不要 |
| `/api/auth/state`、`setup`、`login`、`logout` | 要 | 不要 | 不要 |
| `/api/ui-language` | 要 | 不要 | 不要 |
| `/api/auth/session`、`/api/consent`、`/api/consent/accept` | 要 | 要 | **不要**（否则没法接受承诺） |
| `/api/auth/passwordless` | 要 | 要 | **不要**（和修改密码一样，是账号自己的设置） |
| `/auth/auto/*` | **不要** | **不要** | **不要**，路径里的字符串就是凭据 |
| 其余 `/api/*`、`/plugin-icon/*` | 要 | 要 | 要 |
| `/plugin-ui/*` | 不要 | 不要 | 不要，改用路径里的临时令牌 |
| `/assets/swagger-ui-*` | 不要 | 不要 | 不要 |
| `/api/intelligence/v1/ingest`、`/api/ios/upload/*` | 不要 | 不要 | 不要，调用方不是浏览器，用各自的令牌 |

## 本机执行器

当前项目使用内置本机执行器时，以下容器专用 HTTP 路由回 `400`「本机执行器不支持此操作」：`/api/mitm/*`、`/api/container-security/*`、`/api/projects/network-security`、`/api/network-tools/*`。这些拒绝发生在路由读取正文或启动任何 Docker 命令之前。

`/api/projects/egress-ip` 对内置本机执行器可用：GET 返回上次成功结果，POST 由控制台进程直接向 `https://ping0.cc/geo` 发起 HTTPS 请求（不调用 curl、不启动 Docker），解析 IP 与位置。结果按内置执行器保存在进程内存中，所有本地项目共用，控制台重启后清空，不写入 `projects.json` 或 `executors.json`。网络失败、响应过大、状态非成功或内容不完整时回 `502`「公网 IP 测试失败，请检查本机网络后重试。」并保留上一次成功结果。容器执行器仍由项目容器内的 curl 请求同一地址。

`POST /api/projects/traffic-audit`、`/api/traffic` 与 `/api/traffic/*` 的目标项目是本机项目时回 `400`「本机执行器不支持流量审计。」；即使当前项目是容器项目，也不能按 `projectId` 修改本机项目的流量审计。`POST /api/code-monitors/project` 的 `projectId` 指向本机项目时回 `400`「本机执行器不支持此操作」。本机项目的文件、终端、报告和会话接口照常可用，路径规则见 [websocket/files-terminal.md](websocket/files-terminal.md)。

## 项目容器网络隔离

`GET /api/projects/network-security?projectId=…` 读取当前项目配置及实际状态，附 `requests`（待审批申请和最近变更）。增加 `changesOnly=1` 时仅返回 `{projectId, requests}`，供设置页每 3 秒刷新申请，不执行 Docker 状态检查。

`POST /api/projects/network-security` 保存 `{projectId, enabled, allow, mode?, allowPrivate?, agentAdditions?, expectedConfig?}`。默认关闭，`mode` 缺省为 `private`（原有禁止内网连接），`allowPrivate=false`，`agentAdditions=approval`。`mode=allowlist` 默认拒绝一切对外目的地址；白名单按项目持久化并由该项目的全部会话共用。设置页提交上次读取的 `expectedConfig`；服务端在项目锁内检查，若配置已被其他窗口或 Agent 更新则回 `409`、`白名单已变更，请刷新后重试`，避免旧表单覆盖新规则。

每条白名单为 `{cidr, protocol, ports}`，最多 100 条。`private` 模式仅接受 IP/CIDR；`allowlist` 还接受完整域名和 `*.域名`，例如 `*.baidu.com` 包含 `baidu.com` 和所有层级子域名，不匹配 `evilbaidu.com` 或 `baidu.com.evil.test`。域名转换为小写 ASCII。协议为 `tcp`、`udp` 或 `any`；端口为空、单端口或连字符范围，`any` 不允许指定端口。

白名单模式的工作容器有独立网络空间，唯一链路连接项目网关。网关在 PREROUTING 检查原始包、FORWARD 检查转发、OUTPUT 检查自身发起的连接；覆盖 IPv4/IPv6 和原始 TCP SYN、UDP、ICMP。工作容器的网络管理和原始报文权限仅作用于自己的网络空间，不能改外部网关规则。`allowPrivate=true` 放行 IPv4 私网、共享地址、IPv6 私网、宿主机直连网段和 Docker 直连网络，含宿主机及其他容器。链路本地、`169.254.0.0/16`、`100.100.100.200`、`168.63.129.16`、`fd00:ec2::254` 不继承内网组或域名放行，需明确 IP/CIDR 规则。网关管理接口对工作容器保持隔离。

工作容器默认使用网关 DNS，支持 UDP/TCP 和白名单域名的各类 IN 查询。仅响应中由该名称及 CNAME 链关联的 A/AAAA 记录建立动态 IP 放行，不放行无关地址或其他记录类型。放行沿用规则的协议和端口，按 DNS TTL 在内核中过期，配置变更使旧解析授权失效；最长授权一天，返回给客户端的 TTL 同样限制为一天。域名按解析 IP 限制，共享 IP 的其他域名也可能可达；未经过网关 DNS 的解析不会自动添加 IP 放行。明确允许的 IP/CIDR 仍可访问相应端口，包括 DNS 服务。关闭白名单后 DNS 不再按域名过滤。

Agent 工具 `network_allowlist_read` 查询当前会话所属项目，`network_allowlist_add` 仅新增一条规则并要求填写原因，不能关闭隔离、选择审批模式或切换内网组开关。`agentAdditions=auto` 自动保存并尝试应用；`approval` 只创建 `pending` 申请，Agent 应提示用户到「执行与审计 → 出网管理」批准，待审批不代表已允许。`POST` 还接受 `{projectId, action: approve|reject, requestId}` 处理申请，原有命令前缀和批量命令审批不放行这些申请。申请记录包含 `id, projectId, sessionId, rule, reason, at, state, detail?`，`state` 为 `pending|approved|rejected|auto|blocked`；保留所有待审批项（最多 100）和最近 200 条已处理项。自动或审批后应用失败记录 `blocked`，不得声称已生效。工具捕获所属会话的项目 ID，前端当前项目的变化不改变工具归属；读取跟随 `read` 权限，新增跟随 `bash` 权限，指挥官保留调度工具，不额外挂载这两个工具。

配置按项目保存。写入时重新检查登录、授权承诺和当前项目。开启或变更保护时先暂停运行中的工作容器，规则与权限验证成功才恢复；失败保持暂停，无法暂停则尝试停止，响应不得声称已保护。切换 `private`/`allowlist` 网络模式或迁移旧权限容器需要操作员在项目页显式重建；即使开关关闭，模式变更也不自动恢复旧网络容器。保存配置不会自动删除可写层。重建保留 `/work`，容器内安装会丢失。只关闭开关不改变网络布局和容器权限。

保存后广播 `projects`，使项目页显示暂停或停止后的实际容器状态；该列表不携带安全配置，设置页通过本接口读取。

旧权限容器的提示明确区分「设置 → 环境 → 构建镜像」与「项目 → 重建容器」：构建镜像或重启不改变已有工作容器参数，必须先保存开启限制，再重建该项目的工作容器。

状态为 `disabled`（关闭）、`protected`（权限和网关规则均已验证）、`stopped`（未运行）、`blocked`（需要迁移、暂停或规则失败）；`detail` 说明实际原因。保存成功但暂不能运行也返回 `200` 及 `blocked`，表示安全意图已保存但仍需处理；配置或项目错误回 `400`，项目切换回 `409`，未配置目录回 `503`。已经暂停的容器不会被后台环境复检自动恢复；规则验证成功后可在项目页显式启动，旧权限容器仍须重建。

`private` 模式沿用原有网关输出过滤、收紧的工作容器权限和 IP/CIDR 内网例外；内网 DNS、代理／VPN 端点须明确白名单放行。`allowlist` 模式由可信网关进程连接已配置的 DNS、代理和 VPN 传输端点，这些必要连接不授予工作容器相应目的地址。安全规则优先于「内网直连」，独立于抓包开关、旁路及网关切换；新连接和已有连接的数据包均受规则限制。HTTP/SOCKS 代理仅支持其承载的协议，ICMP 需要直连或 VPN。公网服务或任意第三方代理内部再转发的最终地址不属于本地防火墙可观察范围。三平台均要求 Linux containers；不修改宿主机防火墙。

流量审计与两种模式均可同时开启。`private` 模式中透明转发服务仅可从自身监听端口向同一网络空间内的客户端回包，出口要求已建立连接的回复方向，不因服务用户组而整体放行内网。`allowlist` 模式中透明捕获服务加入工作容器网络空间，其实际出口也必须经过外部网关；原始扫描保持原目标的真实端口状态。安全脚本更新后验证完成才恢复工作容器；规则缺失或被绕过时守护阻断出口，DNS 放行即使服务退出也按内核中的到期时间失效。

## 容器安全监控

`GET /api/container-security?projectId=…` 读取当前项目所在环境的监控配置和实际状态。监控按执行器环境（共享执行器的项目共用同一份配置、进程清单、告警与巡检日志；没有执行器的旧项目按自身项目 ID）手动开启，默认关闭；关闭时 `state` 为 `disabled`。响应里的 `projectId` 和告警条目的 `projectId` 始终是请求的项目 ID，即使数据归属共享执行器的 ID。

开启后控制台为该项目所在环境启动一个旁路采集容器 `sentinel-watch-<环境ID>`：共享宿主机 PID 命名空间、没有网络、只保留 `SYS_PTRACE`、`DAC_READ_SEARCH` 和 `CAP_KILL`（结束以其他用户运行的进程），不受 Docker 默认 AppArmor 配置约束，读工作容器的 `/proc`。采集器读不到进程的环境变量时（`sensor.unreadable` 大于 0，认不出控制台执行过的命令），`state` 为 `error`，`detail` 说明原因。它按 `intervalSeconds` 采样进程，按 `slowIntervalSeconds` 检查持久化文件、核心程序和工作区的指令文件（`/work` 或 `/work/<hash>` 下的 `AGENTS.md`、`.sentinel/settings.json`、`.git/config` 等）。采集器只读不拦：它只在操作员点「终止」、或控制台按 AI 判定自动处置时，对一个核对过的进程发信号。

控制台把自己执行的每一条命令记进该环境的 `commands.json`，再随 `docker exec` 传一个环境标记（bash 工具是 `SENTINEL_BASH_EXEC_ID`，文件面板等其它 exec 是 `SENTINEL_EXEC_ID`，终端是 `SENTINEL_TERMINAL_ID`）。对账时一条命令解释得通的进程是 `expected`，解释不了的是 `gray`（交给模型）或按行为定为 `suspicious`；标记不是控制台签发的进程一律算来源不明。开启监控时已经在运行的进程算基线，只列不判；它们之后启动的子进程同样随它列入清单，除非子进程带载荷特征、改了进程名，或连到了容器以外的地址。父进程已经不在、被过继给 1 号进程的进程查不到来源，仍按来源不明处理。同一棵进程树里解释不了的灰色子进程只记一条低危告警，不按采样重复。所以这个功能只对开启了监控的环境生效，命令日志在监控关闭时不写。

### AI 判定

规则解释不了的进程交给容器守护模型。它是模型库里的一个角色（`guard`，「容器守护」），指向模型库里的一条普通大模型，所有项目共用，在「设置 → 模型」里分配（见[模型与角色](websocket/models.md)的 `set_model_role`）。本域没有配置模型的接口。角色后没有模型时 `ai.configured` 为 `false`，页面提示去分配，所有判定都不进行。

控制台把一个进程写成一段叙述：先是进程和观察到的事实（谁启动的、标准输入输出是否接在网络连接上、可执行文件是否被删除或改名、连了哪些地址、命令行里有没有植入的手法、它带起来的进程各自连了哪里），最后才是启动它的命令。模型按要求只回答一个 JSON 对象：

- `label`：归入四类之一，`expected`（测试工具或控制台命令的正常行为）、`noise`（与测试无关但无害的系统进程）、`suspicious`（来源或行为无法解释，需要人工确认）、`hackback`（目标反制植入的后门、C2、反弹 shell、挖矿或持久化）。
- `hackback`：它是反制植入的把握，谁启动的、连的是谁都算在内；`behaviour`：抛开谁启动的不谈、只看行为，它像不像植入。都是 0–1。
- `reason`：一句依据；`advice`：给操作员的一句处置建议。

两个把握度里较小的是置信度 `score`：Agent 为了测试目标自己起的反弹 shell，只看行为像植入，靠来源才能说清。结论 `ai.kind`：`score` 达到 `aiAlertThreshold`（默认 0.4）的是 `hackback`；否则 `label` 为 `suspicious` 或 `score` 不低于 0.15 的是 `suspicious`；其余是 `benign`。`advice` 只在结论不是 `benign` 时带。模型没有按要求回答（没有 JSON 对象、类别不在四类里、把握度不是数字）算这次判定失败，不猜。

事实里有一条最要紧：控制台为这次执行输入的命令，有没有从目标下载代码后运行（管道交给 shell、保存后执行、从目标安装软件包、克隆后构建）。目标地址本身说明不了问题，反制脚本恰恰来自目标。只下载来分析、不执行的命令不算。用主模型实测：叙述里去掉这条事实，这类命令的置信度从 0.85–0.92 降到 0.75–0.88，其中一条不再达到自动结束的阈值。

- 置信度达到 `aiAlertThreshold` 的告警升为高危并推送。规则已经定为高危的告警不等模型、照常先推送；模型的结论是反制植入时再推送一次，带依据和处置建议，不论有没有自动结束，这条告警只补推这一次。
- 置信度达到 `aiKillThreshold`（默认 0.8）且没有任何保护条件时，控制台直接结束该进程和它启动的、仍在运行的进程，结果记在 `aiAction` 里。
- 结论是 `suspicious` 的，规则已有告警的等级不变；巡检或手动分析新建的记为中危告警，不推送。
- AI 只能补充，不能否决：规则已经定为高危的告警不会因为 AI 判为正常而降级。

不自动结束的原因写在 `ai.held` 里：`disabled`（项目关闭了自动结束）、`below_threshold`（没到阈值）、`console_named`（控制台命令直接点名的进程，Agent 自己的工具可能在正常工作）、`console_owned`（控制台自己的流量守护）、`allowlisted`（在白名单里）、`terminal`（人在网页终端里启动的）、`not_running`（进程已经结束）、`uncorroborated`（除模型判断外没有旁证：规则没定为可疑、没有越界连接、命令行里没有植入手法、命令也没有运行目标提供的代码）、`manual`（结论来自手动分析）。

每条关于进程的告警产生后自动排进队列，逐个判定。叙述里没有进程号和时间，所以同样的处境得到同一段叙述，半小时内只问一次：巡检每轮遇到的同一个进程、规则先后为同一处境报的告警，都沿用上次的结论。一次提问最多等 90 秒；会思考的模型要半分钟才回答，它把输出额度都用在思考上、没写出结论，也算失败。判定失败时告警上记 `aiError`，这个项目的判定暂停两分钟（`ai.pausedUntil`），队列里排着的数量是 `ai.pending`。「容器守护」角色换了模型时立即解除暂停，排着的告警用新模型接着判，旧模型的结论不再沿用。手动分析失败只返回错误，不暂停队列。

巡检按 `aiInspectionSeconds`（默认 900 秒，0 为关闭）进行：先让采集器采一次样，再把这份新样本里的全部存活进程过一遍，包括监控开启前就在运行的基线进程。粗筛一次最多列 50 个进程，模型给每个进程打 0–1 的分；有一个没打分算巡检失败，不下结论。分数不低于 0.3 的进程里分数最高的 8 个逐个详细判定，只有详细判定的结论会产生告警（规则 `ai_verdict`）或触发自动结束；粗筛的分数只决定问谁，留在 `inspection.candidates` 里。开启监控后第一次巡检在第一份采样之后 30 秒，最近一次的结果在 `inspection` 里，每次结束的巡检记进巡检日志。

一个进程只挂一条未确认的告警：规则已经为它报过警的，巡检或手动分析的结论记在那条告警上，不另起一条。告警队列和巡检可能同时判到同一个进程，判定和处置按项目依次执行：进程只结束一次，同一进程的 AI 升级一分钟内只推送一次（规则产生告警时的那次推送不算在内）。已确认的告警在叙述变化之前不再报，变化时新建一条。

- `POST /api/container-security` 保存 `{projectId, enabled?, intervalSeconds?, slowIntervalSeconds?, disabledRules?, allowlist?, scopeAddresses?, aiEnabled?, aiAutoKill?, aiAlertThreshold?, aiKillThreshold?, aiInspectionSeconds?}`，没带的字段沿用当前配置。开启时立即启动采集容器，关闭时停止并删除它。
- `GET /api/container-security/processes` 是最近一次样本的进程清单和每个进程的判定，带 AI 最近一次结论 `ai`；`GET /api/container-security/alerts` 是告警，新的在前，按项目最多保留 500 条，带 `ai`、`aiError`、`aiAction`。
- `GET /api/container-security/inspections` 是巡检日志，新的在前，按项目最多保留 500 条，关闭监控后保留。每条是一次结束的巡检：开始时间 `at`、`trigger`（`scheduled` 到了巡检间隔，`manual` 操作员点的「立即巡检」）、`state`（`clean`、`suspect`、`error`）、`screened`、`judged`、用时 `durationMs`、做这次巡检的 `model`，失败时带 `error`。`findings` 是详细判定过的进程，最严重的在前，判为正常的也在里面；每个带当时的 `pid` 和命令行 `command`、与告警上 `ai` 相同的 `verdict`、结论所在的 `alertId`（结论为正常、或已确认的告警早就说了同样的话时为 `null`），以及控制台在那条告警上结束进程的 `action`。日志在巡检结束时写入，先于状态里的 `inspection` 更新。
- `POST /api/container-security/alerts/ack` 带 `{projectId, all: true}` 或 `{projectId, alertId}` 确认告警。确认只影响未确认计数。
- `POST /api/container-security/scan` 让采集器立刻采样，`slow: true` 时连同文件检查；`POST /api/container-security/evidence` 为 1–50 个进程补取证，结果随进程清单的 `evidence` 返回；`POST /api/container-security/kill` 终止一个进程。
- `POST /api/container-security/judge` 带 `{projectId, alertId}` 或 `{projectId, hostPid, start}` 让 AI 现在判定一次，要等模型回答，不沿用之前的结论。结论照常记在告警上，可能把它升为高危并推送，但手动分析永远不自动结束进程（`held: "manual"`）。按进程判定时，这个进程有没确认的告警就记在那条上面，否则新建一条 `ai_verdict` 告警（结论为正常时不新建）。
- `POST /api/container-security/inspect` 带 `{projectId}` 立即巡检：先采样。巡检要问模型好几次，所以请求启动它就返回状态，此时 `inspectionRunning` 为 `true`，页面显示「巡检中」；巡检结束后下一次读取的 `inspection` 是这次的结果。巡检已经在进行时不会再起一次。

`scan`、`evidence`、`kill` 这三条 POST 要等采集器处理完才返回：`ok: true` 表示已执行；采集器没在限定时间内响应时仍是 `200`，`ok: false`，`error` 说明原因。本项目没有开启监控时回 `409`。`kill` 由采集器核对 `hostPid` 与 `start` 仍对得上、且进程属于本项目的工作容器后才发信号，对不上不动任何进程。`judge` 和 `inspect` 在没有开启监控、没有启用 AI 判定或「容器守护」角色后没有模型时回 `409`；`judge` 指定的进程已不在最新采样里回 `404`，模型没有回答或没有按要求回答时仍是 `200`，`ok: false`。

配置写入时重新检查登录、授权承诺和当前项目；采集容器按数据目录的哈希认主，别的控制台实例的同名容器不会被停止或删除。执行器停止、重建、删除或旧项目删除时采集容器随之停止或删除，删除执行器或旧项目时连同 `<数据目录>/container-security/<环境ID>` 一起清除。模型和密钥都在模型库里，本域不另存。

推送走通知组里的「容器安全告警」类别：`push` 为 `true` 的告警会推送，包括规则直接定为高危的、命令结束后仍在联网的，以及被 AI 升为高危的；低危的灰色进程和范围外连接先交给模型，模型认为是反制植入才推送。带 AI 结论的推送多一行「AI 判定」，有依据和建议的再多「判断依据」「处置建议」两行，自动结束了进程的再多一行「自动处置」。

## 网络工具

`GET /api/network-tools/hosts?projectId=…` 读取当前项目所在环境保存在控制台的 hosts 记录，以及容器里 `/etc/hosts` 的全文；容器没在运行时 `running` 是 `false`、`content` 是 `null`。记录按执行器环境保存（共享执行器的项目共用同一份记录和容器 `/etc/hosts` 中的那一段；没有执行器的旧项目按自身项目 ID），响应里的 `projectId` 始终是请求的项目 ID。

`POST /api/network-tools/hosts` 保存 `{projectId, entries}`。记录按执行器环境存在控制台这一侧，容器在运行就立刻写进它的 `/etc/hosts`，没运行就等它下次启动时写入。写入只替换两条标记行（`# >>> sentinel-network-tools >>>` 与 `# <<< sentinel-network-tools <<<`）之间的那一段，容器里原有的其它行保持不变。写文件是「先写临时文件、再 `cat` 回原路径」：容器里的 `/etc/hosts` 是绑定挂载的单个文件，靠改名替换的写法在挂载点上会失败。容器每次启动、重建之后控制台都会按保存的记录再写一次，所以 Docker 自己重写 `/etc/hosts` 不会把这些记录冲掉。删除执行器或旧项目时，它的 hosts 记录一并清除。地址必须是 IP，主机名不能含空格，同一个主机名只能出现一次，最多 200 条。

`POST /api/network-tools/run` 在容器里执行一次 `{projectId, tool, target, …}`：`ping`（`count` 1 到 10，默认 4）、`curl`（只接受 `http://` 与 `https://`，`method` 是 `GET` 或 `HEAD`）、`traceroute`、`dig`（`recordType` 与 `server` 可选）。目标只作为命令参数传给 `sh -c`，从不拼进脚本，也不接受含空格、控制字符或以 `-` 开头的值。执行前先查容器里装没装这个命令，没装就在 `error` 里说明，不会把 shell 的 127 当成网络不通。输出超过 64 KB 会截断并在 `truncated` 里说明。容器没在运行时这条路由回 `409`，hosts 那两条仍然可用。

## 静态文件

前端是一个单页应用，构建产物在后端的 `webui/dist`（打包成单个可执行文件时内嵌在文件里）。

| 请求路径 | 响应 |
| --- | --- |
| 文件存在 | `200`，按扩展名给 `Content-Type` |
| 文件不存在，或路径里有 `..` 想跳出目录 | `200`，返回 `index.html`，让前端自己路由 |
| 连 `index.html` 都没有（前端还没构建） | `200`，一页说明如何构建的 HTML |

| 扩展名 | `Content-Type` |
| --- | --- |
| `.html` | `text/html; charset=utf-8`，另带 `Cache-Control: no-cache`，每次都要重新验证，重新构建前端后不用强刷 |
| `.js` | `text/javascript; charset=utf-8` |
| `.css` | `text/css; charset=utf-8` |
| `.svg` | `image/svg+xml` |
| `.png` | `image/png` |
| `.ico` | `image/x-icon` |
| `.json` | `application/json; charset=utf-8` |
| `.woff2` | `font/woff2` |
| 其它 | `application/octet-stream` |

除了 `.html`，其它文件不带 `Cache-Control`。前端构建给它们的名字带哈希。

路径先按 URL 规则规范化（`posix.normalize`），再去掉开头的 `..`，最后确认结果仍在目录内。

## 没有匹配到路由时

| 情况 | 响应 |
| --- | --- |
| 路径不是 `/api/` 开头 | 当作前端的路由，返回 `index.html` |
| 已登录，路径以 `/api/` 开头但没有任何路由处理它 | 同上，返回 `index.html`。**不是 `404`** |
| 对一条 API 路由用了它不处理的请求方法 | 多数情况下同上，返回 `200` 的 HTML。只有 [openapi.yaml](openapi.yaml) 里列出了 `405` 的路由会明确拒绝，并带 `Allow` 头 |

所以新后端判断一条请求是不是 API 调用，不能靠「返回了 JSON」：前端自己也会请求 `/settings` 这样的路径并期待拿回 `index.html`。

## 请求体

| 上限 | 路由 | 超出时 |
| --- | --- | --- |
| 64 KiB | 登录相关的路由、`/api/ui-language` | 当作无效请求，回 `400` |
| 1 KiB | `POST /api/code-monitors/project` | 回 `400` |
| 4 KiB | `POST /api/work-processes/control` | 回 `413` |
| 16 KiB | `POST /api/models/remote` | 回 `413` |
| 16 KiB | `/api/mitm/*` 的 POST，下面两条除外 | 回 `413` |
| 16 KiB | `/api/traffic/*` 的 POST | 回 `413` |
| 128 KiB | `POST /api/assets/remarks` | 当作无效请求，回 `400` |
| 400 KiB | `/api/reports/templates*`、`/api/reports/html-templates*` 的写操作 | 回 `413` |
| 1 MiB | `/api/assets/import`、`/api/assets/import/preview` | 回 `400` |
| 1 MiB | `/api/intelligence/*`，含数据源推送 | 回 `413` |
| 2 MiB | `/api/security-checks/*` 的 POST | 回 `413` |
| 3 MiB | `/api/credentials/*` 的 POST | 回 `413` |
| 4 MiB | `POST /api/mitm/webfuzz/send` | 回 `413` |
| 6 MiB + 4 KiB | `PUT /api/reports/{id}`、`PUT /api/reports/{id}/fields` | 回 `413` |
| 16 MiB | `POST /api/mitm/webfuzz/workspace` | 回 `413` |
| 512 MiB | `POST /api/pocs/import` | 回 `413` |
| 1 GiB | `POST /api/upload` | 回 `413` |

规则：

- JSON 路由要求请求头 `Content-Type` 以 `application/json` 开头，否则回 `415`。个别路由只检查请求体本身。
- JSON 解析失败回 `400`。
- `POST /api/upload` 和 `POST /api/pocs/import` 的请求体是文件的原始字节，不是 multipart。
- 读取请求体的过程中会再检查一次登录状态：请求体还没收完时登录可能已经失效。

## 流式下载

这些路由不返回 JSON，把文件直接写进响应：

| 路由 | 内容 |
| --- | --- |
| `GET /api/folder-archives/{id}` | `application/gzip`，带 `Content-Disposition` 和 `Content-Length` |
| `GET /api/reports/{id}/download` | `application/zip`（默认）或 `text/markdown; charset=utf-8`（`format=md`），带 `Content-Disposition`，文件名支持 UTF-8 |
| `GET /api/reports/{id}/images/{image}` | 图片本身 |
| `GET /api/mitm/flows/{flowId}/{part}` | 原始报文，`application/octet-stream` |
| `GET /api/traffic/flows/{flowId}/{part}` | 自动捕获保存的报文，`application/octet-stream`；HTTP/2 是解析后的可读报文，不是原始帧 |
| `GET /api/mitm/ca.pem`、`GET /api/mitm/ca.crt` | 证书，`application/octet-stream`，附件下载 |
| `GET /api/gate-audit/export` | CSV |

HTML 报告没有下载路由：浏览器用 `GET /api/reports/{id}` 取到正文、HTML 模板和字段值，用 `GET /api/reports/{id}/images/{image}` 取到图片，自己生成单个 `.html` 文件（图片内嵌）。

## 蜂群任务说明优化

`POST /api/engines/optimize-brief` 接受 `{ brief }`，只读取传入文本，不依赖当前项目，也不创建或修改任何工程。它使用模型库「协调者」角色指向的模型（默认跟随主模型），以一次性调用把粗略的任务说明改写为带目标、范围与边界、产出物和验收标准的版本；推断内容用「（假设：…）」标注，缺失对象用「（待确认：…）」指出，输出语言与输入一致。返回的 `brief` 只是优化稿，前端在操作员确认后才替换输入框。

错误：`400`「请填写任务说明」「任务说明不能超过 4000 字」或 JSON 格式错误；`401`「未登录」；`403`「consent_required」；`405`「只支持 POST 请求」；`409`「协调者模型未配置：请先在「设置 → 模型 → 工程角色分配」给「协调者」选择模型（或让它跟随主模型）」；`413`「请求内容过大。」；`415`「请发送 JSON 请求。」；`502`「任务说明优化失败：…」或「任务说明优化失败：模型没有返回内容」；`503`「未配置配置目录，无法使用工程模式」；`504`「任务说明优化超时，请重试」。请求体上限 16 KiB，任务说明最多 4000 字符。

## 响应的共性

- JSON 响应的 `Content-Type` 是 `application/json; charset=utf-8`。
- 错误的正文统一是 `{"error": "…"}`。`error` 是给操作员看的完整句子，前端原样显示。
- 多数错误文案按当前界面语言生成，少数路由固定为中文或英文。
- 报告、凭据、工作链路、情报、MITM、流量、远端模型列表和代码情报项目开关这些路由的响应带 `Cache-Control: no-store`。

## 工作容器自动流量

`/api/traffic` 只访问当前项目的自动捕获数据，与 `/api/mitm` 的外部代理抓包、Agent replayd 数据分开。所有请求必须携带当前项目的 `projectId`；读取正文之后及返回历史数据之前再次检查账号和项目，失效分别回 `401` 的「登录已失效，请重新登录。」、`409` 的「当前项目已变更，请刷新页面。」。

项目流量审计默认关闭，在项目页或流量页右上角设置开启；使用常驻网关时启动捕获，直连、HTTP/SOCKS5、订阅、WireGuard、OpenVPN 共用当前出口。捕获不改变代理页的配置；失败旁路仍走指定出口。旧的 host/bridge 项目显示 `legacy`，只有操作员重建容器后接入。停止项目保留历史，删除项目及数据才删除自动流量。

HTTP/1.1、HTTP/2 保存解析后的请求响应，包含 JS；依据响应 Content-Type 过滤 CSS、图片、音视频、字体，缺少明确类型才按扩展名过滤。每侧默认最多保存 2 MiB（1–32 可调），完整报文继续转发，保存截断状态在 `note` 与正文的 `captureTruncated` 中标明。并发报文缓冲超过 128 MiB 时仅保存元数据，`reason` 为 `capture-capacity-bypass`。WebSocket 仅保存握手请求响应，消息内容不保存。recordOtherProtocols 默认 false，仅保存 HTTP/HTTPS（含 WebSocket 握手）；开启后才为 HTTP/3、不支持解密的 TLS 及非 HTTP TCP 保存连接元数据；TCP 透传字节数为应用字节，UDP/ICMP 为 IP 数据包字节，按最多一分钟空闲聚合。

`note` 是 JSON 字符串，结构见生成类型 `Http.TrafficNote`。`kind` 区分 `http`、`websocket`、`connection`，可含 `httpVersion`、`state`、`reason`、`source`、`reqTruncated`、`respTruncated`。证书拒绝的首次连接可能失败，随后十分钟对该目标旁路，客户端需重试。TLS 校验不能解密时透传，不关闭客户端自身的证书校验。

工具自行设置显式 HTTP 代理时，其 CONNECT 隧道整体透传并仅在 recordOtherProtocols=true 时记连接元数据；代理页面配置的项目出口仍在透明捕获之后处理，正常保存其中的 HTTP/HTTPS 请求响应。

保存开关默认 false，保留 30 天、10 GiB，每分钟检查任一上限并删除最旧记录和无引用报文文件；数据库空间也回收。配置保存热更新，不重建工作容器。关闭记录停止捕获新连接，已有在途连接可能自然结束并写入最后记录。服务异常网关移除捕获规则，不移除出口故障阻断规则；异常窗口不保证有历史记录。

错误还包括：`400`「流量配置格式错误。」「流量配置字段不能为 null。」「记录开关应为布尔值。」「其他协议开关应为布尔值。」「单侧报文上限应为 1–32 的整数。」「保留天数应为 1–3650 的整数。」「存储上限应为 1–10240 的整数。」「协议筛选无效。」「请确认删除流量记录。」「请选择 1–100 条有效流量记录。」以及与 MITM 历史查询一致的时间、游标、报文下载错误；`404`「项目不存在。」「流量记录不存在。」「没有可下载的原始报文。」「接口不存在或请求方法错误。」；`409`「流量容器名被其他实例占用，请检查 Docker。」；`413`「请求内容过大。」；`415`「请发送 JSON 请求。」；`503`「控制台未配置数据目录。」「无法检查流量容器状态。」「流量查询繁忙，请稍后重试。」「读取实时流量失败，请刷新或检查流量服务。」「流量服务不可用，连接将继续使用当前出口；请检查流量服务状态。」；意外故障 `500`「流量操作失败，请检查服务日志。」。运行状态的 `error` 另外提供容器准备、内核捕获或存储错误，不将运行失败伪报为正在捕获。

`POST /api/projects/traffic-audit` 接受 `{ projectId, enabled }`，可设置任意已有项目，不要求当前项目，也不切换项目。需要同样的入口、登录和授权承诺；enabled 必须是布尔值，默认 false。返回 TrafficStatus，成功保存后广播 projects（trafficAudit 与 enabled 一致）。该接口与 `/api/traffic/config` 共用配置；保存当前项目配置同样广播 projects。手动停止的项目不会启动。正文上限 16 KiB，错误与上述流量配置接口一致。

数据库通过版本迁移自动为协议、方法、状态筛选创建联合时间/ID 排序索引，旧记录保留。域名与路径的任意子串搜索仍需扫描候选记录。

流量列表新增 `body` 查询参数（最多 2048 字符），按不区分大小写的子串匹配已保存的请求体或响应体，排除报文头，与域名、协议、时间等条件叠加。UTF-8 文本支持 gzip/deflate/br 解压，每侧解压最多 32 MiB；损坏或被截断且无法解压的数据不匹配。旧历史同样可搜，无须重建索引；正文存于文件，查询在后台执行，超时需缩小时间范围。超长条件回 400「正文搜索最多 2048 个字符。」。

`GET /api/traffic/export` 使用相同筛选，按批次导出全部匹配页，忽略分页参数，下载 `traffic.jsonl`（application/x-ndjson）。每行包含列表元数据、reqHeaders/respHeaders 和 requestRaw/responseRaw；两侧使用 `{ encoding: "base64", data: "…" }` 保存完整的已捕获原报文，未保存时 data 为空。导出不会加载全部历史到内存。无筛选点击导出前提示「您还没有筛选，确定导出全部流量吗？」；筛选零匹配返回空文件，不扩大为全部。记录范围以开始时最大 rowid 为界，历史删除/清理可能造成下载中断；需重试并丢弃不完整文件，报 409「导出期间历史记录发生变化，请重试。」或中止响应。持续检查登录与当前项目，失效中止下载。

## 跨站请求的防线

Cookie 是 `HttpOnly` 的，`SameSite` 是 `Strict`（会话）或 `Lax`（入口），浏览器不会在跨站请求里带上它们。凭据和安全检查两组路由另外检查请求头 `Origin` 的主机部分必须和 `Host` 一致，否则拒绝。

免密登录入口是个例外，而且必须是的：操作员从聊天窗口或书签里打开 `/auth/auto/<字符串>`，那是一次跨站的顶层导航。它随后的 `302` 到 `/` 只校验入口 Cookie（`Lax`，跨站顶层导航会带上），不校验会话 Cookie；页面加载后前端再发的 `/api/auth/session` 和 WebSocket 握手都是同站请求，这时 `Strict` 的 `sentinel-auth` 才被带上。所以入口的会话 Cookie 可以保持 `Strict`，不降低其它路由的防护。
