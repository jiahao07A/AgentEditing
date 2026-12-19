import { scopeContract } from '../../../shared/vector-inference-contract';
import type { SemanticVectorRecord } from './types';

export function validEmbedding(scopeId: string, vector: ArrayLike<number>) {
  if (vector?.length !== scopeContract(scopeId).embeddingDimension) return false;
  for (let i = 0; i < vector.length; i++) if (!Number.isFinite(vector[i])) return false;
  return true;
}

// Do not send a generation as "known" if SQLite needs to repair any of its frames.
export function intactGroups(scopeId: string, rows: SemanticVectorRecord[], onPartial?: () => void) {
  const groups = new Map<string, SemanticVectorRecord[]>();
  for (const row of rows) {
    const group = groups.get(row.assetId) ?? [];
    group.push(row);
    groups.set(row.assetId, group);
  }
  const intact: SemanticVectorRecord[] = [];
  for (const group of groups.values()) {
    const generation = group[0]!.generation;
    const count = generation?.match(/-n(\d+)$/)?.[1];
    if ((count && Number(count) !== group.length) || group.some(row =>
      row.scopeId !== scopeId || row.generation !== generation || !validEmbedding(scopeId, row.vector))) {
      onPartial?.();
      continue;
    }
    intact.push(...group);
  }
  return intact;
}
