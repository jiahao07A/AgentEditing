// Local only. Each label/hit is [assetId, startSeconds, endSeconds].
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const rows = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const positives = rows.filter(r => r.labels.length);
const negatives = rows.filter(r => !r.labels.length);
assert(positives.length && negatives.length, 'Include both matched and no-match queries');
const modes = rows.some(row => row.C || row.D) ? ['A', 'B', 'C', 'D'] : ['A', 'B'];
for (const mode of modes) {
  assert(rows.every(row => row[mode]?.hits && row[mode]?.warmMs), 'Incomplete comparison group ' + mode);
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
  assert(times.length && times.every(t => Number.isFinite(t) && t >= 0));
  const percentile = p => times[Math.ceil(times.length * p) - 1];
  console.log(mode, {
    matchedQueries: positives.length, negativeQueries: negatives.length,
    precision5: counts.flatMap(c => c.slice(0, 5)).filter(Boolean).length / (5 * counts.length),
    hit5: hit(5), hit20: hit(20),
    falsePositiveRate: negatives.filter(r => r[mode].hits.length).length / negatives.length,
    warmP50: percentile(0.5), warmP95: percentile(0.95),
  });
}
