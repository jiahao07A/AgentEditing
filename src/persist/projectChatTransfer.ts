import { parseAgentChangeLog } from '../agent/changeLog';
import { revisionOf } from '../agent/external-edit-session';
import type { ProjectDoc } from '../editor/types';
import {
  adoptAgentSessionWriteGeneration,
  currentAgentSessionGeneration,
  rotateAgentSessionGeneration,
} from './agentSessionGeneration';
import {
  loadChat,
  saveChat,
  type PersistedChat,
} from './projectStore';
import { sanitizePortableProjectDoc } from './portableProject';

export function rollbackDocuments(chat?: PersistedChat): ProjectDoc[] {
  return parseAgentChangeLog(chat?.changeLog).filter(entry => entry.rollbackable).map(entry => entry.beforeDoc);
}

/** Transform a copy of each viable rollback snapshot before updating its revision. */
export async function prepareRollbackDocuments(
  chat: PersistedChat | undefined,
  prepare: (doc: ProjectDoc) => Promise<void>,
): Promise<Map<string, ProjectDoc>> {
  const prepared = new Map<string, ProjectDoc>();
  for (const doc of rollbackDocuments(chat)) {
    const copy = sanitizePortableProjectDoc(doc);
    try { await prepare(copy); } catch { continue; }
    prepared.set(revisionOf(doc), copy);
  }
  return prepared;
}

/** Only rebase a revision when its actual successor snapshot still exists.
 * Missing media must not resolve to unrelated bytes in the receiving library. */
export function transferChangeLog(
  chat: PersistedChat,
  current: ProjectDoc,
  transferred: ProjectDoc,
  transform: (doc: ProjectDoc) => ProjectDoc,
  available: (doc: ProjectDoc) => boolean = () => true,
): PersistedChat {
  const sessions = parseAgentChangeLog(chat.changeLog);
  if (!sessions.length) return chat;
  const revisions = new Map([[revisionOf(current), revisionOf(transferred)]]);
  const changeLog = sessions.map(session => {
    const beforeDoc = transform(session.beforeDoc);
    revisions.set(revisionOf(session.beforeDoc), revisionOf(beforeDoc));
    return { ...session, beforeDoc, rollbackable: session.rollbackable && available(session.beforeDoc) };
  });
  for (const session of changeLog) {
    const mapped = revisions.get(session.afterRevision);
    if (mapped) session.afterRevision = mapped;
  }
  return { ...chat, changeLog };
}

export function sanitizePortableChat(chat: PersistedChat): PersistedChat {
  const {
    sessionGeneration: _sessionGeneration,
    serverRunTurnIds: _serverRunTurnIds,
    ...portableChat
  } = chat;
  const changeLog = parseAgentChangeLog(chat.changeLog).map((session) => ({
    ...session,
    beforeDoc: sanitizePortableProjectDoc(session.beforeDoc),
  }));
  return {
    ...portableChat,
    ...(chat.changeLog === undefined ? {} : { changeLog }),
  };
}

export async function persistImportedChat(
  projectId: string,
  chat: PersistedChat,
): Promise<void> {
  await saveChat(projectId, chat);
  const stored = await loadChat(projectId);
  if (!stored || JSON.stringify({ ...stored, sessionGeneration: undefined })
    !== JSON.stringify({ ...chat, sessionGeneration: undefined })) {
    throw new Error('Imported Agent-linked chat could not be persisted.');
  }
}

export async function initializeImportedAgentSession(projectId: string): Promise<void> {
  const generation = await currentAgentSessionGeneration(projectId);
  if (generation === 'legacy') {
    await rotateAgentSessionGeneration(projectId);
  } else {
    adoptAgentSessionWriteGeneration(projectId, generation);
  }
}
