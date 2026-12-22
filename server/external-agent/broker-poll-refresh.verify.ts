import assert from 'node:assert/strict';
import { mock } from 'node:test';
import {
  editorBinding,
  invokeEditorTool,
  isProjectConnected,
  nextEditorCall,
  registerEditor,
  resetExternalAgentBrokerForTest,
  settleEditorCall,
  touchEditor,
} from './broker.ts';

const projectId = 'project-poll-refresh';
const editorId = 'editor-poll-refresh';
const revision = 'v1-poll-refresh';
const tools = [{
  name: 'read_timeline',
  input_schema: { type: 'object' as const, properties: {} },
}];

resetExternalAgentBrokerForTest();
mock.timers.enable({ apis: ['Date', 'setTimeout'] });
try {
  const registrationCapability = registerEditor(projectId, editorId, revision, tools, undefined, null);
  const poll = nextEditorCall(
    projectId,
    editorId,
    revision,
    new AbortController().signal,
    registrationCapability,
  );

  // Let each refresh segment run before advancing to the next one. The final
  // 40-second observation distinguishes the refreshed lease from the old
  // single 25-second wait, which would leave lastSeen at time zero.
  await Promise.resolve();
  mock.timers.tick(8_000);
  await Promise.resolve();
  mock.timers.tick(8_000);
  await Promise.resolve();
  mock.timers.tick(8_000);
  await Promise.resolve();
  mock.timers.tick(1_000);
  assert.equal(await poll, null, 'an idle long-poll ends after its budget');
  mock.timers.setTime(40_000);
  assert.equal(
    isProjectConnected(projectId),
    true,
    'a long-poll refreshes lastSeen before the editor online lease expires',
  );
} finally {
  mock.timers.reset();
  resetExternalAgentBrokerForTest();
}

// Direct-touch scenario: bridge routes touch the editor outside the long-poll
// wait loop (poll entry, tool settle). A validated touch must refresh the
// online lease too, or an idle editor drops out of isConnected() after
// ONLINE_MS while its registration still blocks the offline fallback.
resetExternalAgentBrokerForTest();
mock.timers.enable({ apis: ['Date', 'setTimeout'] });
try {
  const registrationCapability = registerEditor(projectId, editorId, revision, tools, undefined, null);
  mock.timers.setTime(30_000);
  assert.equal(
    await touchEditor(projectId, editorId, revision, registrationCapability),
    true,
    'touch accepts the registered editor',
  );
  mock.timers.setTime(60_000);
  assert.equal(
    isProjectConnected(projectId),
    true,
    'a validated touch refreshes the editor online lease',
  );
} finally {
  mock.timers.reset();
  resetExternalAgentBrokerForTest();
}

// Registration can change while the old poll awaits the lease renewal, even
// when the replacement uses the same editor id and only rotates the capability.
for (const replacement of ['other-editor', editorId]) {
  const old = registerEditor(projectId, editorId, revision, tools, undefined, null);
  const stalePoll = nextEditorCall(projectId, editorId, revision, AbortSignal.timeout(1000), old);
  const current = registerEditor(projectId, replacement, revision, tools, undefined, null);
  const binding = editorBinding(projectId);
  assert(binding);
  const result = invokeEditorTool('current-owner', binding, 'read_timeline', {});
  assert.equal(await stalePoll, null);
  const next = await nextEditorCall(projectId, replacement, revision, AbortSignal.timeout(1000), current);
  assert(next);
  assert.equal(settleEditorCall(next.id, 'applied', { fps: 25 }, current), true);
  assert.deepEqual(await result, { fps: 25 });
  resetExternalAgentBrokerForTest();
}

console.log('broker-poll-refresh.verify: ok');
