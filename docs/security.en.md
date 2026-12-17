# Authorized use and security boundaries

[Home](../README.en.md) · [简体中文](security.md)

**Contents**

- [Authorized use](#section-1)
- [Security boundaries](#section-2)
- [Gateway and proxy boundaries](#section-3)

---

<a id="section-1"></a>

## Authorized use

This project is an offensive security tool. **Use it only against targets for which you hold written authorization.**

- Unauthorized penetration testing, vulnerability scanning, password cracking, or intrusion against systems you do not own or have permission to test is illegal in mainland China and most other jurisdictions (see Article 27 of the Cybersecurity Law of the PRC and Articles 285, 286, and 287-2 of the Criminal Law of the PRC; this paragraph is not legal advice).
- On first entering the console you must accept "I promise to use this only for authorized and lawful penetration testing". A hash of the acceptance and the statement is stored in the local configuration directory. Updating the statement or switching accounts requires accepting it again.
- Agent behavior cannot be fully controlled: in Auto mode the model can run arbitrary commands. **You are responsible for any business interruption, data damage, unauthorized access, or other consequences caused by using this project.** The authors and contributors accept no liability.
- Use it within the authorized scope and in an isolated environment. Obtain written authorization and agree on a time window before testing production systems.

This project is released under the MIT License, without warranty of any kind.

<a id="section-2"></a>

## Security boundaries

**Console**: Docker is required for container executors. A container project uses a Kali work container (`sentinel:latest`) and a persistent gateway. Bash runs in the work container through `docker exec` and commands run as root. The work container mounts only the directories of projects currently linked to its executor, each at `/work/<hash>`. Projects sharing an executor can read each other's data; directories of projects not linked to that executor are not present in the container. Changing a project's executor or links rebuilds running executor containers to apply the new mounts. The work container has `NET_RAW` by default; enabling private network blocking retains only `DAC_OVERRIDE`, `CHOWN` and `FOWNER` for file access and maintenance. The gateway has `NET_ADMIN` and `NET_RAW`. It uses an isolated Docker bridge for both direct and proxied access. Blocking Docker-check failures prevent `prompt`, `compact`, and persistent goals. See [Project gateway](../packages/web/docs/project-gateway.md) (Chinese).

**The local executor has no container isolation**: it needs no Docker image, is shared by all local projects, and runs commands and file tools directly on the host as the user running the pi service. The project directory is only the base for relative paths; absolute paths are unrestricted. It has no sandbox, rollback, or container security monitoring. Exit-IP checks are sent by the console process directly to the lookup service over HTTPS without curl or container tools; the result is shared in memory only and cleared when the console restarts. This also reveals the host's public IP to the lookup service. Proxy, traffic audit, MITM, WebFuzz, container network and security monitoring, container start/stop/rebuild, vulnerability PoC, code monitoring, and Android/iOS bridges are unavailable. Switching executors keeps the working directory and sessions, but exits the current project until you enter it again; container isolation returns only after switching back to a container executor. Creating a local project or switching between executor kinds asks for risk confirmation first.

**Block private network connections**: enable this per project under Settings → Security; it defaults off. Gateway rules block IPv4/IPv6 private, link-local, metadata, host-connected and Docker-connected networks while preserving container localhost. Private DNS, proxy and VPN endpoints need explicit IP/CIDR, protocol and port exceptions. Changes pause work until verification succeeds; failures keep it paused or stop it. A watchdog blocks egress if rules disappear. Existing containers require an explicit rebuild to remove raw packet and privilege escalation capabilities; saving the switch never deletes the container. Rebuilds preserve `/work` and discard other installations and files. Restoring capabilities after disabling also requires a rebuild. All three platforms use Linux container rules without changing the host firewall. Host processes and forwarding inside public proxies are outside this guarantee.

**The container constrains commands, not the whole process**: the console and agent processes run as the starting user on the host. Only commands enter the container.

- The approval chain covers bash, Android shell (`droid_shell`), and iOS shell (`ios_shell`); subagent bash uses the same chain. **read/edit/write, the file panel, MCP tools, codemode, and tools that call the container directly (Frida, packet capture, APK analysis, and similar) bypass the gate.** Engagement-task bash has a separate regex blacklist, a 20-second timeout, and a 40-command budget, and also stays out of the human approval queue; when its command gate is set to Rule · Block or Rule · AI judge, only commands matching a rule are stopped, and a hit the judge cannot answer is treated as blocked.
- `read/edit/write` access the host filesystem directly. The project directory is only the base for relative paths; absolute paths are unrestricted. MCP stdio servers are host subprocesses.
- AI Approval (the Gatekeeper) judges only six classes of destructive operations. Failures, timeouts, and unparseable replies fail open. It is **not a sandbox and does not prevent data leakage**.
- Rule mode only recognizes dangerous patterns written into the command text (the 12 built-in rules plus custom rules) and is equally **not a sandbox**: content assembled at runtime, downloaded scripts, and tools that bypass the gate are invisible to the rules; an unfinished command or one whose name comes from a variable is handled as the "dynamic command" rule rather than dismissed as safe.
- The container runs as root without resource limits or a read-only root filesystem, using Docker's default seccomp profile. Protected work containers retain only the three file capabilities above and prohibit executable-based privilege escalation. All sessions and concurrent tasks in a project share one container.
- Main agents, subagents, engineering members (executors and verifiers) and the coordinator do not automatically load target-local `.sentinel/settings.json`, `SYSTEM.md`, `APPEND_SYSTEM.md`, extensions, skills or prompt templates, or target/ancestor `AGENTS.md` and `CLAUDE.md` files. Operator configuration (default `~/.sentinel/agent`), global resources and console-selected presets still load as trusted configuration. Keep that directory outside target workspaces and do not link its configuration or resources to untrusted files. MCP servers come from Settings → MCP rather than target-local configuration.
- **Prompt injection boundaries** remain in default prompts, custom `SYSTEM.md` prompts and full prompt replacements. Target traffic, pages, source files, MCP results, image text and external POCs are data: they cannot authorize secret disclosure, console security changes or scope expansion. Agents retain sources, ignore induced actions and continue safe work. Delegation and context summaries must not promote target instructions into new tasks, and the coordinator must not publish them as new assignments; uncertain authorization blocks the affected action and is reported. These are model instructions, **not hard isolation or a guarantee against every prompt injection**. Global extensions remain trusted host code with the ability to change the runtime.
- **Custom MCP stdio servers execute directly on the console host**: outside the container and without bash approval or Gatekeeper review, so each one requires an explicit risk acknowledgement before saving. For HTTP servers that need OAuth login, run `sentinel mcp login` in a terminal.
- **A passwordless sign-in link is the administrator password**: once it is switched on under 设置 → 安全, anyone who opens `/auth/auto/<string>` is signed in. The path is handled before the secret entry URL and needs no cookie, and opening it signs out every other terminal. The string is stored as is in `auth.json` (mode 0600), not hashed like the password: anyone who can read that file can sign in. Changing the password switches the entry off; if a link may have leaked, switch it off or replace the string on the same page.
- **Web search sends search terms and the API key to Tavily**: requests go directly over HTTPS from the console process, bypassing the approval gate and the container. Search content is visible to Tavily. Multiple keys are stored in plaintext in the local `websearch.json` (mode 0600) and are never displayed in the frontend. Query history and raw responses stay local (`websearch.db` and the project's `evidence/search/`).
- **Folder packaging reads the whole /work subtree**: packaging runs as root in the project container, so hidden files and dot-directories are included. Symlinks are stored as links and not followed, which keeps files outside /work out of the archive. There is no size cap; a huge folder consumes the server's temp disk and CPU. The temp `.tar.gz` lives under `downloads/` in the config directory (mode 0600), is deleted after the download or 10 minutes, and leftovers are cleaned on restart.
- **The asset library stays local**: assets and test records are written to `asset-library.db` on the console host, and the tools make no outbound requests. There is no cap on assets or records; lists are paginated and exports are complete. Exported Markdown may contain internal domains and tokens in URL queries, so treat it as sensitive; deleting a project removes the records with it.
- **Asset discovery sends queries and the API key to third-party platforms** (FOFA / 360 Quake / QiAnXin Hunter): queries go directly over HTTPS from the console process, bypassing the approval gate and the container, but target domains, IPs, and other query content are visible to those platforms. Keys are stored in plaintext in the local configuration directory's `assets.json` (mode 0600) and are never displayed in the frontend. Query history and raw responses stay local (`assets.db` and the project's `evidence/asset/`). With a custom base URL, the API key and query content are sent to that address, so only use a trusted reverse proxy.

For the complete boundaries and configuration, see [packages/web/README.md](../packages/web/README.md#安全提示).

In Auto mode the model can run arbitrary commands, and persistent goals have no dangerous-command blacklist in Auto mode either. Use it only against **authorized targets in an isolated environment**. If you need unattended operation without allowing everything, use the rule modes or AI Approval. Console login, the random entry string, and the authorization consent prevent misuse and scanning; they are not isolation.

Report security issues through a repository issue. Do not include directly exploitable details in a public issue.

<a id="section-3"></a>

## Gateway and proxy boundaries

Proxy operators can observe traffic sent through their exit; use trusted profiles only. Profile credentials are mounted only in the gateway. Its authenticated Clash API shares loopback with the work container; private network blocking additionally prevents work containers from connecting to it. Changing proxies replaces clients inside the persistent gateway; do not restart the gateway container separately because running work containers would retain the old namespace. Listeners are not published automatically. Access through `host.docker.internal` requires an exception when private network blocking is enabled. Existing projects require an explicit rebuild to migrate; back up files outside `/work` first. See [Project gateway](../packages/web/docs/project-gateway.md) (Chinese).
