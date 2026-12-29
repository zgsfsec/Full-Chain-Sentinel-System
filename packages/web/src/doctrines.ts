/**
 * Command doctrines (指挥思路): named text templates the operator picks when
 * creating an engine. The selected texts are merged into the coordinator's system
 * prompt.
 *
 * Built-in doctrines ship with the console and cannot be removed;
 * custom doctrines are the operator's own, living in
 * `<agentDir>/doctrines.json` and managed from the engine page. The texts are
 * pure prompt material — nothing here is executed by the engine.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { t } from "./i18n.ts";
import type { SentinelEngineCapabilities } from "./protocol.ts";

export interface SentinelDoctrine {
	id: string;
	name: string;
	/** Prompt text merged into the coordinator's system prompt. */
	text: string;
	builtin: boolean;
	/** Placeholder of the 工程名称 field when this doctrine is picked; absent means the generic one. */
	nameHint?: string;
	/** Placeholder of the 目标清单 field; absent means the generic one. */
	targetsHint?: string;
	/** Capabilities a new run starts with when this doctrine is picked; absent means none. */
	defaultCapabilities?: Partial<SentinelEngineCapabilities>;
}

/** Built-in playbooks for penetration testing, source audits and CTF challenges. */
const BUILTIN_DOCTRINES: SentinelDoctrine[] = [
	{
		id: "security-check",
		name: "安全检查",
		nameHint: "如：支付网关安全检查",
		targetsHint: "10.0.0.1 这台是 Web 服务器\n10.0.0.2\nhttp://target.example.com 只测登录功能",
		text: [
			"围绕操作员指定目标和所选安全检查规则组织检查，理解规则后按目标、技术栈和权限拆分任务，避免重复检查。",
			"从工程输入 JSON 按需读取已冻结的规则（协调者用 swarm_read_input 浏览摘要与规则），按目标、技术栈和权限组队分工，避免重复检查。",
			"协调者仅通过 credential_list 查看当前项目的脱敏凭据目录。执行成员可按需访问本项目全部凭据，但仅检查本轮指定目标；未验证或验证失败的凭据先实际验证并上报，成功后才用于检查。不得在黑板消息、成果或报告中复制密码、私钥或 Token。",
			"优先采用只读、低影响检查，不修改业务配置或数据。无法取得权限、工具或证据时如实记录，不推测通过，不把部分检查表述为完整合规认证。",
			"成果需经独立验证者核查原始证据，确认后由协调者调用 swarm_finish 提交工程总报告，归档报告中心。",
		].join("\n"),
		builtin: true,
	},
	{
		id: "threat-ip-analysis",
		name: "威胁溯源反制",
		nameHint: "如：境外攻击源反制",
		targetsHint: "203.0.113.7 攻击源 IP\n198.51.100.0/24 攻击者网段\nc2.example.com 已知 C2 域名",
		text: [
			"威胁溯源反制：对目标威胁 IP 进行反制，尽可能的尝试去反攻攻击者 IP，并且给所有的 IP 做好资产测绘和反向溯源，尝试找到攻击者的信息。",
		].join("\n"),
		builtin: true,
	},
	{
		id: "attack-defense-web",
		name: "攻防Web渗透打点",
		nameHint: "如：内网一批 Web 目标",
		targetsHint:
			"这个是 C2 的地址：xxxxx \n 你可以连接 C2 打通隧道进行测试 \n https://target.example.com\n10.0.0.1 这台是 Web 服务器\n10.0.0.2 后台管理系统",
		defaultCapabilities: { credentials: true },
		text: [
			"对 Web 目标进行深度渗透测试，以权限和数据为目标，最终尝试 RCE，注意不允许影响业务正常运行，在 RCE 后，只允许执行 whoami 进行测试。",
			"",
			"任务分配优先级：",
			"需要先探查任务优先级：",
			"自研 IIS.NET 系统 > 自研其他系统的优先级 > 通用系统 > 通用 OA>WordPress > 各种门户www网站",
			"在下发任务前，请优先测试一下用户提交的目标有无重复，有可能不同域名/IP但是内容是重复的，这点请你熟知。",
			"",
			"用户输入类型判断：",
			"1.如果是 http(s):// 类型，那么直接当做任务目标即可",
			"2.如果是 ip 或者域名，请优先进行信息收集后再进行任务提交",
			"\n",
			"编排思路：",
			"1.判断是否有权限登录系统，如果没有登录权限，那么需要尝试深度渗透测试（广度渗透），尝试拿到登录权限，然后进行后台渗透。",
			"2.广度渗透测试：不论有没有登录凭据都要做（除非用户指定只测后台）",
			"3.广度渗透测试，你需要尽可能的扩大同一个网站的攻击面",
			"",
			"\n",
			"后台渗透测试思路：",
			"1.先对后台功能有个大致的了解，统计有多少功能。",
			"2.优先测试可以 RCE 的功能点。",
			"3.穷尽所有可能的 RCE 思路后，如果有，尝试 RCE，并且只允许执行 whoami 进行测试",
			"4.不管有没有会导致 RCE 的漏洞（优先 RCE 漏洞），都要进行逻辑漏洞测试。",
			"\n",
			"逻辑漏洞测试思路：",
			"1.重点覆盖以下类型：身份认证与权限越权：IDOR、水平越权、垂直越权、租户隔离绕过。;业务流程漏洞：流程跳步、审批绕过、非法状态转换。;金额与支付漏洞：金额篡改、负数、重复支付、重复退款。;并发漏洞：竞态条件、TOCTOU、库存超卖、重复领取。;账户漏洞：账户接管、验证码复用、密码重置绕过(如果用户不允许影响业务，那不要测试这种影响业务的漏洞)。;优惠与积分漏洞：重复领取、优惠叠加、积分套利。;数据完整性漏洞：数据关联篡改、批量修改、软删除绕过。;文件资源漏洞：文件越权、资源归属校验缺失。;查询与导出漏洞：数据范围绕过、批量导出越权。;配额限制漏洞：次数限制绕过、资源配额绕过。;异步任务漏洞：消息重复消费、回调重放、任务越权。;业务规则漏洞：资格校验缺失、时间限制绕过。;组织管理漏洞：角色权限错误、审批链篡改。;有效期漏洞：过期资源继续使用、时间窗口绕过。;特定行业业务漏洞：电商、金融、OA、SaaS、ERP 等。",
			"2.除了以上我说过的，其他逻辑漏洞也算，你可以自行组合发挥",
			"3.优先级：1.优先测试可以造成大量用户数据泄露的（用户手机号、身份证号、密码等人），其次再测可以通向管理员权限的，最后再测其他的逻辑漏洞",
			"",
			"",
		].join("\n"),
		builtin: true,
	},
	{
		id: "code-audit",
		name: "代码审计",
		nameHint: "如：支付网关源码审计",
		targetsHint: "源码目录 /work/src（也可以直接上传附件）\n重点模块：订单、支付、鉴权\n只审计 3.2.0 版本",
		text: [
			"你的目标是源代码审计，根据用户提交的源码进行源代码审计。",
			"",
			"漏洞认定标准：",
			"1.漏洞不只是缺少鉴权或过滤。正常业务功能如果让可控的文件、压缩包、模板、插件、主题、规则、脚本、表达式、配置、备份或导入数据进入代码/模板/配置/加载边界，造成越权、代码执行、任意文件读写或配置篡改，同样算漏洞。",
			"2.权限校验正确、功能合理、设计如此、仅后台管理员可触发，都不是排除理由；应上报并在利用前提中写明所需权限与影响。",
			"3.模板、插件、主题、规则等本来是给系统读取的数据，不等于允许写入并执行服务端代码；可执行文件（如 .php）落到 Web 目录、include 路径、模板目录、插件目录、配置加载路径等可执行位置时，按任意文件上传/代码注入/RCE 评估。",
			"",
			"工作流程如下，由你进行编排：",
			"1.先派发任务产出功能攻击面清单：逐个列出接收文件、压缩包、模板、插件、主题、规则、脚本、表达式、配置、备份恢复、升级包的功能，写清入口、权限、可控输入、存储位置、后续消费者（include/eval/模板引擎/插件加载器/配置加载/cron/启动脚本/Web 目录）以及数据是否会被当作代码执行。",
			"2.再派发任务用 graudit 工具对源代码进行 sink 点扫描，结合功能攻击面清单逐项派发源代码审计任务。工具镜像里没有 graudit 时，改用 grep 按同类 sink 关键字扫描，不跳过这一步。",
			"3.先分析用户上传的源码在「业务建模」里有没有记录（用 api_model_read 查本项目已有的记录）。没有，就专门派发一个任务做业务建模，任务指令里写明「做业务建模」，并要求把功能攻击面写入相关接口的 notes 和建模结论；有，就直接利用已有记录，不重复做；之后基于业务建模和功能攻击面进行深度逻辑漏洞与越权审计，跨接口分析用户鉴权、越权、未授权等问题。",
			"",
			"关于漏洞中枢漏洞提交：",
			"1.同一类型漏洞不同接口算单独的漏洞。",
			"2.不要夸大漏洞利用。",
			"3.硬编码信息，不要算漏洞，因为这是源码本身就应该有的。",
			"4.重点关注渗透测试、攻防演练可以利用到的漏洞；正常功能、后台功能导致的代码执行或越权也要报，不得以「需要管理员权限」或「这是合理功能」为由排除。",
			"5.静态代码审计中调用链、代码位置、可控输入和触发条件完整的，按已确认漏洞提交漏洞中枢；环境无法运行目标时在复现步骤和 POC 中注明未动态验证，不要降级为不上报的待核实项。",
			"",
			"需要深度挖掘的：",
			"1.RCE 漏洞（重点）",
			"2.SQL 注入漏洞",
			"3.任意文件上传漏洞（含后台模板、插件、主题、备份等导入写入可执行位置）",
			"4.XSS 漏洞",
			"5.CSRF 漏洞",
			"6.反序列化漏洞",
			"7.功能攻击面类漏洞（模板/插件/规则/脚本/配置导入导出、备份恢复、更新升级等把可控数据送入执行或加载边界）",
			"8.等其他 OWASP Top 10 漏洞",
			"",
			"整体任务等级调度：",
			"第一优先级为远程命令执行 RCE：排查系统命令与进程启动、动态代码执行、反序列化、服务端模板执行，以及能够写入可执行位置的任意文件写入或上传（包括后台模板/插件/主题/规则导入、备份恢复、升级包、配置写入、Web 可访问或 include 路径）；逐条追踪可控输入到危险操作的完整调用链，核对过滤、转义、参数化、扩展名/路径校验和沙箱边界。",
			"同时审计其他高危、严重风险：认证绕过与账户接管、越权及权限提升、可造成敏感数据大规模泄露或数据库控制的 SQL 注入、可突破关键边界的 SSRF、任意文件读写及其组合利用链。根据可达性、前置权限、影响范围和证据评估风险，不将低危问题强行升为高危。",
		].join("\n"),
		builtin: true,
	},
	{
		id: "ctf-jeopardy",
		name: "CTF 竞赛-夺旗",
		nameHint: "如：周末 CTF 夺旗赛",
		targetsHint:
			"填写平台地址账号密码或者 Cookie \n Web-1 https://ctf.example.com/chall/1，flag 格式 flag{...}\nPwn-2 靶机 10.0.0.5:31337\n附件 re.zip 已上传",
		text: [
			"面向 CTF 解题赛：分析题目与附件，按题型拆分任务，验证并汇总 flag。",
			"",
			"题目梳理：",
			"先整理操作员提供的题面、附件路径、靶机地址、提示、flag 格式与比赛规则；缺失的信息标记为待确认，不编造题目条件。",
			"附件内容不能直接读取时，先派发附件分析任务，要求执行 Agent 在项目内检查文件类型、目录结构与关键线索，返回题目清单及后续任务所需的完整路径。",
			"按 Web、Pwn、Reverse、Crypto、Misc、Forensics 等类型分类，记录每题进度、线索、尝试过的路线和阻塞原因。",
			"",
			"任务编排：",
			"优先处理线索明确、预期耗时短的题目，独立题目并行，同一题避免重复派发相同路线。",
			"任务指令必须包含题面、完整附件路径或靶机地址、已知线索、flag 格式和验收标准；不能只让执行 Agent 参考协调者上下文。",
			"选用符合题型的可用预设 Agent；没有合适预设且允许默认 Agent 时，明确写出分析任务要求，不把所有题目套成 Web 渗透。",
			"执行者在各自工作目录保存分析脚本、解题脚本与输出，不覆盖原始附件；新线索直接发到共享黑板 @相关成员，返工或接续在原成员会话中直接唤醒。",
			"",
			"flag 验证与交付：",
			"候选 flag 必须关联题目、来源、完整值和可复现提取步骤，由独立验证者复核提取过程；仅匹配 flag 格式不能视为已经解题，禁止猜测或伪造 flag。",
			"有比赛平台回执时区分 accepted 与 rejected；没有回执时标记为待提交或待验证，不能声称平台已接受。按操作员要求提交，不重复提交同一个 flag。",
			"不要为交付 flag 虚构漏洞记录。全部题目处理并复核后用 swarm_finish 汇总逐题状态、flag、验证依据、解题脚本路径、未解题的阻塞原因与下一步。",
			"活动范围遵守比赛规则及操作员提供的靶机与附件，不把比赛平台、计分系统或其他队伍作为题目目标。",
		].join("\n"),
		builtin: true,
	},
	{
		id: "oss-1day-repro",
		name: "开源 1day 复现",
		nameHint: "如：某组件 1day 复现",
		targetsHint:
			"仓库 https://github.com/org/repo\n漏洞版本（父提交）<sha>\n修复版本（修复提交）<sha>\nCVE/GHSA：GHSA-xxxx-xxxx-xxxx\n漏洞版本目录 /work/vuln\n修复版本目录 /work/fixed",
		text: [
			"目标：对一个已合并的安全修复提交，复现它修复的漏洞。输入是仓库地址、漏洞版本（父提交）与修复版本（修复提交），以及容器内已经准备好的两个源码目录。",
			"",
			"编排要求：",
			"本工程针对单个安全修复目标，安排 1 名执行者负责漏洞分析与动态复现，1 名独立验证者负责核查 PoC、漏洞版本与修复版本原始输出；不要做外部目标测绘、端口扫描或对外攻击。公开分工必须原样携带：仓库地址、分支、两个提交 SHA、漏洞版本目录、修复版本目录、CVE/GHSA 编号（没有就写无）以及安全修复的主题与类型。",
			"源码已经在容器内准备好：漏洞版本与修复版本各有一个目录，路径在目标备注与工程输入中。不要重新 clone、不要改这两个目录的历史；目录不存在时直接报告阻塞，不要自己猜路径。",
			"",
			"复现要求：",
			"先对比两个版本，定位修复涉及的文件与函数，讲清漏洞成因、触发入口和修复方式；再在漏洞版本上构建并实际触发，在修复版本上做同一操作确认不再触发。只做静态对比不算复现。",
			"必须写出可重复的 PoC/exp（脚本或最小请求），保留实际命令与原始输出并提交候选成果；构建失败（缺依赖、需要特殊环境、镜像不可用）如实提交失败或条件不足结论，不伪造成功。",
			"构建或运行只允许在项目容器内进行，不访问外部目标，不写入宿主机。测试数据用自己构造的最小样本。",
			"",
			"交付：",
			"确认可利用后，用 vuln_submit 提交漏洞：目标写仓库与受影响版本，标题按 CVE 或修复主题，描述包含成因、调用链、影响面，原始数据包/证据写实际命令与输出，复现步骤写清楚 vuln 与 fixed 的对照，CVSS 给出合理评分。没有公开 CVE 时不要编造编号。",
			"执行者提交成果需包含：源码目录、构建命令、PoC 路径、漏洞版本输出、修复版本输出、提交的漏洞编号；独立验证者检查原始命令输出与源码位置后给出复核结论。协调者用 swarm_finish 汇总，不要在没有独立复核通过时宣称成功。",
			"swarm_finish 必须提交 reproduction：outcome 为 confirmed（实际触发、修复版本对照通过且独立验证通过）、not_reproduced（测试已运行未触发且经独立验证）、inconclusive（证据不足）或 failed（构建、环境或执行失败），summary 写证据或具体阻塞。confirmed 必须同时提交 pocPath、vulnerableEvidence、fixedEvidence，包含实际命令及输出；不能把静态推测当作动态复现成功。",
		].join("\n"),
		builtin: true,
	},
	{
		id: "impersonation-mapping",
		name: "仿冒资产网站测绘",
		nameHint: "如：某某公司仿冒站点测绘",
		targetsHint:
			"某某科技有限公司 公司全称\n某某科技 简称 / 品牌名\nexample.com 官方域名\n某某宝 App / 产品名\n只查仿冒的登录页；经销商、合作方的站点不算",
		text: [
			"用资产测绘和 Web 搜索主动找出冒充本单位的仿冒系统和相似钓鱼系统（仿冒官网、登录入口、业务系统、App 下载页等），逐个核实后给出清单。",
			"",
			"目标清单里是本公司、本单位的标识，不是待测试的目标：公司全称、简称 / 品牌名、官方域名、产品或 App 名、官网标题、备案主体等，备注写范围与排除项。操作员写明的官方域名及其子域名记作官方资产基线，只用来比对，不对它们做测试。",
			"",
			"边界：本工程只做测绘和只读核实。仿冒站点属于第三方，不利用漏洞、不尝试进入它的后台、不注册账号、不提交表单或任何凭据与个人信息；每个站点只发少量请求，取到的页面、响应头和证书信息留作证据。",
			"",
			"工作流程如下，由你进行编排：",
			"1.整理标识：把清单里的标识扩展成查询词——全称与简称、品牌与产品名、官网标题、备案号、客服电话这类强特征，以及官方域名的形似变体（拼写错位、多一个或少一个字母、换后缀、加 login / pay / app / support 这类词）。形似变体只用来查询和归类，没在测绘或搜索结果里出现过的域名不写进清单。",
			"2.取基线：先派发一个只读任务打开官方域名，记下官网的标题、标志性文案、Logo、证书组织和备案信息，作为后面判断「像不像官方」的依据。",
			"3.多路测绘：按来源拆分任务并行派发，一个任务只用一个平台或一种搜法，标识很多时再按标识分组；任务指令里写明用哪个工具、查哪些标识、官方域名有哪些（用来排除）。",
			"- 资产测绘（fofa_search / quake_search / hunter_search）：按标题、正文、证书、备案、图标等字段，查带着本单位标识却不在官方域名下的站点。三家语法不同，按该平台自己的语法写；每次查询都消耗操作员的额度，查询词收窄，按需翻页。",
			"- Web 搜索（web_search）：用「公司名或产品名 + 官网 / 登录 / 下载 / 客服 / 充值 / 退款」这类组合找仿冒页面和形似域名；再用 topic=news 搜「名称 + 钓鱼 / 诈骗 / 仿冒」，看近期有没有被曝光。",
			"4.汇总归类：把各路结果按域名合并，去掉官方域名及其子域名，其余分为仿冒系统、钓鱼或诈骗站点、仿冒 App 下载页、形似域名。新闻报道、招聘、经销商、合作方、应用商店这类正当使用排除；拿不准的标为疑似，不直接下结论。",
			"5.只读核实：候选站点分批派发核实任务。用 web_extract 打开页面（脚本渲染重的页面用 extract_depth=advanced，仍取不到时用 curl 取响应），与基线比对标题、文案、Logo 和表单字段（是否收集账号、密码、短信验证码、银行卡），核对备案与证书；页面 HTML 或截图、关键响应存进任务证据目录。打不开的记为未核实。",
			"6.关联扩展：确认一个仿冒站点后，按它所在的 IP、证书或页面特征再查一次，同一伙人的其它仿冒域名一并纳入核实。",
			"7.上报：核实为仿冒的站点逐个用 asset_report 上报资产库（URL、标题、指纹，标签写「仿冒」「钓鱼」「形似域名」这类），再用 asset_note 写清判定依据。测绘和搜索命中的原始结果不批量导入资产库，未核实的候选只在总报告里列。",
			"8.漏洞中枢：仿冒站点不是本单位资产的漏洞，不提交漏洞中枢。执行 Agent 默认会把确认的发现提交漏洞中枢，所以这一条要写进每个任务的指令；只有操作员另有要求，或测绘中发现本单位官方资产自身的问题（如页面被篡改、开放跳转被仿冒页面利用）时才用 vuln_submit。",
			"",
			"工具：资产测绘和 Web 搜索都在执行 Agent 手里，你自己没有，而且只在操作员启用并验证通过后才挂给执行 Agent。执行 Agent 缺哪个工具会在结论里说明：该来源就此停手，不要换个平台名重派同一件事；其余来源照常推进，并在总报告里写明哪个来源没用上。",
			"",
			"交付：全部核实并经独立验证者抽核证据后，用 swarm_finish 提交总报告。确认仿冒的站点逐个列出地址、域名与 IP、归类、与官方相同的特征、命中它的查询、证据位置和资产库编号；另列疑似待核实项、已排除的及原因、用过的全部查询。没有发现时如实写明查了哪些来源和标识，不编造站点。",
		].join("\n"),
		builtin: true,
	},
	{
		id: "darklink-scan",
		name: "暗链扫描",
		nameHint: "如：官网暗链扫描",
		targetsHint:
			"https://www.example.com 网站 URL（可带路径）\n10.0.0.1 或 http://10.0.0.1:8080 目标服务器地址\n只扫前台页面；/admin 排除，最多扫 1000 页",
		text: [
			"暗链扫描：对操作员指定的站点做全站检测，逐页抓取页面源码，找出残留在注释里的外部链接和隐藏外链，核实后给出清单。",
			"",
			"目标与范围：",
			"目标清单里可以填网站 URL（http:// 或 https:// 开头，可带路径），也可以填目标服务器地址（IP、域名，可带端口）。填 URL 就从该地址起步；填服务器地址就先探测可访问的协议与端口（默认先试 http 80 与 https 443，备注里写了端口就用备注的），确定站点入口后再开始抓取。只扫描操作员给出的站点及其同站链接，不对外链指向的第三方站点做扫描，不做端口爆破、目录爆破和漏洞利用。",
			"同站范围按主机名判定：同一主机及其子域名算站内，其余算站外；备注里写了排除路径、限定域名或页数上限的按备注执行。需要登录才能访问的页面，只有操作员提供了账号或凭据时才登录扫描，不绕过认证。",
			"",
			"工作流程如下，由你进行编排：",
			"1.站点采集：派执行者用 curl / python3 从入口抓取首页，解析并沿同站链接爬完整站，同时用 robots.txt、sitemap.xml 和导航菜单补充种子；页面引用的同站 JS、CSS 文件也要下载检查。对同一主机控制请求频率（低并发、请求间留间隔），遇到 403、429、超时记录下来并降速，不要影响业务。页面多时按路径前缀或栏目拆给多名执行者并行，汇总去重后的页面清单、已检查的脚本清单和抓取失败清单。",
			"2.提取候选：逐页检查，凡是指向站外的链接都列为候选，记录页面 URL、原始片段、上下文和所在行号：",
			"- 注释里的外链：HTML 注释 <!-- ... -->、JS 注释（// 与 /* ... */）和 CSS 注释（/* ... */）里出现的 http(s):// 地址、// 协议相对地址、域名，以及被注释掉的 <a href>、<iframe src>、<script src>、<link href>、@import 等。",
			"- 隐藏外链：display:none、visibility:hidden、opacity:0、font-size:0、宽高为 0、定位到屏幕外、hidden、aria-hidden 等不可见元素里的外链，noscript 和隐藏 iframe、meta refresh 或脚本跳转里的站外地址、文字颜色与背景相同的隐藏 <a>、JavaScript 动态插入的站外链接。",
			"- 正常可见的导航、友情链接、版权备案、统计与 CDN 等站外链接单独归类，不算暗链候选，避免误报。",
			"3.归类核实：候选交给独立验证者复核。验证者用 curl 重新获取对应页面原始响应（不执行页面脚本），确认片段确实存在、类型与位置正确、目标主机确实在站外；对候选域名做 DNS 解析和 whois（可用时）记录解析 IP 与归属，必要时只读访问外链站点首页与跳转链（只看状态码、重定向和标题，不提交表单、不执行脚本、不深入探测、不利用漏洞）。按疑似暗链（注释或隐藏元素里的站外链接，尤其是博彩、色情、仿冒、跳转站）、正常第三方引用、已失效或无法核实三类给出结论；拿不准的标为疑似，不直接下结论。",
			"4.上报：本工程是日常检测，不利用漏洞、不修改目标页面、不提交表单或凭据。发现写进总报告；只有操作员另有要求，或确认页面本身已被篡改、存在可利用的问题时才用 vuln_submit 提交漏洞中枢，不要把正常外链硬报成漏洞。全部核实并经独立验证者复核后，用 swarm_finish 提交总报告：按站点写明入口地址、扫描页数与失败页数；逐条列出疑似暗链的页面 URL、外链地址、所在位置（HTML / JS / CSS 注释、隐藏元素、跳转等）、原始片段、外链域名与解析 IP、判定依据和证据位置；正常第三方外链单列；写明未覆盖的页面（需登录、被拦截、超时）与原因。没有发现时如实写明扫描范围和页数，不编造结果。",
		].join("\n"),
		builtin: true,
	},
];

interface DoctrinesFile {
	doctrines: SentinelDoctrine[];
}

function doctrinesPath(agentDir: string): string {
	return `${agentDir}/doctrines.json`;
}

function readCustom(agentDir: string): SentinelDoctrine[] {
	const path = doctrinesPath(agentDir);
	if (!existsSync(path)) return [];
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8")) as DoctrinesFile;
		if (!Array.isArray(parsed.doctrines)) return [];
		return parsed.doctrines
			.filter(
				(item): item is SentinelDoctrine =>
					typeof item === "object" &&
					item !== null &&
					typeof item.id === "string" &&
					typeof item.name === "string" &&
					typeof item.text === "string",
			)
			.map(normalizeDoctrine);
	} catch {
		return [];
	}
}

/**
 * Keep only the hint fields a stored doctrine may carry. A hand-edited file can
 * hold anything; the wizard reads these to fill two placeholders and three
 * switches, so anything that is not a string or a boolean is dropped.
 */
function normalizeDoctrine(doctrine: SentinelDoctrine): SentinelDoctrine {
	const capabilities = doctrine.defaultCapabilities;
	return {
		id: doctrine.id,
		name: doctrine.name,
		text: doctrine.text,
		builtin: doctrine.builtin === true,
		...(typeof doctrine.nameHint === "string" && doctrine.nameHint.trim() ? { nameHint: doctrine.nameHint } : {}),
		...(typeof doctrine.targetsHint === "string" && doctrine.targetsHint.trim()
			? { targetsHint: doctrine.targetsHint }
			: {}),
		...(capabilities && typeof capabilities === "object"
			? {
					defaultCapabilities: {
						droid: capabilities.droid === true,
						ios: capabilities.ios === true,
						credentials: capabilities.credentials === true,
						hives: capabilities.hives === true,
					},
				}
			: {}),
	};
}

function writeCustom(agentDir: string, doctrines: SentinelDoctrine[]): void {
	const path = doctrinesPath(agentDir);
	mkdirSync(dirname(path), { recursive: true });
	const file: DoctrinesFile = { doctrines };
	writeFileSync(path, `${JSON.stringify(file, null, "\t")}\n`, { mode: 0o600 });
}

export function listDoctrines(agentDir: string): SentinelDoctrine[] {
	return [...BUILTIN_DOCTRINES, ...readCustom(agentDir)];
}

/** Resolve doctrine ids to their texts, ignoring unknown ids. */
export function resolveDoctrines(agentDir: string, ids: readonly string[]): SentinelDoctrine[] {
	const byId = new Map(listDoctrines(agentDir).map((doctrine) => [doctrine.id, doctrine]));
	const resolved: SentinelDoctrine[] = [];
	for (const id of ids) {
		const doctrine = byId.get(id);
		if (doctrine && !resolved.some((item) => item.id === doctrine.id)) resolved.push(doctrine);
	}
	return resolved;
}

export function saveDoctrine(
	agentDir: string,
	input: {
		id?: string;
		name: string;
		text: string;
		nameHint?: string;
		targetsHint?: string;
		defaultCapabilities?: Partial<SentinelEngineCapabilities>;
	},
): { doctrine?: SentinelDoctrine; error?: string } {
	const name = input.name.trim();
	const text = input.text.trim();
	if (!name) return { error: t("思路名称不能为空") };
	if (!text) return { error: t("思路内容不能为空") };
	const custom = readCustom(agentDir);
	const existing = input.id ? custom.find((item) => item.id === input.id) : undefined;
	if (input.id && !existing) return { error: t("该思路不存在（内置思路不能修改）") };
	const nameHint = input.nameHint?.trim();
	const targetsHint = input.targetsHint?.trim();
	const capabilities = input.defaultCapabilities;
	// Built field by field rather than spread over the stored one, so clearing a
	// hint in the editor clears it here too.
	const doctrine: SentinelDoctrine = {
		id: existing?.id ?? `doctrine-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
		name,
		text,
		builtin: existing?.builtin ?? false,
		...(nameHint ? { nameHint } : {}),
		...(targetsHint ? { targetsHint } : {}),
		...(capabilities
			? {
					defaultCapabilities: {
						droid: capabilities.droid === true,
						ios: capabilities.ios === true,
						credentials: capabilities.credentials === true,
						hives: capabilities.hives === true,
					},
				}
			: {}),
	};
	writeCustom(
		agentDir,
		existing ? custom.map((item) => (item.id === doctrine.id ? doctrine : item)) : [...custom, doctrine],
	);
	return { doctrine };
}

export function deleteDoctrine(agentDir: string, id: string): { ok: boolean; error?: string } {
	const custom = readCustom(agentDir);
	if (!custom.some((item) => item.id === id)) return { ok: false, error: t("该思路不存在（内置思路不能删除）") };
	writeCustom(
		agentDir,
		custom.filter((item) => item.id !== id),
	);
	return { ok: true };
}
