# 全链哨兵 Full Chain Sentinel System

**简体中文** | [English](README.en.md) · **版本 2.3.10**

知攻善防实验室出品，基于 [pi](https://github.com/earendil-works/pi) 的授权渗透测试 Agent。通过中英文 Web 控制台，统一管理 Web、小程序与移动端测试、项目环境、审批和证据。

> **仅用于已获得书面授权的目标。** 自动执行模式可运行任意命令，使用者须自行承担操作后果。使用前请阅读[授权声明与安全边界](docs/security.md)。

[交流群](#community) · [快速开始](#quick-start) · [核心能力](#capabilities) · [MCP 使用教程](docs/mcp.md) · [常见问题 Q&A](#faq) · [文档导航](#documentation) · [许可](#license)

<a id="community"></a>

## 全链哨兵交流群

加入交流群请在打招呼内容中备注 **「全链哨兵」**。

<p>
  <img src="images/community-contact-1.png" width="260" alt="全链哨兵交流群入口一" />
  <img src="images/community-contact-2.png" width="260" alt="全链哨兵交流群入口二" />
</p>

[社区说明与致谢](docs/community.md)

---

<a id="quick-start"></a>

## 快速开始

### 1. 下载并启动

使用容器执行器时先安装并启动 Docker；内置本机执行器不需要 Docker 镜像。从 [Releases](https://github.com/zgsfsec/Full-Chain-Sentinel-System/releases) 选择与你的系统和架构匹配的压缩包。

Linux x64 示例：

```sh
tar -xzf sentinel-web-linux-x64.tar.gz
cd sentinel-web
chmod +x sentinel-web
./sentinel-web
```

Windows 解压 `sentinel-web-windows-x64.zip` 后，在 PowerShell 运行 `.\sentinel-web.exe`。请保留程序旁的 `replayd/` 目录。

### 2. 完成初始化

打开启动日志中的**完整入口地址**，设置账号密码并确认授权声明。在「设置 → 环境」准备工具镜像，在「设置 → 模型」添加端点并分配主模型，然后创建项目。

新建项目时可选择容器执行器（工作容器与常驻网关，切换代理无需重建工作容器）或内置「本机」执行器。本机执行器以运行 pi 服务的系统用户身份直接使用宿主 Shell 与已安装工具，所有本地项目共用；没有沙箱和回滚，文件和命令不受项目目录限制，代理、流量审计、MITM、容器安全监控与容器启停等容器能力不可用。创建本机项目和跨执行器类型切换前会要求确认风险。

可在「设置 → 安全」为当前项目开启「禁止内网连接」，默认关闭。开启后限制容器访问内网、宿主机、其他容器和云元数据地址，可按 IP/CIDR、协议和端口添加例外。旧容器需显式重建以收紧权限，`/work` 保留，其余安装会清除；macOS、Linux、Windows 均要求 Linux 容器。详见[安全边界](docs/security.md)。

辅助模型角色可以先跟随主模型，再按需为守门、漏洞评审等角色选择独立模型。「测试连接」通过 pi SDK 发起一次最小流式调用，使用已保存的协议、鉴权、自定义请求头和兼容配置；修改配置后先保存再测试。

### 3. 开始测试

在对话中描述授权范围和目标，默认使用审批模式。移动端测试需先接入设备，再启用当前会话的对应工具。

按任务需要开启额外能力：项目页的「流量审计」、对话中的「凭据中心」「报告中心」「工作链路」。流量审计和凭据访问默认关闭；报告需要先选择类型和模板。接入外部工具见 [MCP 使用教程](docs/mcp.md)。

[安装部署与启动参数](docs/deployment.md) · [源码运行](docs/deployment.md#section-3) · [使用指南](docs/usage.md) · [设备接入](docs/mobile.md)

---

<a id="capabilities"></a>

## 核心能力

以下截图来自源码运行的完整控制台，使用独立本地项目、真实后端与 Docker 容器。报告模板相关截图更新至 **v2.3.4**，其余截图保留各自记录的版本；没有记录或未接入设备的页面按实际状态展示。[截图来源与更新方式](images/screenshots/README.md)。

### 1. 项目概览

汇总当前项目的运行任务、待审批项、漏洞与会话；从最近会话、运行状态和漏洞分布进入具体工作。

![项目概览](images/screenshots/dashboard.png)

### 2. 对话与持续目标

流式展示回复、思考与工具过程，支持会话分支、文件、终端和子代理。在输入区选择审批模式、预设 Agent、监督及设备工具；持续目标在自动执行、AI 审批或规则模式下续跑。

![对话工作台与工具入口](images/screenshots/chat.png)

### 3. 项目与代理

项目隔离工作目录、会话与漏洞记录。新项目可以使用 Kali 工作容器和常驻网关，也可以使用内置本机执行器直接运行在宿主上；代理页管理 SOCKS5/HTTP、订阅、WireGuard 与 OpenVPN，运行中的容器项目可切换出口。

<details>
<summary>查看界面截图</summary>

![项目与容器管理](images/screenshots/projects.png)

![代理档案管理](images/screenshots/proxies.png)

</details>

### 4. 漏洞与资产库

Agent 上报漏洞时必须提供一键复现 POC：完整脚本、文件名、执行命令、成功判定和实际运行输出。新记录直接为「已确认」，模型评审进度独立展示，不再设「待确认」。评审模型可升级或降级严重程度和 CVSS，以评审结果为准，保留提交时的原始评分；评审未完成或失败不发送漏洞通知。

在漏洞页筛选、复核状态与证据；详情分「漏洞信息 / 漏洞复现 / 其他」三个子标签页，查看 POC、评审意见和变更时间线，导出 Markdown 报告；资产库按项目归并域名、IP、服务和 URL，维护标签、测试记录与关联漏洞。历史漏洞未提供 POC 的记录仍可查看。

<details>
<summary>查看界面截图</summary>

![漏洞筛选与复核](images/screenshots/vulnerabilities.png)

![资产库与测试记录](images/screenshots/assets.png)

</details>

### 5. MITM 中心

为当前项目启动 HTTP 显式代理、安装 HTTPS 解密证书，实时查看流量。按方法和状态筛选，检查请求与响应，并将选中的数据包发送到 WebFuzz。

<details>
<summary>查看界面截图</summary>

![实际代理流量记录](images/screenshots/mitm.png)

</details>

### 6. WebFuzz 发包工作台

多标签编辑原始 HTTP 请求，选择项目代理、直连或 MITM 路由，查看响应报文、正文和响应头，检索响应内容并回看历史。下图为真实请求本地文档服务得到的 200 响应。

![原始请求与真实响应](images/screenshots/webfuzz.png)

### 7. 业务建模

让 Agent 给项目的业务留下一份模型，一次建模一条记录，在项目内查看状态、范围与两部分的计数，打开详情或导出。记录分两部分，每部分依据什么由 Agent 按手上的输入决定：**接口文档**——一份 OpenAPI 3.0 文档加业务实体，有流量时从实际响应还原，只有源码时按源码里声明的接口写；**读源码**——工作目录里有源码时，为代码审计提交每个接口的调用链、权限校验位置、读写的表，以及状态机、资源归属等业务规则（每条结论带代码位置，控制台不核对位置是否真实存在）。所有 Agent 都能读本项目已有的记录；工程模式下协调者把「做业务建模」写进分工即可派发，成员收到后自己取操作指引。

<details>
<summary>查看界面截图</summary>

![项目业务建模列表](images/screenshots/api-modeling.png)

</details>

### 8. POC 库与订阅

检索和引用 Nuclei 模板；在「设置 → POC 订阅」管理官方或自建订阅源、同步计划和更新记录。模板同步与执行测试是不同操作。

手动同步、同步官方和定时同步均使用同步开始时当前项目的代理网络，重试不会跟随切换后的其他项目。未选择项目或项目不使用代理时，走宿主机网络；项目代理不可用时记录同步失败，不自动直连。订阅与模板库仍全局共享。

<details>
<summary>查看界面截图</summary>

![POC 检索与筛选](images/screenshots/pocs.png)

![POC 订阅与同步](images/screenshots/poc-feeds.png)

</details>

### 9. 开源情报

批量添加 GitHub / GitHub Enterprise 仓库和分支，按固定间隔或 Cron 监控新提交。动态页集中处理安全更新、判定失败与检查异常，支持复现、重判、忽略与日志回溯；复现会准备漏洞版和修复版源码并新建工程。

<details>
<summary>查看界面截图</summary>

![开源情报的首次使用引导](images/screenshots/code-intel.png)

![真实的新增仓库监控表单](images/screenshots/code-intel-create.png)

</details>

### 10. 安卓与 iOS 设备

通过 DroidBridge 与 SentinelBridge 接入测试设备，管理反连凭据与连接状态，按会话启用 shell、文件、抓包、动态调试和应用分析工具。安卓需 root，iOS 需越狱；截图时没有接入设备。

<details>
<summary>查看界面截图</summary>

![安卓设备接入页](images/screenshots/android.png)

![iOS 设备接入页](images/screenshots/ios.png)

</details>

### 11. 工程与任务编排

粘贴授权目标清单、选择指挥思路，由协调者组建执行者与验证者团队：协调者只做组织工作，把每项技术工作作为公开分工发布到共享黑板，执行者提交候选成果、验证者独立复核。工程页分为「协作画板 / 消息 / 成员 / 协调者」四个页签：协作画板按成员分行展示消息、分工、成果与复核及其先后关系，可缩放、回放，点卡片看详情。操作员只和协调者对话：「协调者」页签就是你与它的对话，你发的要求、它做了什么、它的回复都在里面，输入框只在这一页。完成后同样在这里追问或追加工作：提问保持完成态，协调者添加成员或发布分工前检查环境并恢复同一工程，协调者会话在重启后保留。每次完成保留一个总报告版本，默认显示最新版本，历史版本可下载。内置的「仿冒资产网站测绘」是面向品牌保护的一条思路：目标清单填公司名、域名等与本单位有关的标识，协调者发布分工，用资产测绘和 Web 搜索查找仿冒本单位的系统和钓鱼站点，只读核实后记入资产库并给出清单；需要先在设置里启用资产测绘或 Web 搜索。工程模式适合批量工作，仍处于测试阶段。

<details>
<summary>查看界面截图</summary>

![新建工程与目标配置](images/screenshots/engagement-create.png)

</details>

### 12. 审批与审计

支持人工审批、自动执行、AI 审批与三种规则模式（规则·拦截 / 规则·AI 审批 / 规则·询问用户：命令命中危险命令规则时才按所选模式拦截、交守门模型或询问操作员，其余直接执行）。审批页区分 AI 判定和自动审批流水，按项目、会话、来源、时间与关键词回溯；AI 判定失败或超时会放行，完整范围见安全边界。

<details>
<summary>查看界面截图</summary>

![审批与调用审计](images/screenshots/approvals.png)

</details>

### 13. 执行监督

对话可启用监督模型与介入策略。监督页汇总会话阶段、进展、停滞、循环、建议与 Token 使用，便于定位任务为何继续或停止；具体策略在设置中配置。

配合「资产与工具 → 打法库」，监督者按需带入利用方法：把一类漏洞的打法写成卡（触发条件、摘要、完整正文），工具返回的内容命中触发条件时，监督者判断与当前测试相关才提醒主 Agent 去读，每张卡每个对话最多提醒一次。内置 Fastjson、Log4j2、Shiro 三张卡，可增改和停用。

<details>
<summary>查看界面截图</summary>

![监督会话与执行状态](images/screenshots/supervision.png)

</details>

### 14. 模型与运行环境

模型库集中管理端点，将主模型、守门、漏洞评审、监督、协调者、监测、工作链路和容器守护等角色分配给不同模型，也可让辅助角色跟随主模型；工程模式的协调者、执行者、验证者在「设置 → 模型 → 工程角色分配」单独设置。环境页检查 Docker、镜像、挂载与目录权限，并管理镜像源、网络与默认代理。

添加或编辑模型时，可使用当前 Base URL 和 API Key「获取远端模型列表」，搜索并选择模型 ID，无需先保存；支持 OpenAI 兼容、Anthropic 和 Gemini 接口。已有模型可复用已保存的密钥；服务商未提供列表接口时仍可手动填写，模型能力与价格需单独核对。

支持按模型设置额外请求头、思考等级和兼容参数；连接测试通过 pi SDK 验证实际流式响应，OpenCode Go 等需要会话路由的端点自动携带会话标识。自定义请求头的使用方式见 [模型请求头说明](packages/web/docs/model-request-headers.md)。

<details>
<summary>查看界面截图</summary>

![模型库](images/screenshots/models.png)

![模型角色分配（历史截图）](images/screenshots/model-roles.png)

![真实 Docker 环境检查与网络设置](images/screenshots/environment.png)

</details>

### 15. 权限与预设 Agent

按 Agent 类型管理工具权限与插件访问范围；维护可复用的身份、背景和任务指令，在对话或编排任务中选择对应预设。

<details>
<summary>查看界面截图</summary>

![Agent 工具权限](images/screenshots/permissions.png)

![预设 Agent 管理](images/screenshots/presets.png)

</details>

### 16. 资产测绘与 Web 搜索

配置 FOFA、360 Quake、奇安信 Hunter 与 Tavily；管理密钥、验证状态、额度和查询记录。启用权限且凭据验证通过后，对应工具才会挂载给 Agent。

<details>
<summary>查看界面截图</summary>

![资产测绘平台配置](images/screenshots/asset-discovery.png)

![Tavily 号池与搜索配置](images/screenshots/web-search.png)

</details>

### 17. MCP 与插件中心

在「系统 → 设置 → MCP」连接 Streamable HTTP、旧版 SSE 或 stdio MCP 服务器，测试后按脚本调用、按需加载或直接声明的方式提供给 Agent。MCP 总权限、服务器开关与工具暴露方式共同决定可用入口；stdio 在控制台宿主机运行，需要明确确认。

完整示例、权限配置、OAuth 与故障排查见 [MCP 使用教程](docs/mcp.md)。需要由平台构建和管理工具容器时，使用插件中心：管理本地和远端插件主机，安装官方插件或上传插件包；插件还可提供独立前端。

<details>
<summary>查看界面截图</summary>

![MCP 服务器管理](images/screenshots/mcp.png)

![真实的官方插件目录](images/screenshots/official-plugins.png)

</details>

### 18. 团队通知

在「设置 → 通知」创建多个全局通知组，每组独立选择运行报告、漏洞、开源情报、持续目标、工程完成和 POC 同步失败等事件，可添加多个钉钉、飞书与企业微信群机器人，同类型不限一个。每个组用「漏洞等级」勾选要推送的严重程度（严重 / 高危 / 中危 / 低危 / 信息，缺省全部），按评审后的最终等级匹配，仅在漏洞评审成功完成后发送；没勾选的等级，以及关闭自动评审、排队中、评审中或评审失败，均不发送。自动通知按类别发送到匹配的启用组；对话中手动开启通知时发送到所有启用组。组与机器人可独立启停、逐个测试，最近投递结果按组和机器人展示。现有配置会自动读取为默认通知组，保留原有渠道、类别与正文字数上限。

<details>
<summary>查看界面截图</summary>

![通知渠道与事件配置](images/screenshots/notifications.png)

</details>

### 19. 文件与证据留存

从对话页打开「文件」，上传、预览项目产物，或将目录打包下载。对话启用「报告中心」后，Agent 可用 `replay_capture` 将真实请求与响应保存为 PNG 证据，用 `replay_flows` 查询历史；取证截图经过审批链。

<details>
<summary>查看界面截图</summary>

![项目文件面板](images/screenshots/files.png)

</details>

### 20. 报告中心

跟随全局项目，统一归档普通会话、自主目标和工程总报告。报告分两类：Markdown 报告是一份 Markdown 文档，HTML 报告是由模板排版的网页。普通对话启用「报告中心」后，Agent 完成实质测试任务时提交报告与证据图片，普通问答不生成报告。由协调者在每次完成时提交总报告，归档成功后工程才结束；追加工作再次完成会保存新版，历史版本保留，工程成员的会话不单独提交。

支持搜索、来源筛选、渲染预览与源文查看、图片放大、下载和删除。点击「编辑」后，左侧修改标题与 Markdown，右侧实时预览（HTML 报告按它的模板排版），支持保存、取消、草稿恢复和修改冲突提示。报告阅读页可以「打开报告」：在新标签页里整个网页就是这份报告，只有报告本身，和下载的网页文件一样；新标签页的地址就是这份报告的直达链接，别人登录控制台后打开它即可查看，不切换他的当前项目。正文、图片、附件与关联漏洞证据可下载为完整 ZIP 报告包；Markdown 报告可单独下载 `.md`，HTML 报告可下载图片内嵌的单个 `.html` 文件；已归档材料在容器停止、重建或删除后仍可使用。

**报告类型与模板**：每份报告只属于一类，按该类的一个模板撰写。没有默认模板：启用报告的对话和新建的工程都要先选类型（Markdown 报告或 HTML 报告），再选该类型的一个模板。控制台内置 6 份 Markdown 模板：渗透测试报告、代码审计报告、安全检查报告、漏洞复现报告、CTF 解题报告、威胁溯源反制报告；内置模板不能修改或删除，可以复制后编辑。也可以新建自己的模板，所有项目共用。对话启用「报告中心」时选择，之后点击按钮右侧小箭头更换；新建工程时必须选择，工程详情页显示所用模板和类型，未启动或已暂停的工程可以更换。Agent 保留 Markdown 模板的章节与顺序，按实际证据填写。应用时保存模板快照，后续修改或删除模板不影响已有会话、工程和报告。

**HTML 报告**：Agent 仍只写 Markdown，而且只交模板要它写的内容：模板声明的每个章节写成一个同名二级标题（缺了会被拒绝），声明的字段在提交时上报。显示和导出时由浏览器把它排进 HTML 模板，图片内嵌，可下载为单个 `.html` 文件、直接打印或转成 PDF。内置「简洁文档」「正式交付」（带封面和四个字段）、「分章文档」（三章）和「渗透红队」（给甲方看的深色报告，统计信息、范围、资产、漏洞四章，统计信息放在最前面），也可以自己写：HTML 加 CSS，只放占位符，不含脚本；用 `{{body}}` 放整篇正文，或在章节表里声明章节、用 `{{section:章节名}}` 逐章放置。用 `{{pie:字段名}}`、`{{bars:字段名}}` 可以把 Agent 上报的一张统计表格画成饼图和条形图；用 `{{details:章节名}}` 放置的一章，里面每个三级标题折成一项，点标题展开。页面里都没有脚本。模板可以定义字段：由 Agent 上报的写进 Agent 的提示、提交时上报，必填的缺了会被拒绝；由操作员填写的（如报告编号、保密等级）在报告中心补全。两类报告各自独立：Markdown 报告不导出 HTML，HTML 报告也不提供单独的 Markdown 下载。

<details>
<summary>查看报告与模板截图</summary>

![Markdown 模板列表](images/screenshots/report-templates.jpg)

![Markdown 模板编辑与实时预览](images/screenshots/report-template-editor.jpg)

![对话中的紧凑报告入口与模板设置](images/screenshots/chat-report-template.jpg)

</details>

编辑器保留已有归档图片，暂不上传新图片。完整提交方式、图片限制与数据清理规则见[报告中心使用说明](docs/report-center.md)。

<a id="traffic-audit"></a>

### 21. 流量审计与历史导出

在项目页开启「流量审计」，到「执行与审计 → 流量」查看工作容器的历史请求，无需给 curl 等工具单独配置抓包代理。出口仍在「代理」页设置；自动流量审计与手动 MITM 中心各自保存记录。

- 默认关闭；开启后记录 HTTP/HTTPS，保留 JavaScript，过滤 CSS、图片、音视频和字体。HTTP/1.1、HTTP/2 保存请求与响应，WebSocket 只保存握手；其他协议及 HTTP/3 的连接元数据需单独开启。
- 按域名、路径、参数、协议、方法、状态和时间筛选，另有搜索框检索请求体与响应体；详情左侧请求、右侧响应，可下载已保存的报文。
- 导出全部匹配记录为 JSONL，包含请求头、响应头及 Base64 编码的已保存报文；未设置筛选条件时先确认是否导出全部。筛选结果为零时没有匹配记录可导出。
- 右上角「设置」可调整单侧报文保存上限、保留天数和存储容量，默认 2 MiB / 30 天 / 10 GiB。每分钟检查，超过天数或容量任一限制时从最旧记录开始清理。关闭审计保留历史。

项目 CA 自动安装到工作容器；证书固定、自带证书库或双向 TLS 可能限制解密，捕获异常时显示原因并继续使用当前出口，首次失败连接可能需要重试。只记录开启后的受支持流量，不能恢复从未捕获、被过滤、截断或已经清理的内容。架构与限制见 [项目网关](packages/web/docs/project-gateway.md)。

### 22. 凭据中心

按项目管理系统、数据库、设备及应用凭据，支持 CSV/JSON 导入、去重、人工确认和交给 Agent 验证。对话中的「凭据中心」默认关闭，开启后 Agent 才能按需读取和管理该项目凭据；验证结论绑定凭据版本。

凭据库使用 AES-256-GCM 加密，备份须同时保存数据库和独立密钥。Agent 主动读取后，明文会进入模型上下文与会话记录。操作和存储规则见 [凭据中心](docs/credentials.md)。

### 23. 安全检查

在「工程 → 安全检查」选择规则、输入目标、按需关联凭据并设置执行计划，提交为普通工程，复用工程的进度和报告归档。规则支持本地维护及 GitHub 来源同步，提交时冻结规则版本和执行要求；凭据不是必选项。见 [安全检查教程](docs/security-checks.md)。

### 24. 工作链路

在「执行与审计 → 工作链路」为对话开启记录，将可见消息、工具返回和任务记录整理为目标树与链路图，追溯步骤、结果和转向依据。支持历史补分析、暂停、重试及原始证据定位，也会纳入所属子 Agent 分支。

工作链路独立于执行监督，不向执行 Agent 注入指令；分析使用独立模型角色并产生额外 Token 消耗，图中的推断需结合证据核对。见 [工作链路说明](docs/work-process.md)。

### 25. 威胁反制

在「情报 → 威胁反制」接入 WAF、防火墙或态势感知的数据源，通过独立 Token 上报威胁来源 IP 和告警元数据。按项目去重汇总，可在开启自动分析并达到阈值后创建溯源工程，使用所选指挥思路生成报告。设备接入格式、批次策略与清理规则见 [威胁反制接入指南](docs/threat-intelligence.md)。

<a id="container-security"></a>

### 26. 容器安全

在「执行与审计 → 容器安全」按项目手动开启，默认关闭。开启后控制台为项目起一个旁路采集容器 `sentinel-watch-<项目ID>`：共享宿主机 PID 命名空间、没有网络，只保留 `SYS_PTRACE`、`DAC_READ_SEARCH` 和 `CAP_KILL`，只读 `/proc` 和关键文件，不拦截任何进程。它周期采样工作容器的进程（默认 15 秒），并检查持久化文件、核心程序和工作区的指令文件（默认 10 分钟）。控制台把自己执行的每条命令记进项目命令日志，随 `docker exec` 带一个环境标记；对账时命令能解释的进程算预期内，解释不了的交给模型或按行为定为可疑，标记不是控制台签发的进程一律算来源不明。开启监控时已经在运行的进程算基线，只列不判。蜜罐诱导 Agent 加载一个文件、分离出的进程在命令结束后连回对方服务器，会作为高危告警带上目标地址推送；命令结束后仍在联网的进程也推送，其中只连了 DNS 的记为中危。控制台自己的文件工具改动的文件不告警。告警按项目保留最近 500 条，推送走通知组的「容器安全告警」类别。

页面分「告警」「进程」「巡检日志」三个子页面，上方是监控状态和「AI 判定」分区。「立即检查」马上采样进程并判定，「完整检查」连持久化文件和关键文件一起查，「立即巡检」把全部进程过一遍。进程表按来源、判定和已建立的连接列出每个进程，可搜索命令或 PID、只看待确认与可疑的，点开是完整命令、工作目录、判定依据和取证数据（脚本开头、内存映射、代码仓库来源、可执行文件 SHA-256）；对运行中的进程可以补取证，也可以强制结束（需二次确认，采集器核对进程启动时间且属于本项目工作容器后才发信号）。设置里可改进程与文件两个检查间隔、临时关闭某条规则（关闭后只在进程清单里标记，不告警不推送）、维护可执行文件 / 地址 / 域名白名单和额外的目标范围。页面每 5 秒自动刷新，标签页隐藏时放慢。

**AI 判定与自动处置**：规则解释不了的进程交给「容器守护」模型角色（`guard`，默认跟随主模型，建议挑一条不思考的模型）。控制台把一个进程写成一段叙述，让模型只回答一个 JSON 对象：归入四类之一、两个 0–1 的把握度、一句依据和一句处置建议；两个把握度取小作为置信度。达到告警阈值（默认 0.4）升为高危并推送；达到自动结束阈值（默认 0.8）且没有保护条件时，控制台结束该进程和它启动的、仍在运行的进程（一次最多 32 个），结果记在告警的 `aiAction` 里。AI 只能补充、不能否决：规则已定为高危的告警不会因为 AI 判为正常而降级，高危告警不等模型先推送，模型判为反制植入时再补推一次。模型自己没有任何工具或执行权限，它的「处置建议」只是给人看的文字。不自动结束的原因记在 `held`：项目关闭了自动结束、没到阈值、控制台命令直接点名的进程、控制台自己的流量守护、白名单里的、网页终端里启动的、进程已经结束、除模型外没有旁证、手动分析。手动点「AI 分析」永不自动结束。

**定期巡检与巡检日志**：默认每 15 分钟（可关）先让采集器采一次样，再把全部进程过一遍——粗筛一次最多 50 个进程、每个打一个分，分数不低于 0.3 的前 8 个做详细判定，只有详细判定的结论产生告警或触发自动结束；基线进程也在其中。每次结束的巡检记一条日志，定时和手动的都在，带结果、筛查与详细判定的进程数、用时和做巡检的模型，判为正常的进程也记在里面；展开一条是每个详细判定过的进程当时的命令、结论、依据和处置，可以直接打开还在运行的进程，或跳到告警子页面里它对应的告警。日志按项目存盘，保留最近 500 条，关闭监控后保留，控制台重启后还在。

项目停止、重建、删除会同步处理采集容器，删除项目时连同数据一起清除。

配置条件、操作步骤与限制见[功能详解](docs/features.md)、[使用指南](docs/usage.md)与[安全边界](docs/security.md)。

---

<a id="faq"></a>

## 常见问题 Q&A

使用中的常见问题与解答集中维护在独立页面：[查看常见问题 Q&A](docs/faq.md)。

<a id="documentation"></a>

## 文档导航

| 我想了解 | 文档 |
| --- | --- |
| 安装、HTTPS、启动参数、常驻运行 | [安装部署](docs/deployment.md) |
| 完整功能与配置条件 | [功能详解](docs/features.md) |
| 创建项目、Web / 小程序、工程、审批与 POC | [使用指南](docs/usage.md) |
| HTTP 代理、HTTPS 证书与流量查询 | [MITM 中心](docs/mitm-center.md) |
| 工作容器自动流量审计、保留策略与出口 | [流量审计](#traffic-audit) · [项目网关](packages/web/docs/project-gateway.md) |
| 原始 HTTP 手动发包与响应检查 | [WebFuzz](docs/webfuzz.md) |
| 安卓与 iOS 设备接入 | [移动端指南](docs/mobile.md) |
| 代理切换、网关与旧项目迁移 | [项目网关](packages/web/docs/project-gateway.md) |
| 资产上报、关联漏洞与导出 | [资产库](docs/asset-library.md) |
| 报告模板、证据归档、实时编辑与完整报告包 | [报告中心](docs/report-center.md) |
| MCP 接入、HTTP / SSE / stdio 示例与排错 | [MCP 使用教程](docs/mcp.md) |
| 凭据导入、验证、授权与加密备份 | [凭据中心](docs/credentials.md) |
| 检查规则、目标与定时工程 | [安全检查](docs/security-checks.md) |
| 目标树、链路图、历史补分析与证据定位 | [工作链路](docs/work-process.md) |
| WAF / 防火墙告警上报与溯源工程 | [威胁反制](docs/threat-intelligence.md) |
| 工作容器进程监控、AI 判定、自动处置与巡检日志 | [容器安全](#container-security) |
| 安装本地 / 远端插件 | [插件中心](docs/plugin-center.md) |
| 开发插件与插件前端 | [插件开发](docs/plugin-authoring.md) · [插件前端](docs/plugin-ui.md) |
| 仓库结构、构建与测试 | [开发指南](docs/development.md) |
| 前后端之间的接口约定，或要重写后端 | [接口契约](packages/web/docs/contract/README.md) |
| 授权、审批范围与数据边界 | [授权声明与安全边界](docs/security.md) |
| 检测新版本与手动更新 | [版本检测](docs/version-updates.md) |

<a id="license"></a>

## 上游与许可

本项目是 [pi](https://github.com/earendil-works/pi) 的衍生作品（fork），**不是上游官方项目**，与上游团队无关。

上游代码以 MIT 许可发布，版权归 Mario Zechner，许可全文见 [LICENSE](LICENSE)；本仓库保留该许可与版权声明，并在此基础上加入渗透测试相关的系统提示、Web 控制台、容器化作业环境与安卓设备插件。

- 上游仓库：https://github.com/earendil-works/pi
- 本项目新增部分的版权归本项目作者，同样以 MIT 发布。
- 例外：[packages/coding-agent/examples/extensions/doom-overlay/doom/](packages/coding-agent/examples/extensions/doom-overlay/doom/) 是 GPLv2 的 DOOM 编译产物及其对应源码，不属于 MIT，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## Star History

<a href="https://www.star-history.com/?repos=zgsfsec%2Ffull-chain-sentinel-system&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=zgsfsec/full-chain-sentinel-system&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=zgsfsec/full-chain-sentinel-system&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=zgsfsec/full-chain-sentinel-system&type=date&legend=top-left" />
 </picture>
</a>
