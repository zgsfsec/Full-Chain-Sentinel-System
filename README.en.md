# Full Chain Sentinel System

**English** | [简体中文](README.md) · **Version 2.3.10**

An authorized penetration-testing agent by Zhigong Shanfang Lab, built on [pi](https://github.com/earendil-works/pi). A bilingual web console brings Web, mini-program, and mobile testing together with project environments, approval, and evidence management.

> **Use only against targets for which you hold written authorization.** Auto mode can run arbitrary commands; operators are responsible for the consequences. Read the [authorized-use statement and security boundaries](docs/security.en.md) before use.

[Community](#community) · [Quick start](#quick-start) · [Capabilities](#capabilities) · [MCP tutorial](docs/mcp.en.md) · [Documentation](#documentation) · [License](#license)

<a id="community"></a>

## Full Chain Sentinel community

Include **"全链哨兵"** in your greeting when joining.

<p>
  <img src="images/community-contact-1.png" width="260" alt="Full Chain Sentinel community contact one" />
  <img src="images/community-contact-2.png" width="260" alt="Full Chain Sentinel community contact two" />
</p>

[Community details and acknowledgements](docs/community.en.md)

---

<a id="quick-start"></a>

## Quick start

### 1. Download and start

Install and start Docker when using container executors; the built-in local executor does not need a Docker image. Download the archive for your operating system and architecture from [Releases](https://github.com/zgsfsec/Full-Chain-Sentinel-System/releases).

Linux x64 example:

```sh
tar -xzf sentinel-web-linux-x64.tar.gz
cd sentinel-web
chmod +x sentinel-web
./sentinel-web
```

On Windows, extract `sentinel-web-windows-x64.zip` and run `.\sentinel-web.exe` in PowerShell. Keep the `replayd/` directory next to the executable.

### 2. Set up the console

Open the **complete entry URL** printed at startup. Create an account, accept the authorized-use statement, prepare the tool image under Settings → Environment, and add an endpoint and assign the main model under Settings → Models. Then create a project.

When creating a project, choose a container executor (a work container and persistent gateway; switching proxies does not recreate the work container) or the built-in **Local** executor. The local executor runs directly as the user running the pi service with the host shell and installed tools, shared by all local projects. It has no sandbox or rollback, does not restrict files or commands to the project directory, and has no proxy, traffic audit, MITM, container security monitoring, or container start/stop. Creating a local project or switching between executor kinds asks for risk confirmation first.

Under Settings → Security, enable **Block private network connections** for the current project; it defaults off. This restricts container access to private networks, the host, other containers, and cloud metadata, with IP/CIDR, protocol, and port exceptions. Existing containers need an explicit rebuild to reduce privileges; `/work` survives, other installations do not. macOS, Linux, and Windows require Linux containers. See [security boundaries](docs/security.en.md).

Start with the main model and let auxiliary roles follow it, then assign dedicated models as needed. **Test connection** makes a minimal streaming call through the pi SDK using the saved protocol, credentials, custom headers, and compatibility settings. Save edits before testing.

### 3. Start testing

Describe your authorized scope and target in the conversation. Approval mode is the default. For mobile testing, connect a device first and enable its tools in the current conversation.

Enable additional capabilities as needed: **Traffic audit** on the Projects page, or **Credentials**, **Reports**, and **Work process** in a conversation. Traffic auditing and credential access are off by default. Reports require a type and template. See the [MCP tutorial](docs/mcp.en.md) to connect external tools.

[Deployment and startup flags](docs/deployment.en.md) · [Run from source](docs/deployment.en.md#section-2) · [Usage guide](docs/usage.en.md) · [Device setup](docs/mobile.en.md)

---

<a id="capabilities"></a>

## Capabilities

The screenshots below show the complete console running from source, using separate local projects and the real backend and Docker containers. Report template screenshots have been updated to **v2.3.4**; other captures retain their recorded versions. Empty records and disconnected devices are shown as captured. [Capture details](images/screenshots/README.md).

### 1. Project overview

See running tasks, pending approvals, findings, and conversations for the active project, with shortcuts from recent conversations and status panels.

![Project overview](images/screenshots/dashboard.png)

### 2. Conversations and persistent goals

Stream replies, reasoning, and tool activity; use conversation branches, files, a terminal, and subagents. Choose approval mode, presets, supervision, and device tools in the composer. Persistent goals continue in Auto or AI Approval mode.

![Conversation workspace and tool controls](images/screenshots/chat.png)

### 3. Projects and proxies

Projects isolate workspaces, conversations, and findings. New projects can use a Kali work container and persistent gateway or the built-in local executor directly on the host. Manage SOCKS5/HTTP, subscriptions, WireGuard, and OpenVPN profiles and switch container project exits at runtime.

<details>
<summary>View screenshots</summary>

![Projects and container management](images/screenshots/projects.png)

![Proxy profiles](images/screenshots/proxies.png)

</details>

### 4. Findings and asset library

Agent submissions require a reproducible POC: a complete script, filename, invocation, success criteria, and actual execution output. New findings start as confirmed, with separate model-review progress; there is no pending-confirmation status. The reviewer can raise or lower severity and CVSS, and its rating takes precedence while the original estimate remains available. Incomplete or failed reviews do not send finding notifications.

Filter findings, inspect POCs, evidence, review reasons, and change history, and export Markdown reports. The detail drawer keeps its review controls on top and spreads the rest over three tabs: finding information, reproduction, and other material. Older records without a POC remain readable. The asset library merges domains, IPs, services, and URLs per project, with tags, test notes, and linked findings.

<details>
<summary>View screenshots</summary>

![Finding filters and review](images/screenshots/vulnerabilities.png)

![Asset library and test records](images/screenshots/assets.png)

</details>

### 5. MITM Center

Start a project HTTP proxy, install its HTTPS inspection CA, and browse live traffic. Filter by method and status, inspect requests and responses, and send selected captures to WebFuzz.

<details>
<summary>View screenshots</summary>

![Actual captured proxy traffic](images/screenshots/mitm.png)

</details>

### 6. WebFuzz request workspace

Edit raw HTTP requests in tabs, select the project, direct, or MITM route, inspect response messages, bodies, and headers, search responses, and revisit history. This capture shows an actual 200 response from a local documentation server.

![Raw request and actual response](images/screenshots/webfuzz.png)

### 7. API modeling

Have the agent record a model of the project's business. Each run is one record with two parts, and the agent decides what each part is based on from what it has: **interface document** — an OpenAPI 3.0 document with the business entities, restored from actual responses where there is traffic and written from the interfaces the source declares when there is only source; **read the source** — when the work directory holds source, record each endpoint's call chain, where the caller is checked, the tables it touches, and the business rules behind it (state machines, ownership, cross-endpoint dependencies) for code audits. Every claim carries a code location, which the console does not verify against the files. Browse status, scope and the counts of both parts per project, inspect details, or export. Every agent can read the project's existing records, and in engineering mode the coordinator publishes an assignment whose objective asks for modeling; the member fetches the guide itself.

<details>
<summary>View screenshots</summary>

![Project API models](images/screenshots/api-modeling.png)

</details>

### 8. POC library and feeds

Search and reference Nuclei templates. Manage official or custom feeds, synchronization schedules, and update records under Settings → POC feeds. Synchronizing templates does not execute tests.

Manual, official, and scheduled syncs use the proxy network of the project selected when the sync starts. Retries keep that project even if the selection changes. With no selected project or no project proxy, downloads use the host network. An unavailable project proxy records a sync failure without falling back to direct access. Feeds and templates remain global.

<details>
<summary>View screenshots</summary>

![POC search and filters](images/screenshots/pocs.png)

![POC feeds and synchronization](images/screenshots/poc-feeds.png)

</details>

### 9. Open-source intelligence

Add GitHub or GitHub Enterprise repositories and branches in batches and watch commits on interval or Cron schedules. Review security updates, failed judgments, and check errors in one activity view; reproduce, rejudge, ignore, or inspect logs. Reproduction prepares vulnerable and patched source trees and creates an engagement.

<details>
<summary>View screenshots</summary>

![Open-source intelligence onboarding](images/screenshots/code-intel.png)

![Repository monitor configuration](images/screenshots/code-intel-create.png)

</details>

### 10. Android and iOS devices

Connect test devices through DroidBridge or SentinelBridge, manage reverse-connection credentials and device status, and enable shell, files, capture, dynamic debugging, and app analysis per conversation. Android requires root; iOS requires jailbreak. No devices were connected during capture.

<details>
<summary>View screenshots</summary>

![Android device setup](images/screenshots/android.png)

![iOS device setup](images/screenshots/ios.png)

</details>

### 11. Engagements and task orchestration

Paste an authorized target list and choose a doctrine so the coordinator can build a team of executors and verifiers: the coordinator only organizes work, publishing every piece of technical work as a public assignment on a shared blackboard; executors submit candidate artifacts and verifiers review them independently. The engagement page has Canvas, Posts, Members, and Coordinator tabs: the canvas lays each member's posts, assignments, artifacts and reviews out in a lane with the lines between them, zooms, replays, and shows a card's details on click. The operator talks to the coordinator alone: the Coordinator tab is that conversation, holding what you asked for, what the coordinator did about it and what it answered, and the input box exists only there. After completion the same tab accepts questions and additional work: questions keep the completed state, and the coordinator checks the environment and reopens the same engagement before adding members or publishing assignments; coordinator history survives restarts. The built-in counterfeit site mapping doctrine covers brand protection: the target list holds the organisation's own identifiers, such as its company name and domains, and the coordinator publishes assignments that use asset mapping and web search to find systems impersonating the organisation and look-alike phishing sites. Each one is verified read-only, recorded in the asset library, and listed in the report. Asset mapping or web search has to be enabled in Settings first. Engagement mode supports batch work and remains experimental.

<details>
<summary>View screenshots</summary>

![New engagement and target configuration](images/screenshots/engagement-create.png)

</details>

### 12. Approval and audit

Choose manual approval, Auto mode, or AI Approval. Browse AI decisions and automatic-approval logs by project, conversation, source, time, and keyword. Failed or timed-out AI judgments allow execution; see the security boundaries for coverage.

<details>
<summary>View screenshots</summary>

![Approval and tool-call audit](images/screenshots/approvals.png)

</details>

### 13. Execution supervision

Enable a supervision model and intervention policy for a conversation. Review phases, progress, stalls, loops, advice, and token usage to understand why work continues or stops. Configure policies in settings.

With 资产与工具 → Playbooks, the supervisor brings in exploitation know-how on demand: each class of vulnerability is a card (trigger, summary, full method). When a tool's output matches a card's trigger, the supervisor reminds the main agent to read it only if the card is relevant to the current test, at most once per card per conversation. Three cards ship built in (Fastjson, Log4j2, Shiro); cards can be added, edited, and switched off.

<details>
<summary>View screenshots</summary>

![Supervised conversations and execution status](images/screenshots/supervision.png)

</details>

### 14. Models and runtime environment

Manage endpoints in the model library and assign seven roles: main, gatekeeper, reviewer, supervisor, commander, monitor, and work-process analysis. Auxiliary roles can follow the main model. The environment page checks Docker, images, mounts, and directory access and configures mirrors, networking, and the default proxy.

When adding or editing a model, choose **Fetch remote models** to search and select model IDs using the current Base URL and API key without saving first. OpenAI-compatible, Anthropic, and Gemini endpoints are supported. Existing entries can reuse their saved key. Manual entry remains available when the provider has no listing endpoint; verify capabilities and pricing separately.

Configure model-specific request headers, reasoning levels, and compatibility options. Connection tests validate streamed model responses through the pi SDK and provide session routing identifiers for endpoints such as OpenCode Go. See [model request headers](packages/web/docs/model-request-headers.md) (Chinese).

<details>
<summary>View screenshots</summary>

![Model library](images/screenshots/models.png)

![Model roles (historical screenshot)](images/screenshots/model-roles.png)

![Actual Docker checks and network settings](images/screenshots/environment.png)

</details>

### 15. Permissions and agent presets

Control tool permissions and plugin access by agent type. Maintain reusable identities, context, and task instructions for conversations and orchestrated tasks.

<details>
<summary>View screenshots</summary>

![Agent tool permissions](images/screenshots/permissions.png)

![Agent presets](images/screenshots/presets.png)

</details>

### 16. Asset discovery and web search

Configure FOFA, 360 Quake, Qianxin Hunter, and Tavily. Manage credentials, verification, quota, and query records. Tools become available after the required permissions and credential checks pass.

<details>
<summary>View screenshots</summary>

![Asset discovery providers](images/screenshots/asset-discovery.png)

![Tavily keys and search settings](images/screenshots/web-search.png)

</details>

### 17. MCP and plugin center

Connect Streamable HTTP, legacy SSE, or stdio MCP servers under System → Settings → MCP. Test the connection and choose script access, on-demand loading, or direct tool exposure. MCP permissions, the server switch, and exposure mode determine how the agent can use tools. stdio runs on the console host and requires explicit acknowledgement.

See the [MCP tutorial](docs/mcp.en.md) for examples, permissions, OAuth, and troubleshooting. Use the plugin center when the platform should build and manage tool containers: connect local or remote plugin hosts, install official plugins, or upload packages. Plugins can also provide their own frontend.

<details>
<summary>View screenshots</summary>

![MCP servers](images/screenshots/mcp.png)

![Official plugin catalog](images/screenshots/official-plugins.png)

</details>

### 18. Team notifications

Create global notification groups under Settings → Notifications. Each group independently selects run reports, findings, open-source intelligence, goal completion, engagement completion, and POC sync failures, and can contain multiple DingTalk, Feishu, or WeCom robots, including repeated platforms. Each group picks which finding levels it is told about under Severity levels (critical, high, medium, low, info; all by default), matched against the final reviewed rating. A finding notifies only after successful model review; levels a group did not pick, disabled automatic review, queued/running reviews, and failed reviews do not notify. Automatic events reach matching enabled groups; manually enabling notifications in the composer sends to all enabled groups. Enable or disable groups and individual robots, test each robot, and inspect delivery results by group and recipient. Existing settings load as a default group, preserving channels, event choices, and the body character limit.

<details>
<summary>View screenshots</summary>

![Notification channels and events](images/screenshots/notifications.png)

</details>

### 19. Files and evidence

Open the conversation’s Files panel to upload or preview artifacts and download folders as archives. After Reports is enabled in a conversation, the agent can use `replay_capture` to preserve a real request/response as a PNG evidence artifact, and `replay_flows` to query its history; evidence capture goes through the approval chain.

<details>
<summary>View screenshots</summary>

![Project file panel](images/screenshots/files.png)

</details>

### 20. Report center

Archive reports from conversations, persistent goals, and engagement summaries under the globally selected project. Reports have two types: Markdown documents and HTML documents laid out by a template. After Reports is enabled in a conversation, the agent submits reports and evidence after substantive testing; ordinary questions do not generate reports. The coordinator submits a new report version at each completion, and the engagement finishes only after archival succeeds; earlier versions remain available, and member conversations do not submit separate reports. The same input on the engagement page accepts questions and additional work after completion: questions keep the completed state, and adding members or publishing assignments checks the environment and reopens the same engagement. Coordinator history survives restarts.

Search reports, filter by source, inspect rendered content or source, zoom images, download, and delete. Edit the title and Markdown on the left with a live preview on the right, including the selected HTML layout; save or cancel changes, recover drafts, and detect conflicting edits. Open a standalone report page and share its URL with authenticated console users without changing their active project. Download a complete ZIP bundle containing the report, images, attachments, and linked finding evidence. Markdown reports offer a separate `.md` download; HTML reports offer a single `.html` file with embedded images. Archived materials remain available after containers stop, are recreated, or are deleted.

**Types and templates:** choose a report type and one of its templates when enabling Reports or creating an engagement. There is no default template. Six built-in Markdown templates cover penetration tests, code audits, security checks, vulnerability reproduction, CTF write-ups, and threat tracing. Built-ins can be copied and edited; custom templates are shared across projects. Templates are saved as snapshots, so later edits or deletion do not change existing conversations, engagements, or reports. A paused or unstarted engagement can change its template.

**HTML reports:** the agent still submits Markdown, with the sections and fields required by the selected template. The console applies the HTML/CSS layout for display and export. Built-ins include simple, formal, chapter-based, and red-team layouts. Custom templates support body/section placeholders, fields, charts, and expandable sections without scripts. Required sections and fields are validated. HTML reports can be printed or saved to PDF through the browser; Markdown reports do not export HTML, and HTML reports do not offer a separate Markdown download.

<details>
<summary>View report and template screenshots</summary>

![Markdown report templates](images/screenshots/report-templates.jpg)

![Markdown template editor and live preview](images/screenshots/report-template-editor.jpg)

![Compact report controls and template settings in a conversation](images/screenshots/chat-report-template.jpg)

</details>

The editor preserves existing archived images and does not currently upload new images. See the [report center guide](docs/report-center.md) (Chinese) for submission, image limits, and data deletion rules.

<a id="traffic-audit"></a>

### 21. Traffic auditing and history export

Enable **Traffic audit** on the Projects page and open Execution & Audit → Traffic to inspect requests from the work container without configuring a capture proxy for each tool. Egress remains configured on the Proxies page. Automatic auditing and the manual MITM Center keep separate records.

- Off by default. When enabled, records HTTP/HTTPS and JavaScript, excluding CSS, images, audio, video, and fonts. HTTP/1.1 and HTTP/2 retain requests and responses; WebSocket retains its handshake. Other protocols and HTTP/3 connection metadata are opt-in.
- Filter by host, path, query, protocol, method, status, and time; a separate search box checks request and response bodies. Details show request and response side by side, with saved-message downloads.
- Export all matching records as JSONL, including headers and Base64-encoded saved messages. Exporting without filters requires confirmation. A filter with no matches has no records to export.
- Settings control the saved-message size, age, and storage limits: defaults are 2 MiB per side, 30 days, and 10 GiB per project. A minute-based cleanup removes oldest records when either retention limit is exceeded. Disabling auditing preserves history.

The project CA is installed in the work container. Certificate pinning, private trust stores, and mutual TLS can limit inspection. Capture failures show a reason and retain the selected egress; the first failed connection may need retrying. History contains only supported traffic captured while auditing was enabled; filtered, truncated, expired, and previously uncaptured data cannot be recovered. See [project gateway](packages/web/docs/project-gateway.md) (Chinese).

### 22. Credential center

Store system, database, device, and application credentials per project. Import CSV/JSON, merge duplicate records, confirm availability manually, or ask an agent to verify credentials. Credential access is off by default per conversation; verification results are bound to credential revisions.

Records use AES-256-GCM encryption; backups require both the database and its key. Explicit agent reads place plaintext in model context and conversation records. See [credential center](docs/credentials.md) (Chinese).

### 23. Security checks

Under Engagements → Security checks, select rules, provide targets, optionally associate credentials, and configure execution and schedules. Checks reuse the engagement's progress and report archival. Maintain local rules or synchronize GitHub sources; selected versions and requirements are frozen at submission. See [security checks](docs/security-checks.md) (Chinese).

### 24. Work process

Enable recording for a conversation under Execution & Audit → Work process. Visible messages, tool results, and task records become a goal tree and workflow graph with evidence references. Analyze history, pause, retry, and follow child-agent branches.

This analysis runs independently of supervision and does not send instructions to the executing agent. It uses its own model role and additional tokens; inferred relationships should be checked against evidence. See [work process](docs/work-process.md) (Chinese).

### 25. Threat tracing

Connect WAF, firewall, or security-monitoring sources under Intelligence → Threat tracing. Sources use individual tokens to submit source IPs and alert metadata. The console deduplicates them per project and, when automatic analysis is enabled and its threshold is reached, creates tracing engagements using the selected doctrine. See [source integration and batch policies](docs/threat-intelligence.md) (Chinese).

<a id="container-security"></a>

### 26. Container security

Enable it per project under Execution & Audit → Container security; it is off by default. The console then starts a sidecar collector container `sentinel-watch-<project id>` for the project: it shares the host PID namespace, has no network, keeps only `SYS_PTRACE`, `DAC_READ_SEARCH` and `CAP_KILL`, reads `/proc` and key files, and never intercepts a process. It samples the work container's processes periodically (15 seconds by default) and checks persistence files, core programs and instruction files in the workspace (every 10 minutes by default). The console journals every command it runs itself and tags each `docker exec` with an environment marker; during reconciliation a process its command explains counts as expected, one nothing explains goes to the model or is marked suspicious by behaviour, and a process whose marker was not issued by the console counts as of unknown origin. Processes already running when monitoring starts are the baseline: listed, never judged. A honeypot that makes the agent load a file whose detached process calls back to the attacker's server after the command ends raises a high-severity alert with the target address; a process still talking to the network after its command ended is pushed too, and one that only resolved DNS is medium. Files changed by the console's own file tools do not raise alerts. Alerts keep the latest 500 per project, and pushes use the new "container security alerts" notification category.

The page has three sub-pages — Alerts, Processes, Inspection log — with the monitoring state and the AI judgment section above them. "Check now" samples and judges immediately, "Full check" also scans persistence and key files, and "Inspect now" runs every process through the pipeline. The process table lists each process by origin, verdict and established connections, can be searched by command or PID, can show only unacknowledged and suspicious entries, and opens to the full command, working directory, verdict basis and evidence (script head, memory maps, code repository origin, executable SHA-256). A running process can be given extra evidence or force-ended (with a second confirmation; the collector signals it only after checking the process start time and that it belongs to this project's work container). Settings change the process and file check intervals, disable a single rule temporarily (a disabled rule only marks the process list, with no alert and no push), and maintain executable / address / domain allowlists and extra target scope. The page refreshes every 5 seconds and slows down while the tab is hidden.

**AI judgment and automatic response**: processes the rules cannot explain go to the "container guard" model role (`guard`, follows the main model by default; pick a model that does not think). The console writes one process as a narrative and asks the model for a single JSON object: one of four classes, two 0–1 confidences, one sentence of reasoning and one sentence of advice; the smaller of the two confidences is the score. From the alert threshold (0.4 by default) the alert becomes high severity and is pushed; from the kill threshold (0.8 by default), with no protection in the way, the console ends that process and the processes it started that are still running (at most 32 at a time) and records the result in the alert's `aiAction`. AI can only add, never veto: an alert the rules already made high is not downgraded because the model called it normal, high alerts are pushed without waiting for the model, and a hackback verdict pushes once more with the reasoning and advice. The model itself has no tools and no execution rights; its "advice" is text for the operator. Why a process was not ended is recorded in `held`: the project turned automatic response off, the score was below the threshold, a console command names the process, it is the console's own traffic watchdog, it is allowlisted, a person started it in the web terminal, it had already exited, nothing outside the model corroborated it, or the analysis was manual. A manual "AI analysis" never ends a process.

**Periodic inspection and the inspection log**: every 15 minutes by default (can be turned off) the console takes a fresh sample and runs every process through a screen — at most 50 processes per call, each scored — then judges in full the top 8 scoring 0.3 or above; only the full judgments raise alerts or trigger automatic response, and baseline processes are included. Every finished inspection, scheduled or manual, is recorded with its result, the number of screened and fully judged processes, its duration and the model used; processes judged benign are recorded too. Expanding an entry shows each fully judged process as it was — command, verdict, reasoning, and what was done (which processes were ended, or why none was) — and links to the process if it is still running or to its alert. The log is stored per project, keeps the latest 500 entries, survives turning monitoring off, and survives a console restart.

Stopping, rebuilding or deleting a project handles the collector container accordingly, and deleting a project removes its data as well.

See the [feature reference](docs/features.en.md), [usage guide](docs/usage.en.md), and [security boundaries](docs/security.en.md) for requirements, workflows, and limitations.

---

<a id="documentation"></a>

## Documentation

| Topic | Guide |
| --- | --- |
| Installation, HTTPS, flags, persistent operation | [Deployment](docs/deployment.en.md) |
| Full capabilities and configuration conditions | [Feature reference](docs/features.en.md) |
| Projects, Web / mini-programs, engagements, approval, POCs | [Usage guide](docs/usage.en.md) |
| HTTP proxy, HTTPS CA, captured traffic | [MITM Center](docs/mitm-center.md) (Chinese) |
| Automatic work-container traffic history, retention, egress | [Traffic audit](#traffic-audit) · [Project gateway](packages/web/docs/project-gateway.md) (Chinese) |
| Manual request replay and response inspection | [WebFuzz](docs/webfuzz.md) (Chinese) |
| Android and iOS devices | [Mobile setup](docs/mobile.en.md) |
| Proxy switching, gateways, project migration | [Project gateway](packages/web/docs/project-gateway.md) (Chinese) |
| Asset reporting, linked findings, exports | [Asset library](docs/asset-library.md) (Chinese) |
| Report templates, archived evidence, live editing, complete bundles | [Report center](docs/report-center.md) (Chinese) |
| MCP setup, HTTP / SSE / stdio examples, troubleshooting | [MCP tutorial](docs/mcp.en.md) |
| Credential import, verification, access, encrypted backups | [Credential center](docs/credentials.md) (Chinese) |
| Check rules, targets, scheduled engagements | [Security checks](docs/security-checks.md) (Chinese) |
| Goal trees, workflow graphs, historical analysis, evidence | [Work process](docs/work-process.md) (Chinese) |
| WAF / firewall alert integration and tracing engagements | [Threat tracing](docs/threat-intelligence.md) (Chinese) |
| Work-container process monitoring, AI judgment, automatic response, inspection log | [Container security](#container-security) |
| Local and remote plugins | [Plugin center](docs/plugin-center.md) (Chinese) |
| Plugin development and frontend | [Authoring](docs/plugin-authoring.md) · [Plugin UI](docs/plugin-ui.md) (Chinese) |
| Repository structure, builds, tests | [Development](docs/development.en.md) |
| Frontend and backend HTTP / WebSocket interfaces | [Interface contract](packages/web/docs/contract/README.md) (Chinese) |
| Authorization, approval scope, data boundaries | [Security boundaries](docs/security.en.md) |
| Check releases and update manually | [Version checks](docs/version-updates.md) (Chinese) |

<a id="license"></a>

## Upstream and license

This project is a derivative work (fork) of [pi](https://github.com/earendil-works/pi). **It is not an official upstream project** and is not affiliated with the upstream team.

The upstream code is released under the MIT License, copyright Mario Zechner. The full license is in [LICENSE](LICENSE). This repository retains that license and copyright notice and adds penetration-testing system prompts, the web console, the containerized workspace, and the Android device plugin.

- Upstream repository: https://github.com/earendil-works/pi
- Copyright for the additions in this repository belongs to the project authors and is also released under MIT.
- Exception: [packages/coding-agent/examples/extensions/doom-overlay/doom/](packages/coding-agent/examples/extensions/doom-overlay/doom/) contains GPLv2 DOOM binaries and corresponding source. It is not MIT-licensed; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Star History

<a href="https://www.star-history.com/?repos=zgsfsec%2Ffull-chain-sentinel-system&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=zgsfsec/full-chain-sentinel-system&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=zgsfsec/full-chain-sentinel-system&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=zgsfsec/full-chain-sentinel-system&type=date&legend=top-left" />
 </picture>
</a>
