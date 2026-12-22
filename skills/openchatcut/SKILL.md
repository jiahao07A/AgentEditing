---
name: openchatcut
description: Connect an MCP-capable coding agent to AgentEditing and edit local video projects. Use when the user asks to install, connect, or set up AgentEditing; inspect or edit an AgentEditing project; work with its timeline, transcript, captions, media, generation, motion graphics, audio, color, or export tools; or recover from an AgentEditing MCP error.
---

# AgentEditing

AgentEditing is a local-first, agent-native video editor. This skill is the
single external entry point; specialized editing guidance remains inside the
running editor and is loaded on demand with `load_skill`.

## Route the task

- Install, connect, or diagnose the MCP server: read
  `references/getting-started.md`.
- Inspect or modify a project: read `references/editing-workflow.md`.
- Recover from a failed tool call, stale session, or missing editor:
  read `references/known-errors.md`.
- Generate assets with the optional Kling MCP server and import them:
  read `references/kling-mcp-assets.md`.

## Essentials

1. Match the user-selected instance and workspace. Use `openchatcut` for
   installed AgentEditing or `agentediting-dev` for the isolated checkout.
   Never substitute one for the other. For a connection check call only
   `openchatcut_status` with the supplied checkId, report checkAccepted and
   instance, and stop. Never pass credentials as tool arguments.
2. For a handoff carry the exact original `expectedInstanceId` and projectId
   through status, list and target calls. Check returned instanceId at status
   and binding. Stop on mismatch, restart or unsupported identity checks.
   Never replace the expected value with one from a different server.
   For project work, check `openchatcut_status` and `list_projects` with
   the provided projectId. If the target is ambiguous, ask. For manual
   review open the exact project first, use `target_project` with
   `requireBrowser: true`, then verify the returned ID and browser binding.
   On older servers verify connectedProjectIds before binding. Do not enable
   auto to compensate for a missing editor.
3. Call `load_skill` before specialized work. It is read-only and requires
   neither `begin_edit_session` nor `editSessionId`; available names and support
   files come from the live MCP tool description.
   Check the effective toolExposureMode. With progressive exposure enabled, this call reveals the skill's referenced
   tools and emits `tools/list_changed`; refresh the list before continuing.
4. Before project reads or edits, call `begin_edit_session`. Keep its
   `editSessionId` and pass it to every draft-safe editor tool.
5. Inspect existing drafts and their approval modes before reuse. Pass the
   authorized approvalMode on resume or reuse. A mismatch must preserve the
   original draft. Never switch to auto to make a manual task succeed. Only when
   continuing the requested draft, set `reuseExisting: true` to reuse your active draft
   or adopt an unchanged orphan. Existing operations and approval mode are kept.
   For authorized offline auto work, set `reuseExisting: false` when starting
   fresh. Omitting it can resume an old checkpoint. Stop on
   `OFFLINE_CHECKPOINT_EXISTS` and confirm before resuming. Offline mode has
   no list or recovery tools. In browser mode, if reuse is rejected, call
   `list_edit_sessions`. Use `recover_edit_session`
   only with a listed `recoveryActions` value; another online owner must finish
   or discard its own session.
6. Use `approvalMode: "manual"` unless the user explicitly asks for unattended
   application. In manual mode, the user approves the complete proposal in
   AgentEditing. In auto mode, `review_edit_session` applies the complete draft.
7. For inspection only, release only your own newly created empty draft
   as described in `references/editing-workflow.md`. Never submit it.
   For edits finish with `review_edit_session`. Report success only after
   `get_edit_session` returns `applied`.

## Skill version

`2026-12-22.3`

The AgentEditing MCP server announces its required skill baseline. If the server
baseline is newer, tell the user and obtain approval before installing or updating:

```bash
npx skills update openchatcut
```

Fallback command:

```bash
npx skills add jiahao07A/AgentEditing --skill openchatcut
```
