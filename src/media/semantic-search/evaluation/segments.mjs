import { intervalKey } from './input.mjs';

// Source timestamps are integer milliseconds in [startMs, endMs).
const sameSource = (a, b) => a.assetId === b.assetId && a.sourceRevision === b.sourceRevision;
const contains = (c, label) => sameSource(c, label)
  && label.startMs <= c.sampleMs && c.sampleMs < label.endMs;
const length = interval => interval.endMs - interval.startMs;

function overlap(a, b) {
  if (!sameSource(a, b)) return 0;
  return Math.max(0, Math.min(a.endMs, b.endMs) - Math.max(a.startMs, b.startMs));
}

function tiou(a, b) {
  const intersection = overlap(a, b);
  return intersection / (length(a) - intersection + length(b));
}

// Augment an existing assignment instead of consuming the first overlapping label.
// Only the first 5 or 20 results participate, so recursion depth is bounded by 20.
function matchCount(edges, k) {
  const owners = new Map();
  function assign(hit, seen) {
    for (const label of edges[hit]) {
      if (seen.has(label)) continue;
      seen.add(label);
      if (!owners.has(label) || assign(owners.get(label), seen)) {
        owners.set(label, hit);
        return true;
      }
    }
    return false;
  }
  for (let i = 0; i < Math.min(k, edges.length); i++) assign(i, new Set());
  return owners.size;
}

function finalHits(run) {
  const sources = new Map(run.candidates.map(c => [c.id, c]));
  return run.final.map(h => {
    const { assetId, sourceRevision } = sources.get(h.candidateId);
    return { ...h, assetId, sourceRevision };
  });
}

function direction(hits, pool, labels, opposite, eligible) {
  let forward = false;
  let backward = false;
  const ambiguousPoolIds = [];
  for (const c of pool) {
    const a = labels.some(l => contains(c, l));
    const b = opposite.some(l => contains(c, l));
    if (a && b) ambiguousPoolIds.push(c.id);
    else if (a) forward = true;
    else if (b) backward = true;
  }
  const correct = hits.findIndex(h => eligible(h) && labels.some(l => tiou(h, l) >= 0.5));
  // Opposite motion need not satisfy the requested conditions: it is a distractor.
  const reverse = hits.findIndex(h => opposite.some(l => tiou(h, l) >= 0.5));
  const wins = correct >= 0 && (reverse < 0 || hits[correct].rank < hits[reverse].rank);
  return {
    directionSuccess: wins && correct < 5,
    reverseMissing: reverse < 0,
    ambiguousPoolIds,
    bothInPool: forward && backward,
    wins,
  };
}

export function scoreQuery(query, run, opposite) {
  const { id, category, labels, required } = query;
  const detail = { id, category, status: run.status, labels: labels.length };
  if (run.warm) detail.warmStatuses = run.warm.map(t => t.reason ? t.status + '-' + t.reason : t.status);
  if (opposite) Object.assign(detail, { variant: query.variant, pairId: query.pairId });
  if (query.positive) detail.precisionCeiling = Math.min(5, labels.length) / 5;
  if (!run.final) return { ...detail, elapsedMs: run.elapsedMs };
  if (run.reason) detail.reason = run.reason;
  if (!query.positive) return { ...detail, falsePositive: run.final.length > 0 };

  for (const k of [5, 20, 50]) {
    const top = run.candidates.slice(0, k);
    detail['candidateHit' + k] = top.some(c => labels.some(l => contains(c, l)));
    detail['windowHit' + k] = top.some(c => labels.some(l => overlap(c, l) > 0));
  }
  const hits = finalHits(run);
  const eligible = h => required.every(condition => h.conditions.includes(condition));
  if (opposite) {
    const members = new Set(run.poolCandidateIds);
    const pool = run.candidates.filter(c => members.has(c.id));
    Object.assign(detail, direction(hits, pool, labels, opposite, eligible));
  }
  // Duplicates consume their original slots without earning a second match.
  const seen = new Set();
  const edges = hits.slice(0, 20).map(h => {
    const key = intervalKey(h);
    if (seen.has(key) || !eligible(h)) return [];
    seen.add(key);
    return labels.filter(l => tiou(h, l) >= 0.5);
  });
  detail.matches5 = matchCount(edges, 5);
  detail.matches20 = matchCount(edges, 20);
  detail.hit5 = detail.matches5 > 0;
  detail.hit20 = detail.matches20 > 0;

  const top = hits.slice(0, 5).filter(eligible);
  const short = labels.filter(l => length(l) <= 2000);
  detail.shortLabels = short.length;
  detail.coveredShort = short.filter(l => top.some(h => overlap(h, l) >= length(l) / 2)).length;
  detail.bestOverlap = 0;
  detail.bestOverlapAll = 0;
  for (const [index, h] of hits.entries()) {
    if (!eligible(h)) continue;
    for (const label of labels) {
      const value = tiou(h, label);
      if (index < 5) detail.bestOverlap = Math.max(detail.bestOverlap, value);
      detail.bestOverlapAll = Math.max(detail.bestOverlapAll, value);
    }
  }
  detail.bestTiou = detail.hit5 ? detail.bestOverlap : 0;
  return detail;
}
