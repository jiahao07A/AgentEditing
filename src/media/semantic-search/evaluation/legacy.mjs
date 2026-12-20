// Historical seconds-based overlap logic. Keep console output compatible.
import assert from 'node:assert/strict';

function seconds(interval) {
  return Array.isArray(interval) && interval.length === 3 && Number.isFinite(interval[1])
    && Number.isFinite(interval[2]) && interval[1] >= 0 && interval[1] < interval[2];
}

export function reproduceLegacy(rows) {
  assert(rows.every(row => row && Array.isArray(row.labels) && row.labels.every(seconds)
    && !['schemaVersion', 'protocol', 'runs', 'E', 'F', 'G'].some(key => key in row)
    && (row.timeUnit === undefined || row.timeUnit === 's')), 'Expected legacy seconds-based rows');
  console.error('legacy: 旧版秒制、区间相交计分，仅供历史复算。');
  const positives = rows.filter(r => r.labels.length);
  const negatives = rows.filter(r => !r.labels.length);
  assert(positives.length && negatives.length, 'Include both matched and no-match queries');
  const modes = rows.some(row => row.C || row.D) ? ['A', 'B', 'C', 'D'] : ['A', 'B'];
  for (const mode of modes) {
    assert(rows.every(row => Array.isArray(row[mode]?.hits) && row[mode].hits.every(seconds)
      && Array.isArray(row[mode].warmMs)
      && row[mode].warmMs.every(t => Number.isFinite(t) && t >= 0)), 'Incomplete comparison group ' + mode);
    assert(rows.some(row => row[mode].warmMs.length > 0), 'No timings for group ' + mode);
  }
  for (const mode of modes) {
    const counts = positives.map(row => {
      const seen = new Set();
      return row[mode].hits.slice(0, 20).map(([id, start, end]) => {
        const i = row.labels.findIndex(([asset, from, to], index) =>
          !seen.has(index) && asset === id && start < to && end > from);
        if (i < 0) return false;
        seen.add(i);
        return true;
      });
    });
    const hit = n => counts.filter(c => c.slice(0, n).some(Boolean)).length / counts.length;
    const times = rows.flatMap(row => row[mode].warmMs).sort((a, b) => a - b);
    const percentile = p => times[Math.ceil(times.length * p) - 1];
    console.log(mode, {
      matchedQueries: positives.length, negativeQueries: negatives.length,
      precision5: counts.flatMap(c => c.slice(0, 5)).filter(Boolean).length / (5 * counts.length),
      hit5: hit(5), hit20: hit(20),
      falsePositiveRate: negatives.filter(r => r[mode].hits.length).length / negatives.length,
      warmP50: percentile(0.5), warmP95: percentile(0.95),
    });
  }
}
