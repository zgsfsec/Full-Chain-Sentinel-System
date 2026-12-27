# 打法库

打法卡是一张知识卡：什么时候适用、怎么打。它平时不进主 Agent 的提示词，只在一次工具调用的返回内容命中它的触发条件时，由监督者判断和当前测试是否相关，相关才提醒主 Agent 去读这张卡（见 [supervisor.md](supervisor.md)）。本域管卡的读取、保存、删除和试跑。

这里的四条上行消息都不调用模型，不执行任何东西，也不发送提醒：卡每次判定和每次读取时现读，所以保存之后立即生效。

| 项目 | 说明 |
| --- | --- |
| 上行消息 | 4 种 |
| 下行消息 | 2 种 |
| 处理代码 | `packages/web/src/server.ts` 第 5404–5406、5407–5409、5410–5412、5413–5418行 |
| 运行时方法 | `packages/web/src/sentinel-session.ts` 的 `getPlaybooks` 到 `testPlaybooks`，第 4607–4629行 |
| 打法卡本体 | `packages/web/src/playbooks.ts`（存取与校验）、`packages/web/src/playbook-cue.ts`（内置信号与匹配）、`packages/web/src/playbook-tool.ts`（Agent 用的 `playbook_search`、`playbook_read`）、`packages/web/src/playbook-builtins.ts`（内置的四张卡） |

字段形状以 `packages/web/src/protocol.ts` 为准（浏览器视角在 `packages/web/webui/src/types.ts`）。通用约定见 [README](README.md)。「字段」一行给出字段名、类型和类型定义里的注释。

## 卡的形状

字段形状以两份类型文件为准，本域涉及的类型在两边结构一致：

- 服务端视角：`packages/web/src/protocol.ts` 的 `SentinelPlaybookMatch`、`SentinelPlaybook`、`SentinelPlaybookView`、`SentinelPlaybookSave`、`SentinelPlaybookTestHit`、`SentinelPlaybookTestResult`、`SentinelPlaybookSignal`（第 1949–2014行）。
- 浏览器视角：`packages/web/webui/src/types.ts` 里的同名类型。

一张卡（`SentinelPlaybook`）有这些字段：

| 字段 | 含义 |
| --- | --- |
| `id` | 小写字母、数字和 `-`，最多 64 个字符。新建时服务端按名称生成，浏览器只在更新和删除时带上 |
| `name` | 名称，最多 60 个字符 |
| `when` | 一句话：什么情况下适用。监督者靠它判断相关性 |
| `tags` | 最多 8 个，每个最多 24 个字符。`playbook_search` 按标签找卡 |
| `match` | 触发条件：`all` 和 `any` 两个数组，见下一节 |
| `summary` | 摘要，最多 600 个字符。提醒里带给主 Agent 的就是它 |
| `builtin` | 是否是内置卡。内置卡可以改、可以停用，不能删除 |
| `enabled` | 是否启用。停用的卡对监督者和主 Agent 都不可见：不提醒，`playbook_read` 也读不到 |
| `createdAt`、`updatedAt` | 毫秒时间戳 |

`SentinelPlaybookView` 是一张卡加上正文：`text` 是正文的全文，`textMissing` 为 `true` 表示正文文件丢了（卡还在，编辑保存后会重新写出正文）。

### 触发条件

`match.all` 的每一行都必须出现，`match.any` 非空时其中至少出现一行。两栏都为空的卡永远不命中。每行一个条件，有三种写法：

| 写法 | 含义 |
| --- | --- |
| 关键词 | 按原文匹配，不分大小写。`a.b` 里的点是点，不是通配符 |
| `@` 加信号名 | 用内置信号匹配，信号见下一节 |
| `re:` 加正则 | 正则表达式，逐行匹配（`m`），不分大小写（`i`） |

匹配的文本以工具调用的返回内容为准：去掉终端颜色码，取前 20000 个字符。关键词和 `re:` 行另外也看这次调用的参数（按 JSON 写出，取前 4000 个字符）；内置信号只认返回内容，下面三个写明「请求」的信号除外。

问题：参数是 Agent 自己写的话。把参数也算进去，一条 `echo "=== shiro ==="` 或者它自己起的文件名就成了 Shiro 特征；参数又总被写成一行 JSON（`{"command":"echo hello"}`），当成 JSON 响应体的话，`json` 信号对每一次调用都成立，Fastjson 卡在任何 Java 站上每次调用都命中。例子：用真实模型测一个只有登录页的 Shiro 站，第一次分析就同时收到了 Fastjson、Shiro 两张卡，Fastjson 那张来自命令本身，与目标无关。所以内置信号只看目标返回了什么。

匹配时不隐藏密钥，否则 `Set-Cookie: rememberMe=deleteMe` 这样的一行里的 `deleteMe` 会被抹掉，Shiro 卡就命中不了。每栏最多 12 行，每行最多 200 个字符。

一次命中带一段「命中片段」：`any` 栏里第一个命中的条件前后各约 40 个字符（`any` 为空时是 `all` 栏里第一个），压成一行，被截掉的一头用 `…` 标出。`any` 栏是这张卡区别于别的卡的条件，所以片段取它。试跑和监督日志里的片段是原文；发给监督模型的片段按监督设置隐藏密钥（`redactSecrets`），Cookie 只隐藏值、保留名字（`rememberMe=[REDACTED]`），否则监督模型看不到命中的原因。

### 内置信号

信号是几种卡共用的一种识别，名字可以用 `@` 写进触发条件。`playbooks` 消息带全部信号的 `name` 和 `label`（标签按控制台当前的语言返回）；确切的写法在 `packages/web/src/playbook-cue.ts`。

| `name` | 识别什么 |
| --- | --- |
| `java-site` | Java 站点：`JSESSIONID`、`.jsp`、`.do`、`.action`、Tomcat、Jetty、WebLogic、WebSphere、JBoss、WildFly、`org.apache.catalina|tomcat|struts|shiro`、`javax.servlet` 等 |
| `spring-boot` | `X-Application-Context`、Whitelabel Error Page、actuator 根路径的应答（`"_links": {`）、`springframework`。单独一个 `/actuator` 不算：它在每个 Agent 的探测路径表里，会被原样打进输出 |
| `java-error` | `java.`、`javax.`、`jakarta.` 开头的异常或错误类名，或 `at 包.类.方法(文件:行号)` 形式的堆栈行 |
| `log4j` | `log4j`、`org.apache.logging` |
| `fastjson` | `com.alibaba.fastjson`、`fastjson` |
| `shiro` | `rememberMe`、`deleteMe`、`shiro` |
| `json` | 返回内容里：`Content-Type: application/json`、行首的 `[{` 或 `{"键":`。参数里：`Content-Type: application/json`、curl 的 `--json`、`-d` 或 `--data` 后面跟 `{` |
| `xml` | 返回内容里：`Content-Type: …/xml`、`<?xml `、SOAP 的 `<soapenv:Envelope`。参数里：`Content-Type: …/xml` |
| `java-serialized` | `rO0AB`（Base64 的 Java 序列化数据）、`aced0005`、`ObjectInputStream` |
| `jwt` | `eyJ…` 开头的三段式令牌 |
| `sql-error` | MySQL、SQL Server、Oracle（`ORA-`）、PostgreSQL（`PG::`）、SQLite、PHP 的数据库报错 |
| `login-form` | `type="password"` 一类的密码输入框 |
| `upload-form` | `type="file"` 一类的文件输入框 |
| `url-param` | 名为 `url`、`uri`、`redirect`、`next`、`callback`、`host`、`path`、`src`、`file`、`page`、`goto` 等的查询参数，返回内容和参数里都认 |
| `asp-net` | `X-Powered-By: ASP.NET`、`__VIEWSTATE`、`.asp`、`.aspx` |
| `php` | `X-Powered-By: PHP`、`phpinfo(`、PHP 的 Warning、Notice、Parse error、Fatal error |
| `python-traceback` | `Traceback (most recent call last)` |
| `node` | `node_modules`、`Express`、`at … (….js:行:列)` 形式的堆栈行 |
| `wordpress` | `/wp-content`、`/wp-includes`、`/wp-admin`、`/wp-json`、`/wp-login`、`WordPress` |
| `openapi-docs` | `swagger-ui`、`/v3/api-docs`、`openapi.json`、`OpenAPI definition` |

### 内置的四张卡

控制台第一次启动时写入四张卡，之后只增不改：操作员改过的内置卡不会被改回去。`id` 固定，浏览器保存和停用时靠它指认是哪一张。每张默认启用。

| `id` | 名称 | `match.all` | `match.any` |
| --- | --- | --- | --- |
| `fastjson` | Fastjson 反序列化 | `@java-site` | `@json`、`@fastjson` |
| `log4j2` | Log4j2 JNDI（Log4Shell） | `@java-site` | `@log4j`、`@java-error`、`@spring-boot` |
| `shiro` | Shiro rememberMe 反序列化 | `@shiro` | 无 |
| `iis-aspnet-rce` | IIS ASP.NET 代码生成 RCE（CVE-2026-142748） | `@asp-net` | 无 |

卡存 `<配置目录>/playbooks.json`（索引，0600，上限 200 张）和 `<配置目录>/playbooks/<id>.md`（正文，0600）。

## 上行消息（浏览器 → 服务端）

### `get_playbooks`

取当前的卡：全部内置卡和自定义卡，启用和停用的都带，每张带正文；以及全部内置信号。

| 项目 | 内容 |
| --- | --- |
| 字段 | 无 |
| 回复请求方 | `playbooks` |
| 广播 | 无 |
| 失败文案 | 无 |

处理的结果通过 `playbooks` 回给发出消息的连接。连接建立时不推送，打开打法库页时由浏览器来取。

```json
{
	"type": "get_playbooks"
}
```

### `save_playbook`

新建一张卡，或者替换 `id` 相同的那张。保存之后立即生效：下一次工具调用就按新的触发条件匹配。

不带 `id` 是新建：`builtin` 存成 `false`，`enabled` 缺省为 `true`，`id` 按名称生成（小写字母和数字，其余变成 `-`；名称里没有 ASCII 字母时是 `playbook-` 加随机串；已被占用时加数字后缀）。带 `id` 是更新：改名称、适用情况、标签、触发条件、摘要和正文，`enabled` 取发来的值，没发就保持原值；`builtin` 和 `createdAt` 不变。

各字段去掉首尾空白后：`name` 最多 60 个字符，`when` 最多 200 个字符，`tags` 最多 8 个、每个最多 24 个字符（重复的忽略），`match` 每栏最多 12 行、每行最多 200 个字符，`summary` 最多 600 个字符，`text` 最多 65536 个字符。名称、适用情况、触发条件、摘要和正文都不能为空。

| 项目 | 内容 |
| --- | --- |
| 字段 | `playbook`：SentinelPlaybookSave |
| 回复请求方 | `playbooks`、`error` |
| 广播 | 无 |
| 失败文案 | `打法卡内容不合法`、`这张打法卡不存在`、`打法卡最多 {max} 张`、`打法卡名称不能为空`、`打法卡名称过长（最多 {max} 字）`、`适用情况不能为空`、`适用情况过长（最多 {max} 字）`、`标签过长（最多 {max} 字）：{tag}`、`触发条件至少写一个`、`触发条件过多（每栏最多 {max} 个）`、`触发条件过长（最多 {max} 字）：{condition}`、`触发条件「{condition}」用不了：{error}`、`摘要不能为空`、`摘要过长（最多 {max} 字）`、`正文不能为空`、`正文过长（最多 {max} 字）` |

处理的结果通过 `playbooks` 回给发出消息的连接，带的是保存之后的卡。

失败回 `error`，已保存的卡保持原样：发来的不是一张卡（`playbook` 缺字段或类型不对）；要更新的 `id` 不存在；触发条件里有用不了的行，这时 `{error}` 是 `没有名为「{name}」的内置信号` 或 `正则无法解析：{error}`；或者超出上面写的任何一项限制。

```json
{
	"type": "save_playbook",
	"playbook": {
		"name": "SQL 注入（MySQL 报错）",
		"when": "参数会进数据库查询，响应里出现数据库报错",
		"tags": [
			"Web",
			"SQL 注入"
		],
		"match": {
			"all": [
				"@sql-error"
			],
			"any": [
				"mysql"
			]
		},
		"summary": "报错里带查询语句时，先确认是哪种数据库。",
		"text": "# SQL 注入\n\n1. 用单引号看报错。\n2. 用报错注入取数据。"
	}
}
```

### `delete_playbook`

删掉一张卡和它的正文文件。

内置卡不能删除，只能停用：删掉后下次启动还会写回来。停用和其它改动一样走 `save_playbook`。

| 项目 | 内容 |
| --- | --- |
| 字段 | `id`：string |
| 回复请求方 | `playbooks`、`error` |
| 广播 | 无 |
| 失败文案 | `这张打法卡不存在`、`内置打法卡不能删除，可以停用` |

处理的结果通过 `playbooks` 回给发出消息的连接，带的是剩下的卡。

失败回 `error`：`id` 不是任何一张卡，或者它是一张内置卡。

```json
{
	"type": "delete_playbook",
	"id": "sql-mysql"
}
```

### `test_playbooks`

拿一段文本试一遍已保存的启用中的卡，列出它会命中哪些卡。打法库页的「试一试」用它，让操作员在依赖一张卡之前先确认触发条件写得对。只做匹配：不执行任何东西，不调用模型，也不发送提醒。

| 项目 | 内容 |
| --- | --- |
| 字段 | `text`：string |
| 回复请求方 | `playbooks_test_result` |
| 广播 | 无 |
| 失败文案 | 无 |

处理的结果通过 `playbooks_test_result` 回给发出消息的连接。

```json
{
	"type": "test_playbooks",
	"text": "HTTP/1.1 200 OK\nContent-Type: application/json;charset=UTF-8\nSet-Cookie: JSESSIONID=8E0A2B1C; Path=/; HttpOnly"
}
```

## 下行消息（服务端 → 浏览器）

### `playbooks`

当前的卡，或者刚保存、刚删除之后的卡。

| 项目 | 内容 |
| --- | --- |
| 字段 | `playbooks`：SentinelPlaybookView[]；`signals`：SentinelPlaybookSignal[] |
| 发送时机 | 回复 `get_playbooks`、`save_playbook`、`delete_playbook` 时，只发给发出消息的连接 |

`playbooks` 按存储的顺序，内置卡在前。`signals` 是全部内置信号，`label` 按控制台当前的语言返回。

```json
{
	"type": "playbooks",
	"playbooks": [
		{
			"id": "fastjson",
			"name": "Fastjson 反序列化",
			"when": "Java 站点，请求体或响应里出现 JSON，还没有验证过反序列化",
			"tags": [
				"Java",
				"反序列化",
				"Fastjson"
			],
			"match": {
				"all": [
					"@java-site"
				],
				"any": [
					"@json",
					"@fastjson"
				]
			},
			"summary": "Fastjson 是 Java 的 JSON 库，开了 autoType 时会把 JSON 里 @type 指定的类实例化，可被利用执行代码。",
			"builtin": true,
			"enabled": true,
			"createdAt": 1763973000000,
			"updatedAt": 1763973000000,
			"text": "# Fastjson 反序列化\n\n适用：Java 站点，接口接收或返回 JSON，还没有验证过反序列化。\n\n## 1. 识别\n…",
			"textMissing": false
		},
		{
			"id": "sql-mysql",
			"name": "SQL 注入（MySQL 报错）",
			"when": "参数会进数据库查询，响应里出现数据库报错",
			"tags": [
				"Web",
				"SQL 注入"
			],
			"match": {
				"all": [
					"@sql-error"
				],
				"any": [
					"mysql"
				]
			},
			"summary": "报错里带查询语句时，先确认是哪种数据库。",
			"builtin": false,
			"enabled": true,
			"createdAt": 1763973000001,
			"updatedAt": 1763973000001,
			"text": "# SQL 注入\n\n1. 用单引号看报错。\n2. 用报错注入取数据。",
			"textMissing": false
		}
	],
	"signals": [
		{
			"name": "java-site",
			"label": "Java 站点特征"
		},
		{
			"name": "json",
			"label": "JSON 请求或响应"
		},
		{
			"name": "sql-error",
			"label": "数据库报错"
		}
	]
}
```

### `playbooks_test_result`

一段文本试出来的结果。`hits` 是它命中的每一张启用中的卡，按存储的顺序，最多 10 张；空数组表示没有命中任何卡。每条带 `id`、`name` 和命中片段 `evidence`（原文，压成一行）。监督者最后提不提醒，试跑不回答这个问题。

| 项目 | 内容 |
| --- | --- |
| 字段 | `result`：SentinelPlaybookTestResult |
| 发送时机 | 回复 `test_playbooks` 时，只发给发出消息的连接 |

```json
{
	"type": "playbooks_test_result",
	"result": {
		"hits": [
			{
				"id": "fastjson",
				"name": "Fastjson 反序列化",
				"evidence": "…tent-Type: application/json;charset=UTF-8 Set-Cookie: JSESSIONID=8E0A2B1C; Path=/; HttpOnly…"
			}
		]
	}
}
```
