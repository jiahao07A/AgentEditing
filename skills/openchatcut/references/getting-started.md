# Connect AgentEditing

Use this flow when the user says “set up AgentEditing”, when the `openchatcut`
MCP server is missing, or when its endpoint cannot be reached.

## 1. Find the endpoint

The default endpoint is:

```text
http://localhost:5199/api/external-mcp/mcp
```

Start AgentEditing first. Open **Settings → MCP** in the trusted editor window,
copy the displayed bearer-token configuration, and use the endpoint shown there.
If desktop port 5199 was occupied, that page reflects the active fallback port.
The development checkout normally starts on port 5200 and uses a separate
profile. Use the exact URL from the intended window in every example below.

## 2. Register the MCP server

### Codex

Check the existing entry:

```bash
codex mcp get openchatcut
```

If it is missing, export the token copied from **Settings → MCP** and register it:

```bash
export OPENCHATCUT_MCP_TOKEN='<token>'
codex mcp add openchatcut \
  --url http://localhost:5199/api/external-mcp/mcp \
  --bearer-token-env-var OPENCHATCUT_MCP_TOKEN
```

If an existing URL or token setting is stale, replace only that entry:

```bash
export OPENCHATCUT_MCP_TOKEN='<token>'
codex mcp remove openchatcut
codex mcp add openchatcut \
  --url http://localhost:5199/api/external-mcp/mcp \
  --bearer-token-env-var OPENCHATCUT_MCP_TOKEN
```

### Claude Code

```bash
claude mcp add --transport http \
  -H "Authorization: Bearer <token>" \
  openchatcut http://localhost:5199/api/external-mcp/mcp
```

For another client, register the endpoint as a Streamable HTTP MCP server and
set its `Authorization` header to `Bearer <token>`.
Clients that honor MCP `tools/list_changed` can reduce their initial prompt by
negotiating progressive exposure:

```text
http://localhost:5199/api/external-mcp/mcp?toolExposure=progressive
```

The equivalent request header is
`X-OpenChatCut-Tool-Exposure: progressive`. The initial list keeps connection,
session, project-read, `ToolSearch`, and `load_skill` tools. `ToolSearch` and
`load_skill` expand only that transport session's list. Clients that cache one
fixed tool list for the whole connection must use the default URL, which retains
the full compatibility surface.


## 3. Verify

When the MCP tools are available, call:

1. `openchatcut_status`
2. `list_projects`

Interpret the result:

- Editors listed: the live editor bridge is ready.
- Projects listed but no editor connected: project discovery works; open the
  intended project using its `editorUrl`.
- No projects: the connection works; ask whether to create a project.
- Connection error: follow `known-errors.md`.

Do not create or select a project just because one looks plausible.

## 4. Start the first task

Once the user has identified a project:

1. For manual review, open the selected project's `editorUrl` in AgentEditing
   and confirm the editor is connected with `openchatcut_status`.
2. Call `target_project` with that project ID and check `bindingMode`.
3. Follow `editing-workflow.md`.

## Token lifecycle

The endpoint always requires a bearer token, including on localhost. By default,
AgentEditing saves the generated token locally for the current profile and
reuses it across restarts. If saving fails, the startup log warns that the
token will change on restart. Reconnect using **Settings → MCP** in that case.

`OPENCHATCUT_MCP_TOKEN` overrides the generated token. The installed app also
accepts `AGENTEDITING_OPENCHATCUT_TOKEN` when the override is unset. Keep tokens
in the MCP client's secret or environment configuration. Never put them in a
repository, project document, chat or browser storage.
