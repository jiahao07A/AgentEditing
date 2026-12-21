import assert from 'node:assert/strict';
import { rankSemanticMatches } from '../vectorSearch.ts';
import { segmentWindow, mergeSegmentWindows, scopedAssets, visualSegments } from '../segmentQuery.ts';
import { sourceRevisionOf } from '../../../editor/mediaSourceRevision.ts';

export const ms = (seconds) => Math.round(seconds * 1000);
export const key = (r) => JSON.stringify([r.assetId, r.sourceRevision, r.sampleTime]);
const ranks = (rows) => new Map(rows.map((x, i) => [key(x), i + 1]));
export const atSource = (a, b) => a.assetId === b.assetId && a.sourceRevision === b.sourceRevision;
export const atPoint = (p, l) => atSource(p, l) && l.startMs <= p.sampleMs && p.sampleMs < l.endMs;
export const overlap = (p, l) =>
  atSource(p, l) ? Math.max(0, Math.min(p.endMs, l.endMs) - Math.max(p.startMs, l.startMs)) : 0;
export function tiou(p, l) {
  const common = overlap(p, l);
  return common / (p.endMs - p.startMs + l.endMs - l.startMs - common);
}

export function prepareRanking(
  project,
  records,
  vector,
  filters = { mode: 'visual', range: 'project' },
  scope = {},
) {
  const assets = scopedAssets(
    project.assets,
    { fps: project.fps, folders: [], usedAssetIds: new Set(), ...scope },
    filters,
  );
  const selected = new Map(assets.map((a) => [a.id, a]));
  const rejected = [];
  const fresh = records.filter((r) => {
    const a = selected.get(r.assetId);
    const reason = !a ? 'outside-scope' : sourceRevisionOf(a) !== r.sourceRevision ? 'stale-source' : null;
    if (reason) rejected.push({ id: key(r), reason });
    return !reason;
  });
  const ranked = rankSemanticMatches(fresh, vector, undefined, true);
  const times = new Map(fresh.map((r) => [key(r), r.observedMs]));
  const sampleMs = (h) => times.get(key(h)) ?? ms(h.sampleTime); // synthetic cases have no decoder
  const raw = ranked.map((hit, i) => {
    const a = selected.get(hit.assetId);
    const duration = a.durationInFrames / project.fps;
    const inBounds = hit.sampleTime >= 0 && hit.sampleTime < duration;
    const window = inBounds ? segmentWindow(hit, duration, filters.minSeconds ?? 0) : undefined;
    return {
      hit,
      window,
      rawRank: i + 1,
      invalid: !inBounds ? 'outside-duration' : !window ? 'scene-or-length' : null,
    };
  });
  return { assets, records, vector, raw, rejected, project, filters, sampleMs };
}

// The production seek builds the window. A decoded frame outside that
// window cannot be represented as a valid segment-v2 candidate. Preserve
// the measurement and fail the run explicitly instead of moving the point.
export function frameExceptions(input) {
  return input.raw.flatMap(({ hit, window, rawRank, invalid }) => {
    const sampleMs = input.sampleMs(hit);
    const startMs = window ? ms(window.start) : null,
      endMs = window ? ms(window.end) : null;
    if (window && startMs <= sampleMs && sampleMs < endMs) return [];
    return [
      {
        assetId: hit.assetId,
        sourceRevision: hit.sourceRevision,
        rawRank,
        requestedMs: ms(hit.sampleTime),
        sampleMs,
        startMs,
        endMs,
        reason: invalid ?? 'decoded-frame-outside-window',
      },
    ];
  });
}

// Score filtering happens before merging. Keep raw ranks even for collapsed
// windows. Only the final display and diagnostic export have limits.
export function filterStages(input, config, diagnostic = false) {
  const { raw } = input;
  const absolute = raw.filter(
    (x) =>
      x.invalid !== 'outside-duration' &&
      (diagnostic || (x.hit.score > 0 && x.hit.score >= config.minimumScore)),
  );
  const hard = absolute.filter((x) => x.window).map((x) => x.window);
  const floor = diagnostic ? null : (hard[0]?.score ?? 0) * config.relativeFloor;
  const relative = hard.filter((x) => floor === null || x.score >= floor);
  return { absolute, hard, relative, floor };
}

export function stages(input, config, diagnostic = false) {
  const { absolute, hard, relative, floor } = filterStages(input, config, diagnostic);
  const merged = mergeSegmentWindows([...relative]);
  const final = merged.slice(0, diagnostic ? 50 : config.resultLimit).map((h, i) => ({ ...h, rank: i + 1 }));
  return { absolute, hard, relative, floor, merged, final };
}

export function assertProduction(input, config, result) {
  const { records, vector, assets, project, filters } = input;
  const actual = visualSegments(records, vector, assets, project.fps, filters.minSeconds, undefined, config);
  assert.deepEqual(actual, result.final, 'evaluation drifted from production');
}

export function trace(input, result) {
  const { absolute, hard, relative, merged, final, floor } = result;
  const positions = [absolute.map((x) => x.hit), hard, relative, merged, final].map(ranks);
  const rawRanks = ranks(input.raw.map((x) => x.hit));
  function point(h) {
    return {
      assetId: h.assetId,
      sourceRevision: h.sourceRevision,
      rawRank: rawRanks.get(key(h)),
      score: h.score,
      sampleMs: input.sampleMs(h),
      requestedMs: ms(h.sampleTime),
      sceneId: h.sceneId,
      sceneStartMs: h.sceneStart == null ? null : ms(h.sceneStart),
      sceneEndMs: h.sceneEnd == null ? null : ms(h.sceneEnd),
      startMs: h.start == null ? null : ms(h.start),
      endMs: h.end == null ? null : ms(h.end),
    };
  }
  const lineage = input.raw.map(({ hit, window, invalid }) => {
    const [absoluteRank, hardRank, relativeRank, mergedRank, displayRank] = positions.map(
      (m) => m.get(key(hit)) ?? null,
    );
    const reason =
      invalid === 'outside-duration'
        ? invalid
        : !absoluteRank
          ? 'absolute'
          : (invalid ?? (!relativeRank ? 'relative' : !mergedRank ? 'merged' : !displayRank ? 'limit' : null));
    const into =
      reason === 'merged'
        ? merged.find(
            (m) =>
              atSource(m, hit) && m.sceneId === hit.sceneId && m.start <= window.start && m.end >= window.end,
          )
        : null;
    if (reason === 'merged') assert(into);
    return {
      ...point(window ?? hit),
      absoluteRank,
      hardRank,
      relativeRank,
      mergedRank,
      displayRank,
      reason,
      mergedIntoRawRank: into ? rawRanks.get(key(into)) : null,
    };
  });
  const top50 = {};
  for (const [stage, rows] of Object.entries({
    raw: lineage,
    absolute: absolute.map((x) => point(x.window ?? x.hit)),
    hard: hard.map(point),
    relative: relative.map(point),
    merged: merged.map(point),
    display: final.map(point),
  })) {
    top50[stage] = { available: rows.length, items: rows.slice(0, 50).map((x, i) => ({ ...x, rank: i + 1 })) };
  }
  return { floor, top50, lineage, rejected: input.rejected };
}
