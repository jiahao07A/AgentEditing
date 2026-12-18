# AgentEditing MCP recovery

## Connection refused

AgentEditing is closed, the configured URL is stale, or desktop port 5199 fell
back to another port.

1. Start AgentEditing.
2. Read the endpoint from **Settings → MCP** or the startup log.
3. Update the single `openchatcut` MCP entry.
4. Call `openchatcut_status` again.

## Projects exist but no editor is connected

Offline editing exposes a subset of tools and requires automatic approval.
Keep manual approval unless the user explicitly authorizes unattended editing.
For manual review, open the intended project using `get_editor_url`, confirm
the connection with `openchatcut_status`, then call `target_project` again for
the same ID. Verify `bindingMode` is `browser` and refresh the tool list.
If the transport remains offline, reconnect before starting a new draft.

## Tool missing

The editor registers project tools after its bridge connects. Open the target
project, call `openchatcut_status`, and refresh the MCP tool list.

## Active edit session

`begin_edit_session` rejects an existing draft unless `reuseExisting: true` is
set. Reuse keeps the session ID, staged operations and approval mode. It can
reuse a draft owned by the same MCP transport or adopt an unchanged orphan.
It cannot take a draft from another online transport or a recovery in progress,
and it does not bypass stale-project checks.

## Stale edit session

Call `list_edit_sessions` before starting another session. For an entry marked
`orphaned: true`, call `recover_edit_session` with one of its `recoveryActions`:

- `resume` continues a draft only when its checkpoint still matches the project.
- `discard` removes the abandoned draft without changing the live project.

An online owner must finish or discard its own session. Terminal `stale`,
`cancelled`, and `failed` sessions cannot be resumed; begin a fresh session.
An auto session stays auto and does not fall back to manual review.

## Proposal awaiting review

The draft is ready, but manual approval is still pending in AgentEditing. Keep
polling `get_edit_session` only when the client needs the final state. Report
`applied`, `rejected`, or `discarded` exactly as returned.

## Skill baseline is newer

Update the installed skill, then re-read its files:

```bash
npx skills update openchatcut
```

If the source alias is unavailable:

```bash
npx skills add jiahao07A/AgentEditing --skill openchatcut
```
