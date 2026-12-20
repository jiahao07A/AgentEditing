import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { prepareRanking, stages, trace, assertProduction, frameExceptions } from './trace.mjs';
import { metrics, protocolRun, interval, compileReview } from './coverage.mjs';
import { assertReview } from './review-version.mjs';
import { reportStage, childDir, observedPoint } from './integrity.mjs';
import { readAttempt } from './attempt.mjs';
import {
  openRun,
  validateIndex,
  groupPolicy,
  scoringIdentity,
  dataset,
  read,
  readLock,
  save as writeNew,
  sha,
  version,
} from './experiment.mjs';
import { evaluate } from './report.mjs';

const [input, output, split, attempt, option] = process.argv.slice(2);
assert(/^run\d+$/.test(attempt) && (option === undefined || option === '--verify'));
const verify = option === '--verify';
function save(file, value) {
  if (!verify) return writeNew(file, value);
  assert.equal(readFileSync(file, 'utf8'), JSON.stringify(value), 'Replay mismatch: ' + file);
}
const root = openRun(output, attempt);
const project = dataset(input, output, split);
const projectFile = join(output, split + '-project.json');
const reviewFile = join(output, 'window-review.json');
const reviewHash = sha(reviewFile);
assertReview(reviewHash);
const reviews = read(reviewFile);
assert.equal(reviews.version, version);
const timingFile = join(input, '../timing.private.json');
assert.equal(sha(timingFile), read(join(output, 'environment.json')).timingHash);
const timings = new Map(read(timingFile).map((t) => [t.assetId, t]));
const frozen = split === 'acceptance' ? readLock(root) : null;
const gold = read(join(input, 'rc01', split + '.private.json'));
if (frozen) assert.equal(frozen.reviewHash, reviewHash);
const { dir, publish } = reportStage(root, split, verify);
const evidenceById = new Map(
  gold.queries.map((q) => [
    q.id,
    compileReview(
      q,
      gold.evidence.filter((e) => e.queryId === q.id),
      reviews.splits[split].filter((r) => r.queryId === q.id),
    ),
  ]),
);
const vectorHashes = Object.fromEntries(
  [...'ABCD'].map((g) => [g, sha(join(childDir(root, split + '-' + g), 'vectors.json'))]),
);
const queryDir = childDir(root, split + '-queries');
const config = {},
  rows = {},
  quality = {},
  observations = {};
const ids = ['A', 'B', 'C', 'D'];
const ratios = (records, field) => records.filter((x) => x[field]).length;
const p95 = (times) => times.toSorted((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1];
for (const g of ids) {
  const source = childDir(root, split + '-' + g);
  const m = read(join(source, 'index.json'));
  const vectors = join(source, 'vectors.json');
  validateIndex(g, m, frozen);
  assert.equal(m.vectorHash, vectorHashes[g]);
  assert.equal(m.projectHash, sha(projectFile));
  assert.equal(m.version, version);
  assert.equal(m.group, g);
  assert.equal(m.split, split);
  assert.equal(m.config.enhanced, 'BD'.includes(g));
  assert.deepEqual(project.assets, read(projectFile).assets);
  assert.deepEqual(project.queries, read(projectFile).queries);
  const records = read(vectors);
  assert.equal(records.length, m.vectors);
  assert.deepEqual(
    m.shots.map((s) => s.id),
    project.assets.map((a) => a.id),
  );
  for (const shot of m.shots) {
    const t = timings.get(shot.id);
    assert.equal(shot.sourceFps, t.fps);
    assert.equal(shot.frames, t.pts.length);
    assert.equal(shot.planned, shot.points.length);
    for (const p of shot.points) {
      const actual = observedPoint(p.timestampUs, t.pts);
      assert.equal(actual.frameIndex, p.frameIndex);
      assert.equal(actual.actualMs, p.actualMs);
    }
    const points = shot.points.filter((p) => p.retained);
    const stored = records.filter((r) => r.assetId === shot.id);
    assert(points.length > 0 && points.length === stored.length);
    stored.forEach((r, i) => {
      assert.equal(r.observedMs, points[i].actualMs);
      assert(Math.abs(r.sampleTime - points[i].requested) < 0.00001);
    });
  }
  const groupRows = gold.queries.map((query, n) => {
    const pair = 'AB'.includes(g) ? 'AB' : 'CD';
    const response = readAttempt(childDir(queryDir, pair + '-' + n), {
      id: query.id,
      split,
      model: pair,
      version,
      attempt,
      vectors: Object.fromEntries([...pair].map((k) => [k, vectorHashes[k]])),
      project: sha(projectFile),
      lock: frozen ? sha(join(root, 'calibration-report/lock.json')) : null,
    });
    assert.equal(response.version, version);
    assert.equal(response.id, query.id);
    assert.equal(response.model, pair);
    assert.equal(response.split, split);
    const observation = response.results[g];
    assert.equal(observation.vectorHash, m.vectorHash);
    assert.equal(observation.warm.length, 3);
    const ranking = prepareRanking(project, records, response.vector);
    const exceptions = frameExceptions(ranking);
    if (exceptions.length) {
      if (!verify) save(join(dir, 'invalid-frames.json'), { group: g, split, exceptions });
      throw new Error(
        'Frame/window mismatch: original PTS preserved, run rejected (' + exceptions[0].reason + ')',
      );
    }
    assert.equal(ranking.raw.length, records.length);
    assert.equal(ranking.rejected.length, 0);
    const actual = { ...m.config, minimumScore: frozen?.thresholds[g] ?? 0 };
    const captured = stages(ranking, actual);
    assertProduction(ranking, actual, captured);
    assert.deepEqual(
      JSON.parse(JSON.stringify(captured.final)),
      observation.hits,
      'mismatch against first response',
    );
    const review = evidenceById.get(query.id);
    return {
      query,
      input: ranking,
      review,
      observation,
      version,
      open: stages(ranking, m.config, true),
      rss: response.peakMemoryBytes,
    };
  });
  rows[g] = groupRows;
  const warm = groupRows.flatMap((r) => r.observation.warm);
  config[g] = m.config;
  observations[g] = {
    policy: groupPolicy(g, m),
    contract: m.contract,
    shotCount: m.shots.length,
    planned: m.shots.reduce((s, t) => s + t.planned, 0),
    vectors: m.vectors,
    indexMs: m.indexMs,
    diskDeltaBytes: m.diskDeltaBytes,
    timings: m.timings,
    loadMs: m.loadMs,
    indexPeak: m.peakMemoryBytes,
    queryPeak: Math.max(...groupRows.map((r) => r.rss)),
    orderChanges: warm.filter((w) => !w.sameOrder).length,
    warmChanges: warm.filter((w) => !w.identical).length,
    hotP95: p95(warm.map((w) => w.firstMs)),
    coldP95: p95(groupRows.map((r) => r.observation.coldMs)),
    encodeP95: p95(warm.map((w) => w.encodeMs)),
  };
}

function sweep(g) {
  const positives = rows[g].filter((r) => r.query.positive);
  const curve = Array.from({ length: 101 }, (_, i) => {
    const cfg = { ...config[g], minimumScore: i / 100 };
    let hit = 0,
      fp = 0;
    for (const r of rows[g]) {
      const { final } = stages(r.input, cfg);
      if (!r.query.positive) fp += Number(final.length > 0);
      else
        hit += Number(
          final.slice(0, 5).some((h) => r.query.labels.some((l) => r.review.usable(interval(h), l))),
        );
    }
    return { minimumScore: i / 100, hit, fp };
  });
  const eligible = curve.filter((c) => (curve[0].hit - c.hit) / positives.length <= 0.05);
  const choice = eligible.sort((a, b) => a.fp - b.fp || a.minimumScore - b.minimumScore)[0];
  save(join(dir, g + '-curve.json'), curve);
  return choice;
}
const choices = frozen ? null : Object.fromEntries(ids.map((g) => [g, sweep(g)]));
const thresholds = frozen?.thresholds ?? Object.fromEntries(ids.map((g) => [g, choices[g].minimumScore]));
function evaluateMode(mode) {
  const params = {},
    groups = {},
    coverage = {},
    traces = {};
  for (const g of ids) {
    const m = observations[g];
    const cfg = { ...config[g], minimumScore: mode === 'calibrated' ? thresholds[g] : 0 };
    params[g] = cfg;
    groups[g] = {
      configId: [g, mode, cfg.minimumScore].join('-'),
      model: m.contract.modelId,
      revision: m.contract.revision,
      sampling: JSON.stringify(cfg),
      rerank: false,
      indexMs: m.indexMs,
      peakMemoryBytes: Math.max(m.indexPeak, m.queryPeak),
      diskDeltaBytes: m.diskDeltaBytes,
    };
    coverage[g] = [];
    traces[g] = [];
  }
  const queries = gold.queries.map(({ id, category, positive, required, labels, pairId, variant }, n) => {
    const runs = {};
    for (const g of ids) {
      const row = rows[g][n];
      const result = stages(row.input, params[g]);
      assertProduction(row.input, params[g], result);
      runs[g] = protocolRun(row, result, groups[g].configId);
      if (positive)
        coverage[g].push({ id, category, ...metrics(row.query, row.input, row.open, result, row.review) });
      const refs = result.final.map((h) => row.review.proof(interval(h)));
      traces[g].push({
        id,
        refs,
        production: trace(row.input, result),
        ...(mode === 'default' ? { noScoreFloors: trace(row.input, row.open) } : {}),
      });
    }
    return { id, category, positive, required, labels, ...(pairId ? { pairId, variant } : {}), runs };
  });
  const payload = {
    schemaVersion: 3,
    protocol: 'segment-v2',
    timeUnit: 'ms',
    datasetVersion: version,
    split,
    hardware: 'offline-dml-01',
    groups,
    queries,
  };
  const judged = evaluate(payload);
  for (const g of ids) {
    const { all } = judged.groups[g];
    const set = coverage[g];
    assert.equal(all.hit5.numerator, ratios(set, 'poolUsable5'));
    assert.equal(all.hit20.numerator, ratios(set, 'poolUsable20'));
    assert.equal(all.valid, 40);
    if (choices && mode === 'calibrated') {
      assert.equal(all.hit5.numerator, choices[g].hit);
      assert.equal(all.falsePositiveRate.numerator, choices[g].fp);
    }
  }
  for (const [name, value] of Object.entries({ payload, judged, coverage, traces }))
    save(join(dir, mode + '-' + name + '.json'), value);
  return { judged, coverage };
}
const defaults = evaluateMode('default');
const calibrated = evaluateMode('calibrated');
function summarize(rows) {
  const counts = {};
  for (const r of rows) counts[r.loss] = (counts[r.loss] ?? 0) + 1;
  const flags = Object.fromEntries(
    Object.keys(rows[0].flags).map((k) => [k, rows.filter((r) => r.flags[k]).length]),
  );
  const fields = Object.keys(rows[0]).filter((k) => /^(pool|open)/.test(k));
  return { n: rows.length, counts, flags, ...Object.fromEntries(fields.map((k) => [k, ratios(rows, k)])) };
}
for (const g of ids) {
  const all = calibrated.judged.groups[g].all;
  const baseline = defaults.judged.groups[g].all;
  const categories = {};
  for (const category of ['direction', 'multi', 'abstract', 'ordinary', 'all']) {
    const set = calibrated.coverage[g].filter((x) => category === 'all' || x.category === category);
    const rates = category === 'all' ? all : calibrated.judged.groups[g].byCategory[category];
    categories[category] = {
      ...summarize(set),
      sample: [5, 20, 50].map((k) => rates['candidateHit' + k].numerator),
      window: [5, 20, 50].map((k) => rates['windowHit' + k].numerator),
      p5: rates.precision5.value,
      short: rates.shortCoverage,
      tiouMedian: rates.bestTiou.median,
    };
  }
  quality[g] = {
    threshold: thresholds[g],
    categories,
    defaultLoss: summarize(defaults.coverage[g]),
    fp: [baseline.falsePositiveRate.numerator, all.falsePositiveRate.numerator],
    hits: [baseline.hit5.numerator, all.hit5.numerator],
    direction: all.directionRate,
    paired: all.pairedWinRate,
  };
  console.log(
    g,
    thresholds[g],
    quality[g].hits,
    quality[g].fp,
    categories.all.sample,
    categories.direction.poolUsable20,
    categories.multi.poolUsable20,
  );
}
for (const [id, review] of evidenceById) {
  if (review.pending.size) throw Error('Unreviewed cuts ' + id + ' ' + JSON.stringify([...review.pending]));
}
const b = observations.B,
  d = observations.D;
const core = ['direction', 'multi'];
const advantage = core.map((k) => quality.D.categories[k].poolUsable20 - quality.B.categories[k].poolUsable20);
const costOK = d.hotP95 <= 2 * b.hotP95 && d.indexMs <= 2 * b.indexMs;
const selected = advantage.every((x) => x >= 0) && advantage.some((x) => x > 0) && costOK ? 'D' : 'B';
const chosen = frozen?.chosen ?? selected;
const result = { version, split, thresholds, quality, observations, chosen, reviewHash, pending: 0 };
save(join(dir, 'summary.json'), result);
if (!frozen) {
  save(join(dir, 'lock.json'), {
    reviewHash,
    scoring: scoringIdentity(),
    policies: Object.fromEntries(ids.map((g) => [g, observations[g].policy])),
    version,
    thresholds,
    chosen,
    advantage,
    costOK,
    calibrationHash: sha(join(dir, 'summary.json')),
    attempt,
    rule: 'min FP under 5pp Hit@5 budget; D must Pareto-improve core usable@20 with <=2x build and hot P95',
  });
}
publish();
console.log('Fixed E source', chosen);
