# MCP tutorial

[Home](../README.en.md) · [简体中文](mcp.md) · [Plugin center](plugin-center.md) (Chinese)

MCP (Model Context Protocol) lets agents use tools exposed by external services, such as documentation search, file queries, or existing testing platforms. This guide covers **System → Settings → MCP** in the Full Chain Sentinel Web console.

The workflow is: **add a server → test → save and enable → allow MCP → verify a real tool call**. A successful connection test verifies initialization and tool discovery. Actual tool execution also depends on permissions, exposure, and server-side authorization.

## 1. Choose a transport

| Transport | Configuration | Execution location | Use when |
| --- | --- | --- | --- |
| HTTP | MCP URL, optional headers | You or the provider runs the service; the console connects outbound | The server provides Streamable HTTP, often at `/mcp` |
| SSE | SSE URL, optional headers | The console opens a persistent connection to the service | The server explicitly uses legacy HTTP+SSE, often at `/sse` |
| stdio | Command, arguments, environment, working directory | A child process on the console host | A local server starts through node, python, npx, uvx, etc. |

Use the protocol and endpoint documented by the server. Replacing `/sse` with `/mcp` does not upgrade a server. A website, model completion endpoint, or OpenAPI document URL is not an MCP endpoint.

HTTP/SSE requests originate on the console host, and stdio runs there too. **The project proxy does not automatically proxy MCP connections.** In a remote deployment, `127.0.0.1` means the console machine, not the browser's machine. A separately deployed MCP container must expose a port reachable by the console.

## 2. Example: an HTTP service

Assume you have a Streamable HTTP documentation service at `https://mcp.example.com/mcp` using Bearer authentication. Replace all example addresses and tokens with your actual values.

1. Open System → Settings → MCP and click **Add server**.
2. Enter the following. Direct exposure makes the first verification easier; switch back to script access when connecting many tools.

| Field | Example |
| --- | --- |
| Name | `docs` |
| Transport | HTTP |
| URL | `https://mcp.example.com/mcp` |
| Headers | `Authorization: Bearer YOUR_TOKEN` |
| Exposure | Direct |
| Request timeout (seconds) | `60` |
| Description | Search team documentation relevant to the current task |
| Enable after saving | On |

Headers use one `Name: Value` per line:

```text
Authorization: Bearer YOUR_TOKEN
X-Workspace: security-lab
```

You can reference a host environment variable available **when the console process starts**:

```text
Authorization: Bearer ${DOCS_TOKEN}
```

Set it in the host terminal or service manager that starts the console. Exporting a variable in a project terminal, work container, or browser does not change an already running console's environment. Restart the console after updating its host environment.

3. Click **Test connection** at the bottom of the drawer. Success reports a tool count and, when available, a resource count. Zero tools may indicate a resource-only server or insufficient account permissions.
4. Click **Save**. Testing uses the current draft and does not save it.
5. Enable the main agent's MCP permission under Settings → Permissions. Verify an actual call as described in section 5.

Leave headers empty for an unauthenticated local service. Use the authentication header required by the server; it need not be named Authorization.

## 3. Example: legacy SSE

Follow the HTTP steps, select **SSE**, and enter the server's SSE endpoint, such as `https://mcp.example.com/sse`. Header syntax is unchanged.

Legacy SSE first opens a persistent connection. The server sends an `endpoint` event identifying the message URL, and responses arrive through the persistent stream. Reverse proxies must support both. Opening a URL that returns events alone does not verify MCP initialization.

Prefer Streamable HTTP when the server supports it, using the actual documented HTTP endpoint.

## 4. Example: a stdio file server

stdio commands execute on the **console host**, outside the Kali work container. Starting the process does not go through bash approval. Acknowledgement of host execution is required before saving or testing. Multiple conversations may start separate processes, so a single-instance listening service should not be configured as a stdio command.

For a directory-listing check, prepare a dedicated host directory, such as `/srv/sentinel-mcp-demo`, rather than allowing access to your entire home directory. Install Node.js and npm on the host and make npx available in the environment that starts the console.

| Field | Example |
| --- | --- |
| Name | `filesystem` |
| Transport | stdio |
| Command | `npx`, or its absolute host path |
| Arguments | One per line, as below |
| Working directory | `/srv/sentinel-mcp-demo` |
| Environment | Empty unless the service needs it |
| Exposure | Direct |
| Description | Access only the host MCP demonstration directory |
| Host execution acknowledgement | Checked |
| Enable after saving | On |

Arguments:

```text
-y
@modelcontextprotocol/server-filesystem
/srv/sentinel-mcp-demo
```

These are three arguments, not one shell command. Do not add shell quotes around individual lines. npx with `-y` downloads and executes the package when needed: verify its source, and use a reviewed version or a preinstalled package for long-term deployments. Initial installation may exceed the 20-second connection-test deadline. Preinstall on the host, then use node and the absolute path to the installed server entry point. On Windows, use the actual node.exe and server `.js` paths with your drive-letter directory.

Environment entries use one `KEY=VALUE` per line:

```text
API_KEY=${TOOLS_KEY}
LOG_LEVEL=info
```

Leaving the working directory empty uses the conversation's project workspace on the host. The working directory is not a filesystem sandbox. Configure allowed directories in the file server itself. `/work` belongs to the project container and is not a host stdio path. To access project files, use that project's host workspace and restrict it through the server's own authorization controls.

stdio carries MCP messages on stdin/stdout. Custom servers must write ordinary logs to stderr; banners or debug output on stdout can break the protocol.

## 5. Verify agent access

Server names allow letters, numbers, underscores, and hyphens. A search tool on `docs` is usually registered as `mcp__docs__search`. Hyphens become underscores; long or conflicting tool names receive a hash suffix. Discover the actual tool name and schema instead of guessing.

Example instruction:

```text
Use the docs MCP server. First discover its document-search tool and read its
parameter schema, then search for “test environment deployment”. Search only;
do not modify documents. Return the actual result and its source.
If no tool is available or the call fails, explain the problem. Do not substitute
another tool and claim the MCP call succeeded.
```

For the file server:

```text
Use filesystem MCP to list filenames in /srv/sentinel-mcp-demo.
Confirm that the server allows that directory. List only; do not write or delete.
```

Expand the tool card in the conversation to confirm a real MCP call and response. Settings → Permissions also shows mounted tools. Connection tests initialize and discover tools; they do not execute every tool's business operation.

### Exposure modes

| Mode | Agent access | Requirements and tradeoff |
| --- | --- | --- |
| Script access `codemode` (default) | Discover with `searchTools()` inside a codemode script, then call the actual definition | Enable MCP and codemode; useful for many tools or orchestration |
| On-demand `deferred` | Discover and load through `tool_search`, then call directly | Enable MCP and tool_search; avoids declaring everything up front |
| Direct `direct` | Included directly in the model's tool list | Enable MCP; straightforward for setup, but uses more context with many tools |
| Hidden `hidden` | Connected, without a callable tool entry point | Change exposure before calling tools |

Exposure does not grant additional server-side access. Hidden differs from disabled: disabled servers are not connected by conversations.

### Changes and status

- Saving, deleting, or enabling/disabling a server rebuilds loaded conversations. Stop running conversations or wait for completion before changing configuration.
- Saving is not a separate connection test, but rebuilding conversations can connect to servers and start stdio processes.
- Mounted means enabled and, for stdio, acknowledged. It is not proof of a live connection; MCP permission and a usable exposure path are also required.
- Drawer tests use the draft, do not change running conversations, do not save configuration, and do not update the stored row's historical test status. The connection test waits up to 20 seconds. The tool request timeout defaults to 60 seconds and accepts 1–3600 seconds.
- Custom MCP servers are global configuration and can be connected by conversations from different projects. Per-server switches on Permissions and MCP are the same setting and apply to all agents. Subagent tool permissions cannot exceed the main agent's permissions.

## 6. OAuth sign-in

The Web form does not implement an interactive browser OAuth flow. If testing reports that sign-in is required, use the sentinel CLI on the console host with the same agent configuration directory.

**Web and CLI server configuration files differ:** Web uses `mcp-servers.json`; CLI uses `mcp.json`. Adding a server only in Web and running `sentinel mcp login docs` may therefore report an unknown server. First register a CLI entry with the **same name and URL**, then sign in:

```sh
export SENTINEL_CODING_AGENT_DIR="$HOME/.sentinel/agent"
sentinel mcp add docs --url https://mcp.example.com/mcp
sentinel mcp login docs
```

Replace the directory with the actual Web console configuration directory. The CLI entry supports sign-in; separately save and enable the Web entry. Leave a fixed Authorization header unset for OAuth. Credentials are stored in `mcp-auth.json`, keyed by normalized server name and URL, which must match on both sides.

The sentinel CLI and the published sentinel-web executable are separate commands. sentinel-web has no mcp login subcommand. After building the backend from source, replace sentinel in the commands above with `node packages/coding-agent/dist/cli.js`, run from the repository root. A standalone Web deployment needs the corresponding project CLI separately; if the service supports a fixed token, the HTTP header setup is another option.

Follow CLI prompts to authorize in the browser. For SSH deployments, follow callback instructions or paste the complete redirect URL when prompted. Retest in Web after sign-in. Services requiring pre-registered clients, custom scopes, or advanced OAuth settings may require configuration beyond what the Web form exposes.

## 7. Approval behavior

Starting an MCP server and calling its tools are separate operations. stdio starts on the host, including during connection tests. AI Approval does not move that process into the work container.

Configure MCP tool judgments under Settings → Models → Gatekeeper settings. Judgments run only when the conversation uses **AI Approval** and MCP tool judging is enabled. Plugin tools additionally require Include plugin tools. A block prevents execution; failed or timed-out judgments allow execution and record the reason. Manual approval mode does not show a bash approval card for each MCP call.

Restrict access through server accounts, directory allowlists, and tool permissions. Returned data can enter model context and conversation records; keep unrelated credentials and business data out of calls.

## 8. Migration, backups, and troubleshooting

Web configuration is `<agent-directory>/mcp-servers.json`, normally under `~/.sentinel/agent`; the page footer shows the actual path. Headers and environment values are stored as configuration text with mode 0600. Environment references retain their literal `${VAR}` text. The settings page reads these fields; they do not use model API keys' hidden-value mechanism. Treat backups as credential-bearing files, and protect mcp-auth.json when using OAuth.

Do not paste another client's `{"mcpServers": {...}}` directly into the Web configuration file. Migrate entries through the form: keep the name, enter the command, put each args item on a separate line, convert env to KEY=VALUE and headers to Name: Value, and select the actual HTTP/SSE protocol. Neither project nor agent-directory mcp.json is automatically imported by Web.

| Symptom | Check |
| --- | --- |
| Test succeeds, but agent has no tools | Save and enable, allow MCP for the relevant agent, match exposure with codemode/tool_search permissions, and wait for conversation rebuilding |
| ENOENT / executable not found | Install the runtime on the host; check the console's PATH or use an absolute executable path. Installing it only in the work container does not help |
| EACCES / missing directory | Check the host execution user and real paths. A remote console cannot directly access files on the browser computer |
| stdio initialization or JSON parsing failure | Check per-line arguments, remove shell quoting/pipes, and move non-protocol stdout logging to stderr |
| HTTP 404/405 or HTML response | Verify MCP path, HTTP/SSE protocol, and reverse proxy routing; a reachable homepage does not prove MCP support |
| 401/403 / sign-in required | Check headers, host variables, account permissions, or the CLI's matching name and URL for OAuth |
| Connection refused / timeout | Check listening address, port publishing, firewall, DNS, reverse proxy, and first-run package installation from the console host |
| TLS errors | Configure a trusted CA for the console runtime and verify hostname and certificate chain. Browser trust does not establish Node.js trust |
| A tool returns isError | Initialization worked; inspect that tool's arguments, dependencies, authorization, and timeout |
| Cannot save | Use a valid name, command and acknowledgement for stdio, or URL for HTTP/SSE; end running conversations before changing configuration |

Use test results, conversation tool cards, and console logs first. SDK MCP connection logs are normally in mcp.log under the agent directory. Remove tokens, header values, and environment secrets before sharing diagnostics.
