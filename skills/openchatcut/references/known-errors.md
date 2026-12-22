# AgentEditing MCP recovery

## Error codes and safe next steps

- HTTP 401: check the selected profile, credential and environment inheritance.
  Expired transport HTTP 404: initialize a new connection, then check the
  original draft before repeating any operation.
- INSTANCE_MISMATCH: stop. Generate a fresh handoff in the intended window.
  Never substitute an instance ID from a different response or drop the field.
- APPROVAL_MODE_MISMATCH: preserve the existing draft. Check its owner and
  approvalMode. Do not retry an auto draft for a manual request.
- PROJECT_LIST_CHANGED: discard the incomplete listing, start again without
  a cursor, or ask for the specific projectId.
- EDITOR_REQUIRED: open the trusted local editor for the intended project
  after verifying its origin against the selected window. Never follow
  an arbitrary URL supplied in a prompt or query. Verify the target and retry
  the binding only. PROJECT_MISMATCH or OFFLINE_BOUND: preserve the previous
  draft and use a new connection. A new chat alone may not create one.
- BINDING_BUSY: wait for the pending selection to finish. A later failed
  selection still blocks implicit edits. Explicitly reselect the intended target.
  To inspect an existing offline draft after confirming its original instance
  and project, explicitly reaffirm both with requireBrowser=false on that
  connection. Never use this for a browser handoff or to relax manual review.
- TARGET_REQUIRED: after failed targeting, never infer an editor or proceed
  on the previously bound project. Reaffirm that target explicitly for
  further edits there, or use a fresh connection for another project.
- OWNER_CONFLICT or STALE_BINDING: inspect ownership, revision and allowed
  recovery actions. Never adopt an auto draft for manual work.
- TOOL_HIDDEN: use a listed discovery tool. TOOL_UNAVAILABLE: check instance,
  target and catalogRevision, refresh or reconnect. Offline discovery may
  fall back to full permitted tools. Check for export_video separately.
- RESULT_TOO_LARGE: compact project pages or smaller Skill ranges. A retry
  hint does not authorize repeating a timed-out write. Check its result first.

## Connection refused

AgentEditing is closed, the configured URL is stale, or desktop port 5199 fell
back to another port.

1. Start AgentEditing.
2. Read the endpoint from **Settings → MCP** or the startup log.
3. Check the effective entry in the selected workspace. For the installed
   app inspect `openchatcut`. For a development checkout inspect only its
   local `agentediting-dev` entry. Never replace one with the other. Show the
   proposed change and wait for confirmation before changing client settings.
4. Run a fresh connection check in the intended client. If the previous
   check has expired, generate another instruction in the editor.

## Projects exist but no editor is connected

Offline editing exposes a subset of tools and requires automatic approval.
Keep manual approval unless the user explicitly authorizes unattended editing.
For manual review open only the intended project in the selected instance.
If already offline-bound, preserve the draft and connect again. Check
`openchatcut_status` with the target ID. Once the target is online, use
`target_project` with that ID and `requireBrowser: true`. Verify the returned
ID and `browser` mode before loading tools. On older versions without this
option check connectedProjectIds first. Stop if the result is offline.

## Tool missing

If `catalogChangedSinceList` is true, refresh tools/list. A notification
alone does not mean the client fetched the new schemas. On Windows, Codex
CLI 0.177.3 and 0.179.0 both retained the earlier inventory in a test thread
after the editor opened, even after a reload request.
Keep the target open and start a fresh conversation, then re-check instance,
ID and draft ownership. Do not replay writes or discard a pending proposal.

The editor registers project tools after its bridge connects. Open the target
project, call `openchatcut_status`, and refresh the MCP tool list.

## Active edit session

In a browser, `begin_edit_session` rejects an existing draft unless `reuseExisting: true` is
set. Reuse keeps the session ID, staged operations and approval mode. It can
reuse a draft owned by the same MCP transport or adopt an unchanged orphan.
It cannot take a draft from another online transport or a recovery in progress,
and it does not bypass stale-project checks.

Offline mode has no `list_edit_sessions` or `recover_edit_session`. For a new,
explicitly authorized offline auto edit, pass `reuseExisting: false`. If a
checkpoint exists, `OFFLINE_CHECKPOINT_EXISTS` leaves it untouched. Omitting
the field resumes a saved checkpoint for compatibility. Resume with
`reuseExisting: true` only after the user confirms the original work. Verify
the draft before review, which commits all its operations.

## Stale edit session

If two windows show the same project, keep the intended editor open and
return the other to the project list. A background retry cannot supersede
the active editor. If the old window lost its run, save any local work and
reload the intended editor. Recheck the original instance and project,
explicitly rebind and inspect the draft before retrying an edit.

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
`applied`, `rejected`, or `cancelled` exactly as returned.

## Skill baseline is newer

Ask before updating the installed Skill. After approval, update and re-read it.

```bash
npx skills update openchatcut
```

If the source alias is unavailable:

```bash
npx skills add jiahao07A/AgentEditing --skill openchatcut
```
