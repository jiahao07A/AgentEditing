// This module never accepts labels. Only geometry and merging vary within a preset.
import assert from 'node:assert/strict';
import { key, ms, stages, filterStages, tiou } from '../trace.mjs';
import { interval } from '../coverage.mjs';

export const policies = ['production', 'independent',
  ...[1,2,4,8].flatMap(seconds => ['shift','clip'].map(edge => edge + seconds))];
export const controls = ['actual-merged', 'actual-independent'];
export const calibrationPolicies = [...policies, ...controls];

export function locate(hit, durationMs, sampleMs, policy) {
  const left = ms(hit.sceneStart ?? 0);
  const right = Math.min(durationMs, ms(hit.sceneEnd ?? durationMs/1000));
  assert(left <= sampleMs && sampleMs < right, 'Actual frame outside shot');
  let start, end;
  if (policy === 'independent' || policy === 'production') {
    start = Math.max(left, ms(hit.start));
    end = Math.min(right, ms(hit.end));
  } else {
    const [,edge,size] = /^(shift|clip)(1|2|4|8)$/.exec(controls.includes(policy) ? 'shift4' : policy);
    const width = Number(size)*1000;
    const centered = sampleMs - width/2;
    start = Math.max(left, edge === 'shift' ? Math.min(centered, right-width) : centered);
    end = Math.min(right, (edge === 'shift' ? start : centered)+width);
  }
  assert(left <= start && start <= sampleMs && sampleMs < end && end <= right, 'Invalid window');
  return {...hit, start:start/1000, end:end/1000};
}

export function suppress(hits) {
  const shots = new Map();
  return hits.filter(hit => {
    const id = JSON.stringify([hit.assetId,hit.sourceRevision,hit.sceneId]);
    if (!shots.has(id)) shots.set(id, []);
    const previous = shots.get(id);
    const span = interval(hit);
    if (previous.some(kept => tiou(kept,span) >= .3)) return false;
    previous.push(span);
    return true;
  });
}

export function windowsFor(input, policy) {
  assert(calibrationPolicies.includes(policy));
  const duration = new Map(input.assets.map(a => [a.id,a.durationMs]));
  const raw = input.raw.map(r => ({ ...r,
    window:locate(r.window,duration.get(r.hit.assetId),input.sampleMs(r.hit),policy) }));
  return {...input,raw};
}

export function select(input, config, policy, diagnostic=false) {
  // Reuse the production filters. Only the post-filter action changes.
  if (policy === 'production' || policy === 'actual-merged') return stages(input,config,diagnostic);
  const base = filterStages(input,config,diagnostic);
  const merged = policy === 'independent' || policy === 'actual-independent'
    ? base.relative : suppress(base.relative);
  return {...base,merged,final:merged.slice(0,diagnostic ? 50 : config.resultLimit)
    .map((h,i)=>({...h,rank:i+1}))};
}

export function rawOrder(input) {
  return input.raw.map(({hit}) => [key(hit),input.sampleMs(hit), hit.score]);
}
