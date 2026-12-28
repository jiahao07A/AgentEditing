import {
  agentSessionArtifactPrefix, agentSessionGenerationKey, agentSessionRuntimeKey,
  parseAgentSessionGenerationRecord,
} from './agent-session-generation.ts';
import {
  isAgentArtifactStoreValue, isAgentRuntimeStoreValue, isProjectStoreRecord,
} from './project-store-validation.ts';

export const DRAFT_RUNTIME_PREFIXES = ['agent-runtime:', 'agent-session-runtime:'] as const;
const recoveryStatuses = new Set(['running', 'waiting_approval', 'awaiting_user', 'interrupted']);

export function* indexedDraftKeys(key: string, runtime: unknown, session: unknown) {
  if (!isAgentRuntimeStoreValue(key, runtime)) return;
  const generation = runtime.sessionGeneration ?? 'legacy';
  const current = session === undefined ? 'legacy' : parseAgentSessionGenerationRecord(session)?.generation;
  if (current !== generation || key !== agentSessionRuntimeKey(runtime.projectId, generation)) return;
  const runs = new Set(runtime.runs.filter(isProjectStoreRecord)
    .filter(run => recoveryStatuses.has(String(run.status))).map(run => run.runId));
  const prefix = agentSessionArtifactPrefix(runtime.projectId, generation);
  for (const row of runtime.artifacts) {
    if (isProjectStoreRecord(row) && row.kind === 'server-run-draft' && runs.has(row.runId)
      && typeof row.artifactId === 'string' && typeof row.runId === 'string') {
      yield { artifactKey: prefix + row.artifactId, runId: row.runId, index: row };
    }
  }
}

/** Read only the indexed recovery bodies, never ordinary artifact logs or tool results. */
export function* draftMediaRecords(
  key: string,
  runtime: unknown,
  read: (key: string) => unknown,
): Generator<unknown> {
  if (!DRAFT_RUNTIME_PREFIXES.some(prefix => key.startsWith(prefix))
    || !isAgentRuntimeStoreValue(key, runtime)) return;
  const project = runtime.projectId;
  const session = read(agentSessionGenerationKey(project));
  const groups = new Map<string, Map<string, Record<string, unknown>>>();
  for (const { runId, artifactKey, index } of indexedDraftKeys(key, runtime, session)) {
    const group = groups.get(runId) ?? new Map<string, Record<string, unknown>>();
    group.set(artifactKey, index);
    groups.set(runId, group);
  }
  for (const [runId, group] of groups) {
    let base: unknown;
    const tools = new Map<string, { digest: string; actions: unknown[] }>();
    for (const [artifactKey, index] of [...group].sort((a, b) => Number(a[1].createdAt) - Number(b[1].createdAt))) {
      const artifact = read(artifactKey);
      if (!isAgentArtifactStoreValue(artifactKey, artifact) || artifact.runId !== runId
        || artifact.kind !== 'server-run-draft' || artifact.bodySha256 !== index.bodySha256) {
        throw Error('运行草稿记录缺失，已停止清理。');
      }
      const body: unknown = JSON.parse(String(artifact.body));
      if (!isProjectStoreRecord(body) || body.version !== 1) throw Error('运行草稿格式错误，已停止清理。');
      if (body.kind === 'base' && isProjectStoreRecord(body.baseDoc)) {
        if (base) throw Error('草稿基线冲突，已停止清理。');
        base = body.baseDoc;
      } else if (body.kind === 'tool' && typeof body.toolCallId === 'string'
        && typeof body.argsDigest === 'string' && Array.isArray(body.actions)) {
        const previous = tools.get(body.toolCallId);
        if (previous && previous.digest !== body.argsDigest) throw Error('草稿工具记录冲突，已停止清理。');
        tools.set(body.toolCallId, { digest: body.argsDigest, actions: body.actions });
      }
    }
    if (!base) continue;
    yield base;
    for (const { actions } of tools.values()) yield* actions;
  }
}
