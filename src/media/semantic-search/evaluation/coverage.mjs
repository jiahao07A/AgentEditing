import assert from 'node:assert/strict';
import { intervalKey } from './input.mjs';
import { atPoint, key, ms, overlap, tiou } from './trace.mjs';

export function interval(h) {
  return { assetId: h.assetId, sourceRevision: h.sourceRevision, startMs: ms(h.start), endMs: ms(h.end) };
}
const any = (list, labels, test) => list.some((p) => labels.some((l) => test(p, l)));
// A positive for one interval does not certify a different cut, even at
// high tIoU. All methods share the same adjudication for the same source span.
export function compileReview(query, evidence, decisions = []) {
  const table = new Map();
  for (const e of evidence) {
    assert.equal(e.queryId, query.id);
    const k = intervalKey(e);
    assert(!table.has(k), 'Duplicate reference evidence');
    table.set(k, {
      status: e.role === 'hit' ? 'verified' : 'excluded',
      conditions: e.conditions,
      refs: [e.key],
    });
  }
  const seen = new Set();
  for (const d of decisions) {
    const k = intervalKey(d);
    assert(!seen.has(k), 'Duplicate interval review');
    seen.add(k);
    assert(
      d.queryId === query.id &&
        Number.isSafeInteger(d.startMs) &&
        Number.isSafeInteger(d.endMs) &&
        d.startMs >= 0 &&
        d.startMs < d.endMs,
    );
    assert(['verified', 'excluded'].includes(d.decision) && d.reason?.trim());
    const refs = evidence.filter((e) => overlap(d, e) > 0);
    assert(
      refs.some((e) => e.role === 'hit'),
      'No intersecting reference positive',
    );
    assert.deepEqual(
      d.refs,
      refs.map((e) => e.key),
      'All overlapping evidence must be reviewed',
    );
    assert.deepEqual(d.conditions, d.decision === 'verified' ? query.required : []);
    if (table.has(k)) assert.deepEqual(table.get(k).conditions, d.conditions, 'Exact evidence conflict');
    table.set(k, { status: d.decision, conditions: d.conditions, refs: d.refs, reason: d.reason });
  }
  const pending = new Set();
  function proof(span) {
    const k = intervalKey(span);
    const reviewed = table.get(k);
    if (reviewed) return reviewed;
    if (query.labels.some((l) => overlap(span, l) > 0)) {
      pending.add(k);
      return { status: 'pending', conditions: [], refs: [] };
    }
    return { status: 'outside-positive-reference', conditions: [], refs: [] };
  }
  const eligible = (span) => {
    const e = proof(span);
    return e.status === 'verified' && query.required.every((c) => e.conditions.includes(c));
  };
  const usable = (span, label) => tiou(span, label) >= 0.5 && eligible(span);
  return { proof, usable, pending };
}

export function metrics(query, input, open, result, review) {
  const { usable } = review;
  const labels = query.labels;
  const raw = input.raw.map((x) => ({
    assetId: x.hit.assetId,
    sourceRevision: x.hit.sourceRevision,
    sampleMs: input.sampleMs(x.hit),
  }));
  const windows = (rows) => rows.map((h) => ({ ...interval(h), sampleMs: input.sampleMs(h) }));
  const merged = windows(result.merged);
  const stages = {};
  for (const [name, rows] of Object.entries({ pool: merged, open: windows(open.merged) })) {
    for (const n of [5, 15, 20, 50]) {
      const top = rows.slice(0, n);
      stages[name + 'Point' + n] = any(top, labels, atPoint);
      stages[name + 'Window' + n] = any(top, labels, overlap);
      stages[name + 'Usable' + n] = any(top, labels, usable);
    }
  }
  const available = windows(open.hard);
  for (const span of [...available, ...windows(open.merged), ...merged]) review.proof(span);
  const survived = windows(result.relative);
  const first = raw.findIndex((r) => labels.some((l) => atPoint(r, l)));
  const rank = first < 0 ? null : first + 1;
  const bestRank = merged.findIndex((h) => labels.some((l) => usable(h, l)));
  const hasWindow = any(available, labels, usable);
  const beforeMerge = any(survived, labels, usable);
  const openMerged = any(windows(open.merged), labels, usable);
  // Separate independent failure flags from the mutually exclusive first loss.
  const flags = {
    unsampled: rank === null,
    outside50: rank !== null && rank > 50,
    filtered: any(available, labels, atPoint) && !any(survived, labels, atPoint),
    windowMismatch: !hasWindow,
    filteredUsable: (hasWindow && !beforeMerge) || (openMerged && bestRank < 0),
    lostInMerge: beforeMerge && bestRank < 0,
    after20: bestRank >= 20,
    after5: bestRank >= 5 && bestRank < 20,
  };
  // A point can miss a label while its surrounding window still qualifies.
  // Conversely, a filtered point does not prove an effective clip was lost.
  let loss;
  if (bestRank >= 0) loss = bestRank < 5 ? 'top5' : bestRank < 20 ? 'rank6-20' : 'after20';
  else if (flags.lostInMerge) loss = 'merged';
  else if (flags.filteredUsable) loss = 'filtered';
  else loss = 'window';
  return { firstSampleRank: rank, firstUsableRank: bestRank < 0 ? null : bestRank + 1, loss, flags, ...stages };
}

export function protocolRun(row, result, configId) {
  const { input, observation, version, review } = row;
  const ids = new Map();
  const candidates = input.raw.map(({ hit, window, rawRank }) => {
    if (!window) throw Error('Invalid raw time or scene boundary in measured index');
    const id = 'f' + rawRank;
    ids.set(key(hit), id);
    return { id, ...interval(window), sampleMs: input.sampleMs(hit), rawRank, rawScore: hit.score };
  });
  const final = result.final.map((h) => {
    const span = interval(h);
    const proof = review.proof(span);
    return {
      candidateId: ids.get(key(h)),
      startMs: span.startMs,
      endMs: span.endMs,
      rank: h.rank,
      score: h.score,
      conditions: proof.conditions,
    };
  });
  return {
    status: observation.status,
    datasetVersion: version,
    configId,
    coldMs: observation.coldMs,
    warm: observation.warm.map(({ status, firstMs }) => ({ status, firstMs })),
    candidates,
    final,
    poolCandidateIds: result.merged.slice(0, 20).map((h) => ids.get(key(h))),
  };
}
