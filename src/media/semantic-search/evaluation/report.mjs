import { categories, groups, inspect } from './input.mjs';
import { scoreQuery } from './segments.mjs';

const missing = '未测';
const ratio = (numerator, denominator) => ({
  numerator, denominator, value: denominator ? numerator / denominator : missing,
});

const sum = (rows, key) => rows.reduce((s, row) => s + Number(row[key]), 0);

function distribution(values) {
  const n = values.length;
  if (!n) return { n, p50: missing, p95: missing, median: missing };
  values.sort((a, b) => a - b);
  const rank = p => values[Math.ceil(p * n) - 1];
  const p50 = rank(0.5);
  const median = n % 2 ? p50 : p50 + (values[n / 2] - p50) / 2;
  return { n, p50, p95: rank(0.95), median };
}

function summarize(rows) {
  if (!rows.length) return missing;
  const usable = rows.filter(row => row.run.final).map(row => row.detail);
  const negatives = usable.filter(d => d.category === 'noMatch');
  const positives = usable.filter(d => d.category !== 'noMatch');
  const directions = positives.filter(d => d.category === 'direction');
  const paired = directions.filter(d => d.bothInPool);
  const runs = rows.map(row => row.run);
  const warm = runs.flatMap(run => run.warm ?? []);
  // A question counts once even if multiple warm attempts fail. Repeats never
  // contribute extra relevance observations or replace the primary response.
  const affected = predicate => runs.filter(r => predicate(r) || r.warm?.some(predicate)).length;
  const failed = r => r.status !== 'ok';
  const fallback = r => r.status === 'fallback';
  const error = r => (r.reason ?? r.status) === 'error';
  const timeout = r => (r.reason ?? r.status) === 'timeout';
  const summary = {
    queries: rows.length,
    valid: usable.length,
    errors: affected(error),
    timeouts: affected(timeout),
    failureRate: ratio(affected(failed), rows.length),
    fallbackRate: ratio(affected(fallback), rows.length),
    warmErrors: warm.filter(error).length,
    warmTimeouts: warm.filter(timeout).length,
    warmFailureRate: ratio(warm.filter(failed).length, warm.length),
    warmFallbackRate: ratio(warm.filter(fallback).length, warm.length),
    coldMs: distribution(runs.filter(r => r.final && r.coldMs !== null).map(r => r.coldMs)),
    firstMs: distribution(warm.filter(t => t.firstMs !== undefined).map(t => t.firstMs)),
    completeMs: distribution(warm.filter(t => t.completeMs !== undefined).map(t => t.completeMs)),
    bestTiou: distribution(positives.map(d => d.bestTiou)),
    falsePositiveRate: ratio(sum(negatives, 'falsePositive'), negatives.length),
    precision5: ratio(sum(positives, 'matches5'), 5 * positives.length),
    shortCoverage: ratio(sum(positives, 'coveredShort'), sum(positives, 'shortLabels')),
    directionRate: ratio(sum(directions, 'directionSuccess'), directions.length),
    pairedWinRate: ratio(sum(paired, 'wins'), paired.length),
    reverseMissing: sum(directions, 'reverseMissing'),
  };
  for (const key of ['candidateHit5', 'candidateHit20', 'candidateHit50',
    'windowHit5', 'windowHit20', 'windowHit50', 'hit5', 'hit20']) {
    summary[key] = ratio(sum(positives, key), positives.length);
  }
  return summary;
}

export function evaluate(input, selection) {
  const { selected, opposites } = inspect(input, selection);
  const result = {};
  for (const g of groups) {
    if (!selected.includes(g)) {
      result[g] = missing;
      continue;
    }
    const rows = input.queries.map(q => ({
      run: q.runs[g], detail: scoreQuery(q, q.runs[g], opposites.get(q.id)),
    }));
    const real = rows.filter(row => row.detail.variant !== 'reversed');
    result[g] = {
      config: input.groups[g], all: summarize(real),
      reversed: summarize(rows.filter(row => row.detail.variant === 'reversed')),
      byCategory: Object.fromEntries(categories.map(c => [c, summarize(real.filter(r => r.detail.category === c))])),
      details: rows.map(r => r.detail),
    };
  }
  const { schemaVersion, protocol, timeUnit, datasetVersion, split, hardware } = input;
  return { schemaVersion, protocol, timeUnit, datasetVersion, split, hardware, groups: result };
}
