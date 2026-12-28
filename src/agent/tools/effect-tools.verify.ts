import assert from 'node:assert/strict';
import { makeDraft } from '../../editor/store.ts';
import type { AgentContext } from '../context.ts';
import type { ProjectDoc, Timeline } from '../../editor/types.ts';
import { execEffectTool } from './effect-tools.ts';
import { execEditItemTool } from './edit-item-tools';
import { CURRENT_PROJECT_VERSION } from '../../../shared/project-version';

const timeline: Timeline = {
  id: 'tl_effect_response',
  name: 'effect response',
  order: 0,
  fps: 30,
  width: 1920,
  height: 1080,
  items: [{
    id: 'item_visual',
    kind: 'image',
    name: 'Still',
    src: '/still.jpg',
    track: 'V1',
    startFrame: 0,
    durationInFrames: 90,
  }],
  selectedId: null,
  trackOrder: ['V1'],
  tracks: { V1: { kind: 'video', name: 'Video' } },
};
const doc: ProjectDoc = {
  version: CURRENT_PROJECT_VERSION,
  assets: [],
  mediaFolders: [],
  timelines: [timeline],
  activeTimelineId: timeline.id,
};
const draft = makeDraft(doc);
const ctx: AgentContext = {
  commands: draft.commands,
  getState: draft.getState,
  getDoc: draft.getDoc,
  getCreativeMode: () => null,
  templates: [],
  audio: [],
};

const added = await execEffectTool('manage_effects', {
  action: 'add',
  targetItemId: 'item_visual',
  assetId: 'builtin:fx-rgb-split',
  propertyOverrides: { amount: 0.2 },
}, ctx) as { effect: { assetId: string; overrides: { amount: number } }; effects: unknown[] };
assert.equal(added.effect.assetId, 'builtin:fx-rgb-split');
assert.equal(added.effect.overrides.amount, 0.2);
assert.equal(added.effects.length, 1);

const conflict = makeDraft({ ...doc, timelines: [{
  ...timeline, items: ['clip_12', 'clip_1'].map((id, index) => ({
    ...timeline.items[0]!, id, startFrame: index * 90,
    effects: ['fx_12', 'fx_1'].map(id => ({ id, assetId: 'builtin:fx-rgb-split' })),
  })),
}] });
const conflictContext = { ...ctx, commands: conflict.commands, getState: conflict.getState, getDoc: conflict.getDoc };
const edit = (args: Record<string, unknown>) => execEditItemTool('edit_item', args, conflictContext);
const effects = (id: string) => conflict.getState().items.find(item => item.id === id)?.effects?.map(effect => effect.id) ?? [];
await execEffectTool('manage_effects', { action: 'remove', targetItemId: 'clip_1', effectId: 'fx_1' }, conflictContext);
assert.deepEqual(effects('clip_12'), ['fx_12', 'fx_1']);
assert.deepEqual(effects('clip_1'), ['fx_12']);
const before = conflict.getDoc();
// A duplicated clip can retain its source clip's effect IDs. Even a full
// effect ID then needs the owning clip to identify one instance.
const unscoped = await edit({ deletes: [{ type: 'effect', effectId: 'fx_12' }] });
assert.match((unscoped as { error: string }).error, /ambiguous effect/);
assert.equal(conflict.getDoc(), before);
for (const args of [{ targetItemId: 'clip_', effectId: 'fx_1' }, { targetItemId: 'clip_12', effectId: 'fx_' }]) {
  const result = await execEffectTool('manage_effects', { action: 'remove', ...args }, conflictContext);
  assert.match((result as { error: string }).error, /ambiguous/);
  assert.equal(conflict.getDoc(), before);
}
const deleteEffect = { type: 'effect', targetItemId: 'clip_12', effectId: 'fx_1' };
assert.match((await edit({ deletes: [deleteEffect, deleteEffect] }) as { error: string }).error, /effect/);
assert.equal(conflict.getDoc(), before);
assert.match((await edit({ deletes: [{ ...deleteEffect, targetItemId: 'missing' }] }) as { error: string }).error, /target item/);
assert.equal(conflict.getDoc(), before);
assert.match((await edit({ deletes: [
  { type: 'image', itemId: 'clip_1' }, { type: 'image', itemId: 'clip_1' },
] }) as { error: string }).error, /item/);
assert.equal(conflict.getDoc(), before, 'a repeated full ID never falls through to a surviving prefix match');
assert.match((await edit({ deletes: [{ type: 'effect', targetItemId: 'clip_12', effectId: 'fx_' }] }) as { error: string }).error, /ambiguous effect/);
assert.equal(conflict.getDoc(), before);
await edit({ deletes: [{ type: 'image', itemId: 'clip_1' }] });
assert.deepEqual(conflict.getState().items.map(item => item.id), ['clip_12']);

// The omitted instance targets just the first entry. Explicit empty IDs
// must never widen the operation to all effects.
for (const effectId of ['', '   ']) {
  for (const action of ['update', 'remove']) {
    const result = await execEffectTool('manage_effects', { action, targetItemId: 'clip_12', effectId }, conflictContext);
    assert.match((result as { error: string }).error, /effect/i);
    assert.deepEqual(effects('clip_12'), ['fx_12', 'fx_1']);
  }
}
await execEffectTool('manage_effects', { action: 'remove', targetItemId: 'clip_12' }, conflictContext);
assert.deepEqual(effects('clip_12'), ['fx_1']);

const rgb = 'builtin:fx-rgb-split';
const luma = 'builtin:fx-luma-key';
for (const [selectors, expected] of [
  [{ assetId: luma }, ['rgb']],
  [{ effectId: 'luma_1', assetId: rgb }, ['rgb', 'luma_2']],
  [{ effectId: 'missing', assetId: luma }, null],
  [{ assetId: 'missing' }, null],
  [{ assetId: 'builtin:fx-luma' }, null],
  [{ assetId: '' }, null],
  [{ assetId: '   ' }, null],
] as const) {
  const stack = makeDraft(doc);
  stack.commands.setItemEffects('item_visual', [
    { id: 'rgb', assetId: rgb },
    { id: 'luma_1', assetId: luma },
    { id: 'luma_2', assetId: luma },
  ]);
  const stackContext = { ...ctx, commands: stack.commands, getState: stack.getState, getDoc: stack.getDoc };
  const initial = stack.getDoc();
  const result = await execEffectTool('manage_effects', {
    action: 'remove', targetItemId: 'item_visual', ...selectors,
  }, stackContext) as { ok?: boolean; error?: string };
  if (expected) {
    assert.equal(result.ok, true);
    assert.deepEqual(stack.getState().items[0]?.effects?.map(effect => effect.id), expected);
  } else {
    assert.match(result.error ?? '', /effect|assetId/i);
    assert.equal(stack.getDoc(), initial);
  }
}

// An edit targeting a locked track must not publish even the successful
// prefix of a multi-operation call. Validate-only uses the same draft.
const locked = makeDraft({ ...doc, timelines: [{
  ...timeline,
  tracks: { V1: { kind: 'video', name: 'Locked', locked: true }, V2: { kind: 'video', name: 'Open' } },
  trackOrder: ['V1', 'V2'],
  items: ['V1', 'V2'].map(track => ({ ...timeline.items[0]!, id: track, track, kind: 'video' as const,
    effects: [{ id: 'fx_a', assetId: 'builtin:fx-rgb-split' }] })),
}] });
const lockedContext = { ...ctx, commands: locked.commands, getState: locked.getState, getDoc: locked.getDoc };
const lockedBefore = locked.getDoc();
for (const validateOnly of [true, false]) {
  for (const operation of [
    { updates: [{ type: 'video', itemId: 'V2', volume: 0.3 }, { type: 'video', itemId: 'V1', volume: 0.3 }] },
    { adds: [{ type: 'effect', targetItemId: 'V1', assetId: 'builtin:fx-rgb-split' }] },
    { updates: [{ type: 'video', itemId: 'V2', track: 'V1', volume: 0.3 }] },
    { deletes: [{ type: 'video', itemId: 'V1' }] },
    { adds: [{ type: 'solid', track: 'V1' }] },
  ]) {
    const result = await execEditItemTool('edit_item', { ...operation, validateOnly }, lockedContext);
    assert.match((result as { error: string }).error, /locked/i);
    assert.equal(locked.getDoc(), lockedBefore);
    assert.deepEqual(locked.takeActions(), []);
  }
}
for (const action of ['add', 'update', 'remove']) {
  const result = await execEffectTool('manage_effects', {
    action, targetItemId: 'V1', assetId: 'builtin:fx-rgb-split',
  }, lockedContext);
  assert.match((result as { error: string }).error, /locked/i);
  assert.equal(locked.getDoc(), lockedBefore);
}
assert.ok((await execEffectTool('manage_effects', { action: 'list' }, lockedContext) as { effects: unknown[] }).effects.length);

// A reducer can also reject or clamp timing to prevent collisions on an
// unlocked track. An update with other fields must never report partial success.
const adjacent = makeDraft({ ...doc, timelines: [{
  ...timeline, items: ['first', 'second'].map((id, index) => ({
    ...timeline.items[0]!, id, kind: 'video' as const, startFrame: index * 90,
  })),
}] });
const adjacentContext = { ...ctx, commands: adjacent.commands, getState: adjacent.getState, getDoc: adjacent.getDoc };
const adjacentBefore = adjacent.getDoc();
for (const validateOnly of [true, false]) {
  for (const patch of [{ startFrame: 30 }, { durationInFrames: 120 }]) {
    const result = await execEditItemTool('edit_item', {
      validateOnly, updates: [{ type: 'video', itemId: 'first', ...patch, volume: 0.3 }],
    }, adjacentContext);
    assert.match((result as { error: string }).error, /could not be applied/i);
    assert.equal(adjacent.getDoc(), adjacentBefore);
    assert.deepEqual(adjacent.takeActions(), []);
  }
}

// An unchanged URL cannot prove that the reducer accepted a video replacement.
{
  const clip = {
    ...timeline.items[0]!, kind: 'video' as const, sourceAssetDetached: true as const,
    sharedSelect: {
      id: 'restricted', source: 'shared', name: 'Restricted', tags: '', purpose: '',
      origin: 'local', author: 'Author', license: 'Local use', checked: '2025-01-01',
      allowed: true, portable: false, inSec: 0, outSec: 3, head: 0, tail: 0,
    },
  };
  const replace = { operation: 'replace_media', itemId: clip.id, src: clip.src };
  const volume = { type: 'video', itemId: clip.id, volume: 0.3 };
  for (const validateOnly of [true, false]) {
    for (const updates of [[replace], [replace, volume], [volume, replace]]) {
      const engine = makeDraft({ ...doc, timelines: [{ ...timeline, items: [clip] }] });
      const before = engine.getDoc();
      const result = await execEditItemTool('edit_item', { validateOnly, updates }, { ...ctx, ...engine });
      assert.match((result as { error?: string }).error ?? '', /source replacement.*could not be applied/i);
      assert.equal(engine.getDoc(), before);
      assert.deepEqual(engine.takeActions(), []);
    }
  }
  const ordinary = makeDraft({ ...doc, timelines: [{ ...timeline, items: [{ ...clip, sharedSelect: undefined }] }] });
  const result = await execEditItemTool('edit_item', { updates: [replace] }, { ...ctx, ...ordinary });
  assert.equal((result as { ok?: boolean }).ok, true);
  assert.equal(ordinary.getState().items[0]!.sourceAssetDetached, undefined);
}

const speech = makeDraft({ ...doc, timelines: [{
  ...timeline, tracks: { A1: { kind: 'audio', name: 'Speech' } }, trackOrder: ['A1'],
  items: [{ ...timeline.items[0]!, kind: 'audio', track: 'A1', src: '/speech.wav', volume: 1,
    transcript: [{ text: 'Example', start: 0, end: 3000 }] }],
}] });
const speechContext = { ...ctx, commands: speech.commands, getState: speech.getState, getDoc: speech.getDoc };
const speechBefore = speech.getDoc();
for (const validateOnly of [true, false]) {
  const result = await execEditItemTool('edit_item', {
    validateOnly, updates: [{ type: 'audio', itemId: 'item_visual', volume: 0.3, playbackRate: 2 }],
  }, speechContext);
  assert.match((result as { error?: string }).error ?? '', /operational transcript/i);
  assert.equal(speech.getDoc(), speechBefore);
  assert.deepEqual(speech.takeActions(), []);
}
const staleSpeech = makeDraft({ ...speechBefore, timelines: speechBefore.timelines.map(tl => ({
  ...tl, items: tl.items.map(item => ({ ...item, transcriptStale: true })),
})) });
const staleContext = { ...ctx, commands: staleSpeech.commands, getState: staleSpeech.getState, getDoc: staleSpeech.getDoc };
const spedUp = await execEditItemTool('edit_item', {
  updates: [{ type: 'audio', itemId: 'item_visual', volume: 0.3, playbackRate: 2 }],
}, staleContext) as { ok?: boolean };
assert.equal(spedUp.ok, true);
assert.equal(staleSpeech.getState().items[0]?.playbackRate, 2);
assert.equal(staleSpeech.getState().items[0]?.volume, 0.3);

console.log('effect tool immediate response check passed');
