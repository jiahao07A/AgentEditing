# Edit an AgentEditing project

## Start with current state

1. For connection checks use only openchatcut_status(checkId) and stop.
   For editing, use openchatcut_status(projectId) to check instance,
   targetOnline, targetMatchesBinding and manualReviewAvailable.
   For handoffs also pass the original expectedInstanceId to status,
   list_projects and target_project. Stop if instanceId is missing or
   mismatched at status or binding. Do not edit a different copy.
2. Verify the ID using list_projects(projectId, compact=true). For discovery
   use limit=25 and pass nextCursor as cursor until null. Without limit or
   cursor the legacy array remains. Treat the cursor as opaque. Restart from
   the first page on PROJECT_LIST_CHANGED. Never infer a target from recency.
3. Open the exact project before manual review. Call target_project with
   projectId and requireBrowser=true, then check binding.projectId and
   bindingMode=browser. On older servers check connectedProjectIds before
   binding. Never switch to auto as a workaround. If an existing draft is
   found, inspect its owner and approval mode before continuing.
4. When specialized guidance applies, call `load_skill`; it requires no edit
   session or `editSessionId`.
5. Check `list_edit_sessions` when available. Preserve any active or pending
   draft and its approval mode. Start a new session with `begin_edit_session`
   only when appropriate and keep its `editSessionId`.
6. Call `read_project` with that session ID before the first mutation.

Use `approvalMode: "manual"` by default. Use `"auto"` only when the user asks
for an unattended, atomic application.

## Inspection without editing

Status and project discovery do not require an edit session. When timeline
reads require one, explain this first. Only proceed in browser mode and use
a new manual session with reuseExisting=false. Do not adopt existing work.
After inspection call `get_edit_session` for this exact new ID. Only if it is
still drafting, manual and has operationCount equal to zero, release that
empty draft with `discard_edit_session`. Otherwise preserve it and report
its state. Never submit a review, discard a pre-existing draft, or retry
an ambiguous write to finish a read-only task.

## Load specialized guidance

Call `load_skill` after targeting the project and before specialized work. Common skill names include:

- `voiceover-broll` for adding visuals while preserving a finished voice track
- `talking-head-guide`
- `transcription`
- `create-motion-graphics`
- `image-gen`
- `video-gen`
- `voice`
- `music`
- `shader-gen`
- `export`
- `verification`

Treat the live `load_skill` tool description as the current catalog. If a
loaded skill lists support files, request the relevant one with its `file`
argument. For long files use file="SKILL.md", limit=1800, then pass nextOffset as offset until complete. For inspection explain any required manual session first. Never submit edits for an inspection request.

## Shared media and B-roll

Use the connected editor's normal edit session. A client may attach the original user instruction in begin_edit_session request metadata under `agentediting/userRequest`. Without that metadata, send the verbatim instruction in `broll.request` on the first search_media call and wait for one scope confirmation before retrying the same call. Load `voiceover-broll` for automatic shot selection or replacement.
The editor enforces its shared media setting for both internal and external clients.
Use `search_media` with `sharedFolder` for catalog lookup, or start with `broll: {folder, use: "only"}`
for a scoped edit. Use the session's existing approval mode and review the finished draft once.

## Apply edits

- Use IDs returned by `read_project`, discovery tools, or prior receipts.
- For large projects start with `read_project(view="timeline")`. If the
  assets view returns an archive, inspect the first chunk with
  `read_agent_artifact` and use the returned structure to narrow the read,
  for example `pointer="/mediaPool/assets/0"`. An empty semantic search
  without an index does not mean the project has no media.
- For ordinary timeline edits, replace a single video in place with
  `edit_item` using `updates: [{type: "video", itemId, assetId, sourceStartFrame}]`.
  Adds run before deletes. An occupied insert position can abort the whole batch.
  Explicitly mute new B-roll with `volume: 0` in an update and use
  `read_timeline` to verify position, source window, volume and the voice track.
  Keep scoped B-roll tasks on their own shot replacement workflow.
- Keep every editor call in the same edit session.
- Re-read the project after a failed mutation or when the timeline may be
  stale.
- Use `view_timeline_frames`, `inspect_color`, or the verification skill after
  visual edits.
- Keep generation and other immediate side effects outside a proposal unless
  the exposed tool explicitly supports the draft session.

## Review and finish

1. Call `review_edit_session` after all draft edits are ready.
2. For manual mode, tell the user the proposal is ready inside AgentEditing.
3. Poll `get_edit_session` when the client needs the final state.
4. Report completion only when the status is `applied`.
5. Report the returned terminal status exactly, including `rejected` or `cancelled`.

Applied operations form one atomic undo step.

For a separately requested export, confirm the selected half-open frame
range before submitting. When a tool returns `needs_confirmation`, wait for
the editor decision and retry only the identical approved call. Once you
have a render ID, use `track_export` with that ID. A request to confirm
tracking or a timeout is never a reason to submit another render.
