import './external-edit-session-core.verify';
import './external-edit-session-cancellation.verify';
import './external-edit-session-runtime.verify';
import './external-edit-session-apply.verify';
import './external-edit-session-projection.verify';
import assert from 'node:assert/strict';
import { makeDraft } from '../editor/store';
import { activeTimeline, trackKind, type ProjectDoc, type TimelineItem } from '../editor/types';
import { ExternalBridgeRuntime } from './external-bridge-runtime';
import {
  captureExternalToolActions, checkpointExternalEditSession, createExternalEditSession,
  ExternalEditSessionOutcomeError, rebaseExternalEditSession, restoreDraftingExternalEditSession, reviewExternalEditSession,
} from './external-edit-session';
import { base } from './external-edit-session-core.verify';
import { commitExternalProposal } from './external-proposal-apply';
import { buildOperation, buildProposal, replayProposalSelection, replayReviewedOperations } from './proposal';

const source = { id: 'master', kind: 'audio' as const, name: 'Narration', src: '/voice.wav', durationInFrames: 60 };
const first: TimelineItem = {
  id: 'clip', track: 'A1', name: 'Original', kind: 'audio', src: '/orig.wav', startFrame: 0, durationInFrames: 90,
};
const following = { ...first, id: 'following', startFrame: 90 };
function project(...items: TimelineItem[]): ProjectDoc {
  return { ...base, assets: [source], timelines: [{
    ...activeTimeline(base), trackOrder: ['V1', 'A1', 'A2'],
    tracks: { V1: { kind: 'video' }, A1: { kind: 'audio' }, A2: { kind: 'audio' } }, items,
  }] };
}

// A relink drafted on an unlocked project must respect locks added before application.
{
  const initial = project();
  initial.timelines.push({
    ...structuredClone(activeTimeline(initial)), id: 'other', order: 1,
    items: [{ ...first, src: source.src, sourceAssetId: source.id }],
  });
  const session = createExternalEditSession(initial, 'Test', 'auto');
  assert.ok(session.draft!.commands.relinkMediaAsset(source.id, { src: '/new.mp3' }).changed);
  const edited = captureExternalToolActions(session, 'manage_media_pool', { action: 'relink_asset' });
  const proposal = buildProposal(edited.operations, '', initial, edited.draft!.getState());
  const live = structuredClone(initial);
  live.timelines[1]!.tracks!.A1!.locked = true;
  const applied = replayProposalSelection(proposal, new Set([0]), initial).result;
  assert.equal(applied.timelines[1]!.items[0]!.src, '/new.mp3');
  assert.equal(rebaseExternalEditSession(edited, live), null, 'new locks must block draft recovery');
  assert.throws(() => replayProposalSelection(proposal, new Set([0]), live), /目标|锁定/);
  assert.throws(() => replayReviewedOperations(edited.operations, initial, live), /目标|锁定/);
  assert.equal(live.timelines[1]!.items[0]!.src, source.src);
}

// Identical frame counts can conceal a different word at the same index.
{
  const clip = {
    ...first, durationInFrames: 24,
    transcript: [
      { start: 0, end: 200, text: 'hello' },
      { start: 200, end: 500, text: 'world' },
      { start: 500, end: 800, text: 'today' },
    ],
  };
  const initial = project(clip);
  const live = project({ ...clip, transcript: [
    { start: 0, end: 500, text: 'hello world' }, clip.transcript[2]!,
  ] });
  const session = createExternalEditSession(initial, 'Test', 'auto');
  session.draft!.commands.deleteWords(clip.id, [1]);
  const edited = captureExternalToolActions(session, 'delete_text', {});
  const proposal = buildProposal(edited.operations, '', initial, edited.draft!.getState());
  assert.equal(activeTimeline(edited.draft!.getDoc()).items[0]!.durationInFrames, 15);
  assert.equal(rebaseExternalEditSession(edited, live), null, 'retranscription changed the word at index 1');
  assert.throws(() => replayProposalSelection(proposal, new Set([0]), live), /目标|变化/);
  const independent = project({ ...clip, volume: 0.2 });
  assert.ok(rebaseExternalEditSession(edited, independent));
  const applied = replayProposalSelection(proposal, new Set([0]), independent).result;
  assert.equal(activeTimeline(applied).items[0]!.volume, 0.2);

  const draft = makeDraft(live);
  draft.commands.setItemTranscript(clip.id, clip.transcript);
  const transcribe = buildOperation('transcribe', {}, draft.takeActions());
  draft.commands.deleteWords(clip.id, [1]);
  const remove = buildOperation('delete_text', {}, draft.takeActions());
  const dependent = buildProposal([transcribe, remove], '', live, draft.getState());
  assert.throws(() => replayProposalSelection(dependent, new Set([1]), live), /前置步骤/);
  const complete = replayProposalSelection(dependent, new Set([0, 1]), live).result;
  assert.deepEqual(activeTimeline(complete).items[0]!.deletedWordIdx, [1]);
  const independentAfterTranscribe = project({ ...activeTimeline(live).items[0]!, volume: 0.4 });
  const replayed = replayProposalSelection(dependent, new Set([0, 1]), independentAfterTranscribe).result;
  assert.deepEqual(activeTimeline(replayed).items[0]!.deletedWordIdx, [1]);
  assert.equal(activeTimeline(replayed).items[0]!.volume, 0.4);

  const sameLengthCleanup = makeDraft(initial);
  sameLengthCleanup.commands.cleanScript(clip.id, { removeFillers: false, silenceFrames: 2 });
  const cleanup = buildOperation('clean_script', {}, sameLengthCleanup.takeActions());
  assert.equal(activeTimeline(sameLengthCleanup.getDoc()).items[0]!.durationInFrames, 24);
  sameLengthCleanup.commands.deleteWords(clip.id, [1]);
  const cleaned = buildProposal([cleanup, buildOperation('delete_text', {}, sameLengthCleanup.takeActions())],
    '', initial, sameLengthCleanup.getState());
  assert.throws(() => replayProposalSelection(cleaned, new Set([1]), initial), /前置步骤/);

  const newVariant = { id: 'en', lang: 'en', kind: 'corrected' as const, label: 'English', words: [{ i: 0, text: 'Hello' }] };
  const newerVariant = { ...newVariant, words: [{ i: 0, text: 'Hello there' }] };
  const withVariants = project({ ...clip, variants: [newVariant] });
  const variantDraft = makeDraft(withVariants);
  variantDraft.commands.setItemVariants(clip.id, [newVariant, { ...newVariant, id: 'alt' }]);
  const variants = buildProposal([
    buildOperation('manage_transcript', {}, variantDraft.takeActions()),
  ], '', withVariants, variantDraft.getState());
  assert.throws(() => replayProposalSelection(variants, new Set([0]), project({ ...clip, variants: [newerVariant] })), /变化/);
  assert.ok(replayProposalSelection(proposal, new Set([0]), project({ ...clip, variants: [newerVariant] })));

  const editor = makeDraft(live);
  const projectId = 'retranscribed-approval';
  const reviewed = reviewExternalEditSession({ ...edited, approvalMode: 'manual' });
  const updated = editor.getDoc();
  await assert.rejects(commitExternalProposal({
    projectId, session: reviewed, proposal: reviewed.proposal!, selected: new Set([0]), force: true, exposeProposal: true,
    context: {
      commands: editor.commands, getState: editor.getState, getDoc: editor.getDoc,
      getCreativeMode: () => null, templates: [], audio: [], getProjectId: () => projectId,
    },
    persistence: {
      saveProject: async () => { throw Error('must reject before saving'); },
      saveAutomaticVersion: async () => { throw Error('must reject before saving a version'); },
      saveExternalProposal: async () => { throw Error('must reject before publishing'); },
    },
    publishStale: () => { throw Error('force apply must try replaying the proposal'); },
    markTerminal: async () => { throw Error('must reject before changing the session status'); },
  }), /目标|变化/);
  assert.deepEqual(editor.getDoc(), updated);
}

// A current revision does not imply consent to discard edits made after a
// tool call. Only keys the operation writes should stop an automatic rebase.
{
  const title: TimelineItem = { id: 'title', track: 'V1', kind: 'text', name: 'title',
    startFrame: 0, durationInFrames: 60, props: { text: 'original', color: '#fff' } };
  const original = project(title);
  const s = createExternalEditSession(original, 'Test', 'auto');
  s.draft!.commands.updateItemProps(title.id, { text: 'AI' });
  const edit = captureExternalToolActions(s, 'update_item_props', { text: 'AI' });
  const manual = project({ ...title, props: { ...title.props, text: 'manual' } });
  assert.equal(rebaseExternalEditSession(edit, manual), null, 'do not erase manually edited text');
  const color = project({ ...title, props: { ...title.props, color: '#123' } });
  const updated = rebaseExternalEditSession(edit, color);
  assert.deepEqual(updated?.draft?.getState().items[0]?.props, { text: 'AI', color: '#123' });
  const change = createExternalEditSession(original, 'Test', 'auto');
  change.draft!.commands.renameTimeline(original.activeTimelineId, 'Agent title');
  const rename = captureExternalToolActions(change, 'manage_timelines', { action: 'rename' });
  const differentName = makeDraft(original);
  differentName.commands.renameTimeline(original.activeTimelineId, 'Manual title');
  assert.equal(rebaseExternalEditSession(rename, differentName.getDoc()), null);
  const saved = checkpointExternalEditSession(rename);
  assert.equal(rebaseExternalEditSession(restoreDraftingExternalEditSession(saved, differentName.getDoc()),
    differentName.getDoc()), null);
  assert.ok(rebaseExternalEditSession(restoreDraftingExternalEditSession(saved, color), color));
}

// Omitting the track creator must not leave an audio clip on an untyped UUID.
for (const mode of ['add', 'move', 'toggle'] as const) {
  const initial = project(first);
  const draft = makeDraft(initial);
  const track = draft.commands.createTrack('audio', { name: 'Narration', role: 'anchor' });
  const create = buildOperation('edit_track', { action: 'create' }, draft.takeActions());
  if (mode === 'add') draft.commands.addMediaItem(source, { track, startFrame: 0 });
  if (mode === 'move') draft.commands.moveItem(first.id, { track });
  if (mode === 'toggle') draft.commands.toggleTrackFlag(track, 'muted');
  const edit = buildOperation(mode, {}, draft.takeActions());
  const proposal = buildProposal([create, edit], '', initial, draft.getState());
  assert.throws(() => replayProposalSelection(proposal, new Set([1]), initial), /前置步骤/, mode);
  const applied = replayProposalSelection(proposal, new Set([0, 1]), initial).result;
  assert.equal(trackKind(activeTimeline(applied), track), 'audio');
  assert.equal(activeTimeline(applied).tracks?.[track]?.role, 'anchor');
  assert.deepEqual(applied, draft.getDoc());
}

// A collision can snap an edit to another frame even though the reducer returned a new document.
for (const mode of ['add', 'move'] as const) {
  const initial = project(first, { ...following, track: 'A2' });
  const draft = makeDraft(initial);
  draft.commands.removeItem(first.id);
  const remove = buildOperation('remove_item', {}, draft.takeActions());
  const target = mode === 'add' ? draft.commands.addMediaItem(source, { track: 'A1', startFrame: 0 }) : following.id;
  if (mode === 'move') draft.commands.moveItem(target, { track: 'A1', startFrame: 0 });
  const edit = buildOperation(mode, {}, draft.takeActions());
  const proposal = buildProposal([remove, edit], '', initial, draft.getState());
  assert.throws(() => replayProposalSelection(proposal, new Set([1]), initial), /前置步骤/, mode);
  const applied = replayProposalSelection(proposal, new Set([0, 1]), initial).result;
  assert.equal(activeTimeline(applied).items.find(item => item.id === target)?.startFrame, 0);
}

// Independent fields on a single clip are still individually selectable.
{
  const initial = project(first);
  const draft = makeDraft(initial);
  draft.commands.setItemFade(first.id, { fadeInFrames: 12 });
  const fade = buildOperation('set_fade', {}, draft.takeActions());
  draft.commands.setItemVolume(first.id, 0.2);
  const volume = buildOperation('set_volume', {}, draft.takeActions());
  const proposal = buildProposal([fade, volume], '', initial, draft.getState());
  const applied = replayProposalSelection(proposal, new Set([1]), initial).result;
  assert.deepEqual(activeTimeline(applied).items, [{ ...first, volume: 0.2 }]);
}

for (const mode of ['remove', 'ripple', 'clear', 'split', 'move', 'retime'] as const) {
  const initial = project(first, following);
  const session = createExternalEditSession(initial, 'Test', 'auto');
  const commands = session.draft!.commands;
  if (mode === 'remove') commands.removeItem(first.id);
  if (mode === 'ripple') commands.rippleDeleteItem(first.id);
  if (mode === 'clear') commands.clearTimeline();
  if (mode === 'split') commands.splitItem(first.id, 30);
  if (mode === 'move') commands.moveItem(first.id, { track: 'A2' });
  if (mode === 'retime') commands.setItemTiming(first.id, { durationInFrames: 30 });
  const edited = captureExternalToolActions(session, mode, {});
  const replaced = project({ ...first, src: '/replacement.wav' }, following);
  const retimed = project({ ...first, srcInFrame: 17 }, following);
  const changed = { ...initial, mediaFolders: [{ id: 'folder', name: 'New' }] };
  assert.ok(rebaseExternalEditSession(edited, changed), mode + ' still allows unrelated changes');
  assert.equal(rebaseExternalEditSession(edited, replaced), null, mode + ' must not target replacement media');
  assert.equal(rebaseExternalEditSession(edited, retimed), null, mode + ' must preserve the source interval');
  const restored = restoreDraftingExternalEditSession(checkpointExternalEditSession(edited), replaced);
  assert.equal(rebaseExternalEditSession(restored, replaced), null, 'no original identity after reload');
  const proposal = buildProposal(edited.operations, '', initial, edited.draft!.getState());
  assert.throws(() => replayProposalSelection(proposal, new Set([0]), replaced), /目标|变化/);
  if (mode === 'clear' || mode === 'ripple') {
    const added = project(first, following, { ...following, id: 'manual', startFrame: 180 });
    assert.equal(rebaseExternalEditSession(edited, added), null, 'do not expand an edit to new clips');
  }
}

{
  const initial = project(first);
  const extra = { ...activeTimeline(initial), id: 'other', name: 'Other', order: 2 };
  const two = { ...initial, timelines: [...initial.timelines, extra] };
  const session = createExternalEditSession(two);
  session.draft!.commands.deleteTimeline(extra.id);
  const edited = captureExternalToolActions(session, 'manage_timelines', {});
  const manual = { ...two, timelines: [...initial.timelines, { ...extra, items: [first, following] }] };
  assert.equal(rebaseExternalEditSession(edited, manual), null, 'do not delete a timeline containing newer work');
  assert.ok(rebaseExternalEditSession(edited, { ...two, mediaFolders: [{ id: 'new', name: 'New' }] }));
}

// Scene and beat markers carry absolute timeline frames derived from one
// particular source window. Project markers are independent of the clip.
{
  const initial = project(first);
  const draft = makeDraft(initial);
  draft.commands.moveItem(first.id, { startFrame: 90 });
  const move = buildOperation('move_item', {}, draft.takeActions());
  draft.commands.addMarker(120, { scope: 'item', itemId: first.id });
  const mark = buildOperation('detect_scenes', {}, draft.takeActions());
  const proposal = buildProposal([move, mark], '', initial, draft.getState());
  assert.throws(() => replayProposalSelection(proposal, new Set([1]), initial), /前置步骤/);
  assert.deepEqual(replayProposalSelection(proposal, new Set([0, 1]), initial).result, draft.getDoc());
  for (const scope of ['project', 'item'] as const) {
    const session = createExternalEditSession(initial);
    session.draft!.commands.addMarker(30, { scope, itemId: scope === 'item' ? first.id : undefined });
    const marked = captureExternalToolActions(session, 'detect_beats', {});
    for (const live of [project(), project({ ...first, startFrame: 90 }), project({ ...first, srcInFrame: 3 }),
      project({ ...first, src: '/replacement.wav' }), { ...initial, timelines: [{ ...activeTimeline(initial), fps: 60 }] },
    ]) {
      const rebased = rebaseExternalEditSession(marked, live);
      if (scope === 'item') assert.equal(rebased, null);
      else assert.equal(rebased?.draft?.getState().markers?.[0]?.fromFrame, 30);
    }
    assert.ok(rebaseExternalEditSession(marked, project(first, following)));
  }
}

// A stack replacement contains prior edits, even if it looks like one more effect.
{
  const clip = { ...first, kind: 'video' as const, track: 'V1' };
  const initial = project(clip);
  const session = createExternalEditSession(initial);
  const colors = { id: 'fx-1', assetId: 'fx', overrides: { amount: 0.4 } };
  const luma = { id: 'fx-2', assetId: 'fx', overrides: { amount: 0.8 } };
  session.draft!.commands.setItemEffects(clip.id, [colors]);
  const firstEdit = captureExternalToolActions(session, 'manage_effects', { amount: 0.4 });
  firstEdit.draft!.commands.setItemEffects(clip.id, [colors, luma]);
  const both = captureExternalToolActions(firstEdit, 'manage_effects', { amount: 0.8 });
  const proposal = buildProposal(both.operations, '', initial, both.draft!.getState());
  assert.throws(() => replayProposalSelection(proposal, new Set([1]), initial), /前置步骤/);
  assert.deepEqual(activeTimeline(replayProposalSelection(proposal, new Set([0]), initial).result).items[0]?.effects, [colors]);
  assert.deepEqual(replayProposalSelection(proposal, new Set([0, 1]), initial).result, both.draft!.getDoc());
  const edited = project({ ...clip, effects: [luma] });
  assert.equal(rebaseExternalEditSession(firstEdit, edited), null);
  assert.throws(() => replayProposalSelection(proposal, new Set([0, 1]), edited), /变化/);
}

{
  const initial = project(first, { ...following, track: 'A2' });
  const session = createExternalEditSession(initial, 'Test', 'auto');
  session.draft!.commands.clearTimeline();
  const cleared = captureExternalToolActions(session, 'clear_timeline', {});
  const live = makeDraft(initial);
  live.commands.toggleTrackFlag('A2', 'locked');
  const locked = live.getDoc();
  assert.equal(rebaseExternalEditSession(cleared, locked), null);
  const proposal = buildProposal(cleared.operations, '', initial, cleared.draft!.getState());
  assert.throws(() => replayProposalSelection(proposal, new Set([0]), locked), /前置步骤|变化/);
  live.commands.clearTimeline();
  assert.equal(live.getDoc(), locked, 'clearing a timeline with a locked clip must be atomic');
}

// Rebinding a read to the latest revision cannot revive yesterday's deletion.
{
  const id = 'stale-draft-removal';
  const live = makeDraft(project(first));
  const runtime = new ExternalBridgeRuntime(id, 'editor', () => ({
    commands: live.commands, getState: live.getState, getDoc: live.getDoc, getProjectId: () => id,
    getCreativeMode: () => null, templates: [], audio: [],
  }), () => undefined, {
    saveAutomaticVersion: async () => null, saveExternalProposal: async () => undefined,
    saveProject: async () => { throw Error('unexpected save'); },
  });
  const { editSessionId } = await runtime.execute('begin_edit_session', { approvalMode: 'auto' },
    runtime.binding()) as { editSessionId: string };
  await runtime.execute('remove_item', { editSessionId, itemId: first.id }, runtime.binding());
  live.commands.relinkTimelineItem(first.id, { src: '/manual.wav', durationInFrames: 90 });
  await assert.rejects(runtime.execute('read_timeline', { editSessionId }, runtime.binding()),
    (error: unknown) => error instanceof ExternalEditSessionOutcomeError && error.outcome === 'stale');
  const info = await runtime.execute('get_edit_session', { editSessionId }, runtime.binding()) as { status: string };
  assert.equal(info.status, 'stale');
  assert.equal(live.getState().items[0]?.src, '/manual.wav');
  await runtime.disconnect();
}

console.log('external edit session checks passed');
