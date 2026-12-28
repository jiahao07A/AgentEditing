import { useLayoutEffect, useMemo, useReducer, useState } from 'react';
import { flushSync } from 'react-dom';
import type { ProjectDoc, Timeline, TimelineState } from './types';
import { activeEditorState } from './types';
import type { AnyAction, ProjectDispatch } from './reduce';
import { historyReduce, isHistoryControlAction, projectReduce } from './reduce';
import { buildCommands } from './storeCommandBuilder';
import type { EditorCommands } from './storeCommands';
import type { History } from './reducerHistory';

// Re-export the reducer layer so existing importers (`from './editor/store'`) keep working.
export type { Action, AnyAction, AtomicAction, BatchAction, ProjectAction, Dispatch, ProjectDispatch } from './reduce';
export { reduce, projectReduce } from './reduce';
export type { MediaRelinkResult } from './types';
export type { AddSequenceResult, EditorCommands } from './storeCommands';

// Dispatches from different React priorities may commit out of order. Keep
// command reads tied to the last committed history and wait for the reducer's
// count to catch up before publishing a proposal as one undoable operation.
type EditorQueueAction = Parameters<ProjectDispatch>[0] | {
  type: 'history.restorePublication';
  published: History;
  previous: History;
};

function liveEditorCommands(initial: History, dispatch: (action: EditorQueueAction) => void) {
  let history = initial;
  let queued = 0;
  let committed = 0;
  let mounted = false;
  const waiters = new Set<() => void>();
  const wakeWaiters = () => {
    for (const resolve of waiters) resolve();
    waiters.clear();
  };
  const commands = buildCommands(action => {
    queued++;
    dispatch(action);
  }, () => history.present);
  commands.getCommittedDoc = () => history.present;
  commands.waitForPendingEdits = () => mounted && queued !== committed
    ? new Promise<void>(resolve => waiters.add(resolve)) : undefined;
  commands.isMounted = () => mounted;
  const publishDoc = (before: ProjectDoc, after: ProjectDoc) => {
    if (!mounted || queued !== committed || before !== history.present) return false;
    flushSync(() => commands.applyDoc(after));
    return mounted && history.present === after;
  };
  commands.publishDoc = publishDoc;
  commands.publishDocWithRollback = (before, after) => {
    const previous = history;
    if (!publishDoc(before, after)) return null;
    const published = history;
    const publishedCount = committed;
    return () => {
      if (!mounted || queued !== committed || committed !== publishedCount || history !== published) return false;
      flushSync(() => {
        queued++;
        dispatch({ type: 'history.restorePublication', published, previous });
      });
      return mounted && history === previous;
    };
  };
  return {
    commands,
    getUndoTarget: () => history.past.at(-1) ?? null,
    getRedoTarget: () => history.future[0] ?? null,
    mount() {
      mounted = true;
      return () => { mounted = false; wakeWaiters(); };
    },
    commit(next: History, count: number) {
      history = next;
      committed = count;
      if (committed === queued) wakeWaiters();
    },
  };
}

export function useEditor(initial: ProjectDoc): {
  /** the active timeline — what the composition/export/inspector operate on */
  state: Timeline;
  /** the whole project (all timelines + which is active) — persisted, tab bar */
  doc: ProjectDoc;
  commands: EditorCommands;
  canUndo: boolean;
  canRedo: boolean;
  /** The complete project snapshot of the previous step (undo target), null if there is no history. Agent's "undo" tool
   * Treat the proposal as an ordinary editor, rather than directly touching the history stack - the draft baseline will not become invalid.*/
  getUndoTarget: () => ProjectDoc | null;
  /** Next redo snapshot (future[0]), null when there is nothing to redo. Agent redo_last_change applies it via applyDoc. */
  getRedoTarget: () => ProjectDoc | null;
} {
  const [queue, reduce] = useReducer(
    (current: { history: History; count: number }, action: EditorQueueAction) => ({
      history: action.type === 'history.restorePublication'
        ? (current.history === action.published ? action.previous : current.history)
        : historyReduce(current.history, action),
      count: current.count + 1,
    }),
    { history: { past: [], present: initial, future: [] } as History, count: 0 },
  );
  const h = queue.history;
  const doc = h.present;
  const [editor] = useState(() => liveEditorCommands(h, reduce));
  useLayoutEffect(() => editor.mount(), [editor]);
  useLayoutEffect(() => editor.commit(h, queue.count), [editor, h, queue.count]);

  // Stable identity while doc is unchanged — downstream [state] memos/effects
  // must not re-fire on unrelated renders (e.g. hover state in the workspace).
  const state = useMemo(() => activeEditorState(doc), [doc]);

  return {
    state,
    doc,
    commands: editor.commands,
    canUndo: h.past.length > 0,
    canRedo: h.future.length > 0,
    getUndoTarget: editor.getUndoTarget,
    getRedoTarget: editor.getRedoTarget,
  };
}

// ── proposal draft engine ─────────────────────────────────────────────────
// Runs the agent's tools against a scratch copy of the PROJECT (so it sees its
// own pending edits, including timeline switches) WITHOUT touching the real
// store, recording every store action. The recorded actions are grouped per
// agent tool call into operations, and replayed on approve to commit atomically.
export interface DraftEngine {
  commands: EditorCommands;
  /** the draft's ACTIVE timeline (what per-clip tools operate on) */
  getState: () => TimelineState;
  /** the whole draft project (manage_timelines operates on this) */
  getDoc: () => ProjectDoc;
  /** actions recorded since the last takeActions() */
  takeActions: () => AnyAction[];
}

export function makeDraft(base: ProjectDoc): DraftEngine {
  let doc = base;
  let pending: AnyAction[] = [];
  const dispatch: ProjectDispatch = (a) => {
    // Draft is a copy of the project, replay of recorded actions, history stack and gesture merging are meaningless here.
    if (isHistoryControlAction(a)) return;
    const next = projectReduce(doc, a);
    if (next !== doc) {
      doc = next;
      pending.push(a);
    }
  };
  return {
    commands: buildCommands(dispatch, () => doc),
    getState: () => activeEditorState(doc),
    getDoc: () => doc,
    takeActions: () => {
      const out = pending;
      pending = [];
      return out;
    },
  };
}

/** replay recorded actions on a base project (proposal apply, subset-safe) */
export function replayActions(base: ProjectDoc, actions: AnyAction[]): ProjectDoc {
  return actions.reduce((d, a) => projectReduce(d, a), base);
}
