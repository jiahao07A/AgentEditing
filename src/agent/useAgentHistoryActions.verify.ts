import assert from 'node:assert/strict';
import { t } from '../i18n/locale';
import type { LLMMessage } from './runtime';
import { INITIAL } from '../editor/initial';
import type { Proposal } from './proposal';
import type { DisplayMessage } from './agent-session';
import { clearAgentHistory } from './useAgentHistoryActions';
import { emptyBins } from '../../shared/shared-bins';
import { authorize, revoke, taskFor } from './broll/task';
import { sessionTask } from './broll/session';
import { makeDraft } from '../editor/store';
import type { AgentHookState } from './useAgentState';
import {
  createAgentRun,
  loadAgentRuntimeSidecar,
  agentArtifactKey,
  purgeAgentRuntime,
  resetAgentRuntimeStoreMemory,
  loadAgentArtifact,
  sha256Text,
  subscribeAgentRuntime,
  type AgentRunStatus,
  storeAgentArtifact,
} from '../persist/agentRuntimeStore';
import {
  clearChat,
  docFromTimeline,
  loadChat,
  resetProjectStoreMemory,
  saveChat,
} from '../persist/projectStore';
import { kvDel, kvGet, kvSet } from '../persist/sharedKv';
import { loadProposal, saveProposal } from '../persist/proposalStore';
import {
  agentSessionWriteGeneration,
  currentAgentSessionGeneration,
} from '../persist/agentSessionGeneration';
import {
  readStoredServerRun,
  saveStoredServerRun,
} from './serverRunSessionStorage';

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();
  get length(): number { return this.values.size; }
  clear(): void { this.values.clear(); }
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  key(index: number): string | null { return [...this.values.keys()][index] ?? null; }
  removeItem(key: string): void { this.values.delete(key); }
  setItem(key: string, value: string): void { this.values.set(key, value); }
}

const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
Object.defineProperty(globalThis, 'localStorage', {
  value: new MemoryStorage(),
  configurable: true,
});

interface FakeAgentState {
  state: AgentHookState;
  messages: DisplayMessage[];
  contextCleared: boolean;
}

function fakeAgentState(text: string): FakeAgentState {
  const fake: FakeAgentState = {
    state: null as unknown as AgentHookState,
    messages: [{ role: 'user', text }],
    contextCleared: false,
  };
  const llm: LLMMessage[] = [{ role: 'user', content: text }];
  fake.state = {
    runningRef: { current: false },
    applyingProposalRef: { current: false },
    proposalRef: { current: null },
    hydratedRef: { current: true },
    hydrationEpochRef: { current: 0 },
    llmRef: { current: llm },
    llmProviderRef: { current: 'deepseek' },
    toolFailuresRef: { current: { clear: () => undefined } },
    setProposal: () => undefined,
    setProposalStale: () => undefined,
    setChangeLog: () => undefined,
    setHydrated: () => undefined,
    setMessages: (next: Parameters<AgentHookState['setMessages']>[0]) => {
      fake.messages = typeof next === 'function' ? next(fake.messages) : next;
    },
    replaceContextUsage: (next: Parameters<AgentHookState['replaceContextUsage']>[0]) => {
      fake.contextCleared = next === null;
    },
  } as unknown as AgentHookState;
  return fake;
}

async function seedRun(projectId: string, status: AgentRunStatus, input: string): Promise<string> {
  const now = Date.now();
  const runId = crypto.randomUUID();
  await createAgentRun({
    version: 1,
    runId,
    projectId,
    status,
    askOnly: false,
    userInputPreview: input,
    userInputDigest: await sha256Text(input),
    createdAt: now,
    updatedAt: now,
    artifactIds: [],
    checkpointIds: [],
    proposalIds: [],
    events: [],
  });
  return runId;
}

async function seedChat(projectId: string, text: string): Promise<void> {
  await saveChat(projectId, {
    messages: [{ role: 'user', text }],
    llm: [{ role: 'user', content: text }],
    changeLog: [{ id: 'keep-rollback-history' }],
    llmFormat: 'ai-sdk-v1',
    llmProvider: 'deepseek',
  });
}

resetProjectStoreMemory();
resetAgentRuntimeStoreMemory();

const projectId = `clear-history-${crypto.randomUUID()}`;
const approval = fakeAgentState('approval in progress');
approval.state.applyingProposalRef.current = true;
await seedChat(projectId, 'approval in progress');
await clearAgentHistory(approval.state, projectId);
assert.equal(approval.state.hydrationEpochRef.current, 0);
assert.equal(approval.state.hydratedRef.current, true);
assert.deepEqual((await loadChat(projectId))?.messages, [{ role: 'user', text: 'approval in progress' }]);
const late = fakeAgentState('old project');
const clearing = clearAgentHistory(late.state, projectId);
late.state.hydrationEpochRef.current++;
late.state.hydratedRef.current = true;
late.messages = [{ role: 'user', text: 'new project' }];
await clearing;
assert.equal(late.messages[0]?.text, 'new project', 'late cleanup must not clear a new mount');
assert.equal(late.contextCleared, false);
await seedChat(projectId, 'sensitive context');
const staleChat = await loadChat(projectId);
const runId = await seedRun(projectId, 'completed', 'sensitive context');
assert(saveStoredServerRun(projectId, {
  projectId,
  runId,
  activeToolNames: [],
  attempts: [],
}));
const artifactBody = 'sensitive tool output';
const artifactId = 'clear-history-art';
await storeAgentArtifact({
  version: 1,
  artifactId,
  projectId,
  runId,
  kind: 'tool-result',
  bodySha256: await sha256Text(artifactBody),
  originalBytes: new TextEncoder().encode(artifactBody).byteLength,
  originalChars: artifactBody.length,
  createdAt: Date.now(),
  redacted: false,
  binaryOmitted: false,
  body: artifactBody,
});
const staleRuntime = await loadAgentRuntimeSidecar(projectId);
const proposal: Proposal = {
  id: 'clear-history-proposal',
  title: 'Clear this proposal',
  options: [{
    id: 'clear-history-option',
    label: 'No-op',
    recommended: true,
    summary: 'No project edit.',
    totalImpact: 'No project edit.',
    operations: [{
      tool: 'verify_clear',
      args: {},
      actions: [],
      action: 'verify',
      target: 'Agent context',
      impact: 'No project edit.',
    }],
  }],
  summary: 'Must not survive context clearing.',
  totalImpact: 'No project edit.',
  baseDoc: docFromTimeline(INITIAL),
  resultState: INITIAL,
};
async function verifyDraftCleanup() {
  const project = crypto.randomUUID();
  const base = proposal.baseDoc;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({});
  const owner = (id: string, external = false) => ({
    id, external, live: () => base, request: '只用本工程配片，第0–1秒，先看草案',
  });
  const draft = async (id: string, external = false) => {
    const task = await authorize({
      project, from: 0, to: 30, external, use: 'project', ids: [], auto: false,
      excluded: [], excludedSources: [], propose: true, whole: false, images: false,
    }, base, emptyBins(), owner(id, external));
    task.sealed = true;
    task.shots.push({ plan: {} } as typeof task.shots[number]);
    return task;
  };
  try {
    const run = await seedRun(project, 'waiting_approval', '配片');
    const previous = await draft(run);
    const saved = { ...proposal, agentRunId: run };
    await saveProposal(project, saved);
    const state = fakeAgentState('配片').state;
    await clearAgentHistory(state, project);
    assert.equal(await loadProposal(project), null);
    await sessionTask({
      ...makeDraft(base), getProjectId: () => project, brollOwner: owner(crypto.randomUUID()),
      getCreativeMode: () => null, templates: [], audio: [],
    }, 'search_media', {});
    assert.equal(previous.aborted, true);
    const local = await draft(crypto.randomUUID());
    state.proposalRef.current = { ...saved, agentRunId: local.owner };
    await clearAgentHistory(state, project);
    assert.equal(taskFor(project), undefined);
    const external = await draft(crypto.randomUUID(), true);
    state.proposalRef.current = { ...saved, agentRunId: external.owner };
    await clearAgentHistory(state, project);
    assert.equal(taskFor(project), external);
    const blocked = await draft(crypto.randomUUID());
    state.proposalRef.current = { ...saved, agentRunId: blocked.owner };
    await seedRun(project, 'running', 'active');
    await clearAgentHistory(state, project);
    assert.equal(taskFor(project), blocked);
    await purgeAgentRuntime(project);
    const clearing = clearAgentHistory(state, project);
    const replacement = await draft(blocked.owner);
    await clearing;
    assert.equal(taskFor(project), replacement);
  } finally {
    globalThis.fetch = originalFetch;
    revoke(project);
    await purgeAgentRuntime(project);
  }
}
await verifyDraftCleanup();
await saveProposal(projectId, proposal);
let runtimeNotifications = 0;
const unsubscribe = subscribeAgentRuntime(projectId, () => { runtimeNotifications += 1; });
const cleared = fakeAgentState('sensitive context');
await clearAgentHistory(cleared.state, projectId);
unsubscribe();

assert.deepEqual(cleared.messages, [], 'rendered chat clears');
assert.deepEqual(cleared.state.llmRef.current, [], 'provider context clears');
assert.equal(cleared.contextCleared, true, 'context usage meter clears');
assert.equal(await loadChat(projectId), null, 'durable provider/chat context clears');
assert.equal((await loadAgentRuntimeSidecar(projectId)).runs.length, 0, 'inspector run history clears');
assert.equal(runtimeNotifications, 1, 'open inspectors refresh after clearing');
assert.equal(await loadProposal(projectId), null, 'durable proposal clears');
assert.equal(await loadAgentArtifact(projectId, artifactId), null, 'artifact lookup clears');
assert.equal(await kvGet(agentArtifactKey(projectId, artifactId)), undefined, 'artifact bytes are reclaimed');
assert.equal(await kvGet(`chat:${projectId}`), undefined, 'chat bytes are reclaimed');
assert.equal(await kvGet(`proposal:${projectId}`), undefined, 'proposal bytes are reclaimed');
assert.equal(await kvGet(`agent-runtime:${projectId}`), undefined, 'runtime bytes are reclaimed');
assert.equal(
  readStoredServerRun(projectId),
  null,
  'successful generation rotation clears this tab server-run recovery state',
);
assert.ok(staleChat, 'stale chat fixture captured');
await kvSet(`chat:${projectId}`, staleChat);
await kvSet(`agent-runtime:${projectId}`, staleRuntime);
assert.equal(await loadChat(projectId), null, 'late old-generation chat cannot resurrect');
assert.equal((await loadAgentRuntimeSidecar(projectId)).runs.length, 0, 'late old-generation runtime cannot resurrect');

await seedChat(projectId, 'must survive active run');
const activeRunId = await seedRun(projectId, 'running', 'external active run');
await kvSet(`chat:${projectId}`, staleChat);
await kvSet(`agent-runtime:${projectId}`, staleRuntime);
assert.deepEqual(
  (await loadChat(projectId))?.messages,
  [{ role: 'user', text: 'must survive active run' }],
  'late old-generation chat cannot overwrite the new session',
);
assert.equal(
  (await loadAgentRuntimeSidecar(projectId)).runs[0]?.status,
  'running',
  'late old-generation runtime cannot overwrite the new session',
);
const blocked = fakeAgentState('must survive active run');
await clearAgentHistory(blocked.state, projectId);
assert.notEqual(await loadChat(projectId), null, 'active run blocks chat deletion');
assert.equal((await loadAgentRuntimeSidecar(projectId)).runs.length, 1, 'active run ledger survives');
assert.deepEqual(blocked.state.llmRef.current, [{ role: 'user', content: 'must survive active run' }]);
assert.ok(
  blocked.messages.at(-1)?.text.includes(t('运行 {runId}（{status}）仍在进行。请先停止该运行，确认检查器中没有活动任务后再重试。', {
    runId: activeRunId,
    status: 'running',
  })),
);
await purgeAgentRuntime(projectId);
await clearChat(projectId);

const ownRunId = await seedRun(projectId, 'waiting_approval', 'current proposal run');
await seedChat(projectId, 'current proposal context');
const ownProposal = {
  ...proposal,
  id: 'current-proposal',
  agentRunId: ownRunId,
};
await saveProposal(projectId, ownProposal);
const ownGeneration = await currentAgentSessionGeneration(projectId);
const own = fakeAgentState('current proposal context');
assert.equal(own.state.proposalRef.current, null, 'durable proposal is not pre-hydrated');
await clearAgentHistory(own.state, projectId);
assert.equal(await loadChat(projectId), null, 'current proposal chat clears');
assert.equal(await loadProposal(projectId), null, 'current proposal record clears');
assert.equal((await loadAgentRuntimeSidecar(projectId)).runs.length, 0, 'current proposal run clears');
assert.equal(
  await kvGet(`agent-session-chat:${projectId}:${ownGeneration}`),
  undefined,
  'generation-scoped chat bytes are reclaimed',
);
assert.equal(
  await kvGet(`agent-session-runtime:${projectId}:${ownGeneration}`),
  undefined,
  'generation-scoped runtime bytes are reclaimed',
);
const refreshedGeneration = await currentAgentSessionGeneration(projectId);
assert.notEqual(refreshedGeneration, ownGeneration, 'clear publishes a new authoritative generation');
assert.equal(
  await agentSessionWriteGeneration(projectId),
  refreshedGeneration,
  'a client that observes the cutover writes future turns into the new generation',
);

await purgeAgentRuntime(projectId);
await clearChat(projectId);
const corruptProjectId = `clear-history-corrupt-${crypto.randomUUID()}`;
await kvSet(`agent-session-generation:${corruptProjectId}`, {
  version: 2,
  generation: 'future',
  clearedAt: Date.now(),
});
assert.equal(await loadChat(corruptProjectId), null, 'corrupt generation fails closed for chat');
await assert.rejects(
  () => loadAgentRuntimeSidecar(corruptProjectId),
  /Stored Agent session generation is invalid/,
);
await kvDel(`agent-session-generation:${corruptProjectId}`);

if (originalLocalStorage) {
  Object.defineProperty(globalThis, 'localStorage', originalLocalStorage);
} else {
  Reflect.deleteProperty(globalThis, 'localStorage');
}

console.log('useAgentHistoryActions.verify: context and inspector history clear atomically');
