import { isProjectStoreRecord } from '../../shared/project-store-validation';
import { isProposalStale } from '../agent/proposal';
import type { MediaAsset, ProjectDoc } from '../editor/types';
import {
  loadProposalRecord,
  parseStoredProposalRecord,
  saveProposalRecord,
  type StoredProposalRecord,
} from './proposalStore';
const EMPTY_REPLACEMENTS: ReadonlyMap<string, string> = new Map();



function transformPortableValue(
  value: unknown,
  replacements: ReadonlyMap<string, string>,
): unknown {
  if (typeof value === 'string') return replacements.get(value) ?? value;
  if (Array.isArray(value)) {
    return value.map((entry) => transformPortableValue(entry, replacements));
  }
  if (!isProjectStoreRecord(value)) return value;
  const entries = Object.entries(value)
    .filter(([key]) => key !== 'originalFilePath')
    .map(([key, entry]) => [key, transformPortableValue(entry, replacements)] as const);
  return Object.fromEntries(entries);
}
function collectProposalUploadValues(value: unknown, srcs: Set<string>): void {
  if (typeof value === 'string') {
    if (value.startsWith('/media/uploads/')) srcs.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectProposalUploadValues(entry, srcs);
    return;
  }
  if (!isProjectStoreRecord(value)) return;
  for (const entry of Object.values(value)) collectProposalUploadValues(entry, srcs);
}

export function includeProposalUploadSrcs(
  baseSrcs: readonly string[],
  proposal: StoredProposalRecord | undefined,
): string[] {
  const srcs = new Set(baseSrcs);
  if (proposal) collectProposalUploadValues(proposal, srcs);
  return [...srcs];
}

/** Pins may live in timeline results, application snapshots or nested actions. */
export function proposalSharedAssets(record?: StoredProposalRecord): MediaAsset[] {
  if (!record) return [];
  const found: MediaAsset[] = [];
  const pending: unknown[] = [record];
  while (pending.length) {
    const value = pending.pop();
    if (Array.isArray(value)) { pending.push(...value); continue; }
    if (!isProjectStoreRecord(value)) continue;
    if (typeof value.src === 'string' && typeof value.id === 'string'
        && isProjectStoreRecord(value.sharedSource) && typeof value.sharedSource.stamp === 'string') {
      found.push(value as unknown as MediaAsset);
    }
    for (const entry of Object.values(value)) pending.push(entry);
  }
  return found;
}

export function guardProposalFreshness(
  record: StoredProposalRecord | undefined,
  wasStale: boolean,
  doc: ProjectDoc,
): void {
  if (record && wasStale && !isProposalStale(record.proposal, doc)) {
    throw Error('草案基线在媒体迁移前已过期，请先处理草案再迁移工程');
  }
}

export function portableProposalRecord(
  raw: unknown,
  replacements: ReadonlyMap<string, string> = EMPTY_REPLACEMENTS,
): StoredProposalRecord | undefined {
  if (raw === undefined) return undefined;
  const parsed = parseStoredProposalRecord(raw);
  if (!parsed) throw new Error('工程包提案记录校验不通过');
  const { sessionGeneration: _sessionGeneration, ...proposal } = parsed;
  const portable = parseStoredProposalRecord(transformPortableValue(proposal, replacements));
  if (!portable) throw new Error('工程包提案记录转换失败');
  return portable;
}


export async function loadPortableProposal(
  projectId: string,
): Promise<StoredProposalRecord | undefined> {
  const record = await loadProposalRecord(projectId);
  if (record?.proposal.options.some(option=>option.operations.some(op=>op.actions.some(a=>a.type==='tl.broll')))) {
    // A browser-only grant and its private sources cannot travel with a project.
    if (record.phase !== 'settled') throw Error('请先应用或拒绝共享配片草案，再导出可携带工程');
    return undefined;
  }
  return record ? portableProposalRecord(record) : undefined;
}

export async function publishTransferredProposal(
  projectId: string,
  record: StoredProposalRecord | undefined,
): Promise<void> {
  if (record) await saveProposalRecord(projectId, record);
}
