# Connect AgentEditing

Use this flow when the user says “set up AgentEditing”, when the `openchatcut`
MCP server is missing, or when its endpoint cannot be reached.

## 1. Identify the instance

Start the requested app, then open the plug button in the editor. The installed
server is normally `openchatcut` on port 5199. The isolated development checkout
is usually `agentediting-dev` on 5200. Use the actual URL displayed there,
including a remembered fallback port. Never try credentials against unknown
listeners. Never replace an installed connection with a development one.

## 2. Register the MCP server

### Codex for Windows

1. Check the CLI version and desktop handler separately. Select the trusted
   Codex working directory to inspect its effective project override. A video
   project and a Codex workspace are different. Unknown means unverified.
2. In installed AgentEditing review the proposed change. Confirm only if the
   destination and variable are correct. An existing disabled or conflicting
   entry is left intact. If the configuration directory is absent, confirm
   its creation first. Review the new preview before adding a connection.
   A directory you explicitly created is kept when you undo registration.
   Keep custom CODEX_HOME, restrictions, timeouts
   and unrelated servers. Never remove a working entry before inspecting it.
   If enabled_tools or disabled_tools prevent status, binding, reading or
   review, explain which tools are restricted. Do not bypass the restrictions.
   A working command-line process does not guarantee that the desktop client
   inherited the same variables. Verify from the actual target client.
3. For manual configuration or a desktop without CLI use the HTTP server
   settings or the token-free TOML preview. Set the credential using the
   client's private mechanism. Windows user-environment changes require a
   new terminal or a complete Codex restart. If setup stopped midway, inspect
   again and repair only the missing step. Undo removes only a registration
   created during this app run if the configuration is unchanged. It always
   keeps the shared user variable because other workspaces can depend on it.
4. Development uses trusted, local project configuration only. Keep the token
   out of TOML. If needed, use this PowerShell 7 example in a private terminal
   opened at the trusted workspace after configuring the dev entry with
   `bearer_token_env_var = "AGENTEDITING_DEV_MCP_TOKEN"`. Enter just the
   development token in the masked prompt. Copy only the token after the
   Bearer prefix. This affects the terminal process and its child, not a
   separately running desktop app. If RTK is not installed, launch Codex
   directly in the same terminal in place of the wrapper in the example.

```powershell
$previous = $env:AGENTEDITING_DEV_MCP_TOKEN
try {
    $env:AGENTEDITING_DEV_MCP_TOKEN = Read-Host 'Development MCP token' -MaskInput
    rtk codex
} finally {
    $env:AGENTEDITING_DEV_MCP_TOKEN = $previous
}
```

For other platforms, use the manual HTTP settings and an environment or
secret store visible to that client. Do not echo tokens into command history.

### Claude Code

Use the connection button, or configure the HTTP service with a private header in the client.

For another client, register the endpoint as a Streamable HTTP MCP server and
set its `Authorization` header to `Bearer <token>`.
Clients that honor MCP `tools/list_changed` can reduce their initial prompt by
negotiating progressive exposure:

```text
<actual-editor-origin>/api/external-mcp/mcp?toolExposure=progressive
```

The equivalent request header is
`X-OpenChatCut-Tool-Exposure: progressive`. The initial list keeps connection,
session, project-read, `ToolSearch`, and `load_skill` tools. `ToolSearch` and
`load_skill` expand only that transport session's list. Clients that cache one
fixed tool list for the whole connection must use the default URL, which retains
the full compatibility surface. When discovery is unavailable the server
falls back to the allowed full subset. Codex should use full by default.
Open the target editor before starting a new conversation. If status reports
catalogChangedSinceList, refresh tools or use a new conversation.


## 3. Verify

Choose Check connection and generate an instruction. Send it from the desired
client within three minutes. Call only `openchatcut_status` with the given
`checkId`. Check `checkAccepted` and `instance`. Do not list projects or create
a draft for a connection test. A server self-check or a saved configuration
does not prove this client has called back. A check ID is not authorization.
For the Codex launch button, send the check from the intended Codex workspace.
Other clients' checks are shown separately. A new instance, workspace, changed
configuration or expired check requires a new callback. You can still copy the
preview to a client manually. A callback confirms only the conversation that
sent it. If the effective configuration for a new conversation is unknown
(for example, without a CLI), paste the preview into the verified conversation
instead of opening a different workspace. Client names are hints, not authentication.

## 4. Start the first task

Once the user has identified a project:

1. For manual review, open the selected project's `editorUrl` in AgentEditing
   and confirm the editor is connected with `openchatcut_status`.
2. For a handoff pass the original expectedInstanceId on status, list_projects
   and target_project. Use `requireBrowser: true` for manual work. Check the
   returned instanceId, browser mode and bound ID. If any differ, stop.
3. Follow `editing-workflow.md`.

## Token lifecycle

The endpoint always requires a bearer token, including on localhost. By default,
AgentEditing saves the generated token locally for the current profile and
reuses it across restarts. If saving fails, the startup log warns that the
token will change on restart. Reconnect using **Settings → MCP** in that case.

The installed desktop gives `AGENTEDITING_OPENCHATCUT_TOKEN` priority over
`OPENCHATCUT_MCP_TOKEN` and the generated credential. Development strips
inherited installation credentials. Keep tokens
in the MCP client's secret or environment configuration. Never put them in a
repository, project document, chat or browser storage.
