// Offline verification and a human-readable summary. Does not run any models.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { childDir, publishFile } from './integrity.mjs';
import { openRun, read, readLock, sha, version } from './experiment.mjs';
import { evaluate } from './report.mjs';
import { atPoint } from './trace.mjs';

const [output, attempt, option] = process.argv.slice(2);
const root = openRun(output, attempt);
assert(option === undefined || option === '--verify');
const lock = readLock(root);
const marker = read(join(output, 'environment.json'));
// Verify saved observations, not just the internal consistency of the derived tables.
for (const split of ['calibration', 'acceptance']) {
  execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(new URL('./analyze.mjs', import.meta.url)),
      marker.input,
      output,
      split,
      attempt,
      '--verify',
    ],
    { windowsHide: true, stdio: 'inherit' },
  );
}
const out = [];
const add = (...s) => out.push(...s, '');
const pc = (v) => (typeof v === 'number' ? (100 * v).toFixed(1) + '%' : '未测');
const rate = (r) => (r.denominator ? r.numerator + '/' + r.denominator : '无样本');
const fmt = (v, places = 1) => v.toFixed(places);
const groups = [...'ABCD'];
const table = (header, rows) =>
  add(
    '| ' + header.join(' | ') + ' |',
    '|' + header.map(() => '---').join('|') + '|',
    ...rows.map((row) => '| ' + row.join(' | ') + ' |'),
  );
const categories = { direction: '方向', multi: '多条件', abstract: '抽象', ordinary: '普通', all: '正例合计' };
add(
  '# 语义检索 A–D 片段复测（同库纠错）',
  '验收结果已在前轮曝光，本轮不能证明对新数据的泛化。按实际解码帧 PTS 核查采样，按独立窗口复核表判定条件。校准与验收各 60 条视频、40 道题。每侧 34 道正例题和 6 道无匹配题。A/C 为原始采样，B/D 为增强采样。A/B 用 Base，C/D 用 Large。参考标注源自双 AI 独立复核及用户争议裁决。',
);
add(
  '固定工程对照为 **' +
    lock.chosen +
    '**。最低分按 A、B、C、D 依次为 ' +
    groups.map((g) => lock.thresholds[g]).join('、') +
    '。产品默认设置未改。',
);
for (const split of ['acceptance', 'calibration']) {
  const dir = childDir(root, split + '-report');
  const load = (name) => read(join(dir, name + '.json'));
  const summary = load('summary');
  const { observations: obs, quality } = summary;
  assert.equal(summary.version, version);
  assert.equal(summary.reviewHash, sha(join(output, 'window-review.json')));
  assert.equal(summary.reviewHash, lock.reviewHash);
  assert.equal(summary.pending, 0);
  assert.equal(summary.chosen, lock.chosen);
  assert.deepEqual(summary.thresholds, lock.thresholds);
  const calibrated = load('calibrated-judged').groups;
  const base = load('default-judged').groups;
  const both = {};
  for (const mode of ['calibrated', 'default']) {
    const payload = load(mode + '-payload');
    assert.deepEqual(evaluate(payload), load(mode + '-judged'));
    const traces = load(mode + '-traces');
    for (const g of groups) {
      const current = traces[g];
      assert.equal(current.length, 40);
      current.forEach(({ production, noScoreFloors, id }, i) => {
        const q = payload.queries[i];
        assert.equal(q.id, id);
        const run = q.runs[g];
        assert.equal(run.candidates.length, obs[g].vectors);
        for (const pipeline of [production, ...(mode === 'default' ? [noScoreFloors] : [])]) {
          assert.equal(pipeline.lineage.length, run.candidates.length);
          for (const stage of Object.values(pipeline.top50)) {
            assert.equal(stage.items.length, Math.min(stage.available, 50));
            for (const item of stage.items) {
              const c = run.candidates[item.rawRank - 1];
              assert.equal(item.sourceRevision, c.sourceRevision);
              assert.equal(item.score, c.rawScore);
              assert.equal(item.sampleMs, c.sampleMs);
            }
          }
        }
        const shown = production.top50.display.items;
        assert.equal(shown.length, run.final.length);
        assert.deepEqual(
          run.poolCandidateIds,
          production.top50.merged.items.slice(0, 20).map((x) => 'f' + x.rawRank),
        );
        for (const [j, h] of run.final.entries()) {
          assert.equal(h.candidateId, 'f' + shown[j].rawRank);
          assert.equal(h.startMs, shown[j].startMs);
          assert.equal(h.endMs, shown[j].endMs);
          assert.equal(h.score, shown[j].score);
        }
      });
    }
    both[mode] = traces;
  }
  add('## ' + (split === 'acceptance' ? '验收复测' : '校准') + '组');
  table(
    ['组别', '实际帧数', '请求与帧时刻不同', '最大差 ms', '热响应内容变化', '热顺序变化'],
    groups.map((g) => {
      const meta = read(join(root, split + '-' + g, 'index.json'));
      const points = meta.shots.flatMap((s) => s.points.filter((p) => p.retained));
      const deltas = points.map((p) => Math.abs(Math.round(p.requested * 1000) - p.actualMs));
      return [
        g,
        points.length,
        deltas.filter((d) => d > 0).length,
        Math.max(...deltas),
        obs[g].warmChanges,
        obs[g].orderChanges,
      ];
    }),
  );
  table(
    [
      '方案',
      '最低分',
      '默认前五',
      '校准前五',
      '校准前二十',
      'P@5',
      '方向胜出',
      '同池成对胜出',
      '短片覆盖',
      '误报（默认 → 校准）',
      '失败 / 回退',
    ],
    groups.map((g) => {
      const a = calibrated[g].all,
        b = base[g].all;
      return [
        g,
        lock.thresholds[g],
        rate(b.hit5),
        rate(a.hit5),
        rate(a.hit20),
        pc(a.precision5.value),
        rate(a.directionRate),
        rate(a.pairedWinRate),
        rate(a.shortCoverage),
        rate(b.falsePositiveRate) + ' → ' + rate(a.falsePositiveRate),
        a.failureRate.numerator + ' / ' + a.fallbackRate.numerator,
      ];
    }),
  );
  add(
    '以下按题计。原始点须落在标注区间，窗口只需与标注相交。入池后按代表采样点、窗口相交和有效片段分别统计。有效片段要求同源、条件有证据且时间交并比至少 0.5。前 50 仅指诊断或候选阶段，生产窗口默认最多显示 24 条。',
  );
  table(
    [
      '组别',
      '题数',
      '原始点 5/20/50',
      '原始窗口 5/20/50',
      '池内点 15/20',
      '池内相交 15/20',
      '池内有效 15/20',
      '去分数限制有效 5/20/50',
      '最终 5/20',
      'P@5',
      '最佳 tIoU 中位数',
    ],
    groups.flatMap((g) =>
      Object.entries(categories).map(([k, name]) => {
        const c = quality[g].categories[k],
          a = k === 'all' ? calibrated[g].all : calibrated[g].byCategory[k];
        return [
          g + ' ' + name,
          c.n,
          c.sample.join('/'),
          c.window.join('/'),
          c.poolPoint15 + '/' + c.poolPoint20,
          c.poolWindow15 + '/' + c.poolWindow20,
          c.poolUsable15 + '/' + c.poolUsable20,
          [c.openUsable5, c.openUsable20, c.openUsable50].join('/'),
          a.hit5.numerator + '/' + a.hit20.numerator,
          pc(c.p5),
          fmt(c.tiouMedian, 3),
        ];
      }),
    ),
  );
  add(
    '### 时间与开销',
    '同模型两组每题共享首次冷文本编码，分别计排名，各热跑三次。时间到检索函数返回，不含界面绘制。内存为 Node 进程峰值，未计 Edge、FFmpeg 或显存。磁盘按真实 SQLite 页数增量计算。',
  );
  table(
    [
      '组别',
      '向量',
      '建库秒',
      '场景秒',
      '采样及传输秒',
      '图片编码秒',
      '写入秒',
      '冷 P50/P95 ms',
      '热 P50/P95 ms',
      '建库/查询峰值 MiB',
      '索引 MiB',
    ],
    groups.map((g) => {
      const o = obs[g],
        a = calibrated[g].all,
        t = o.timings;
      const pair = (v) => fmt(v.p50) + '/' + fmt(v.p95);
      return [
        g,
        o.vectors,
        ...[o.indexMs, t.scan, t.sampling, t.embedding, t.writing].map((v) => fmt(v / 1000, 2)),
        pair(a.coldMs),
        pair(a.firstMs),
        fmt(o.indexPeak / 1048576) + '/' + fmt(o.queryPeak / 1048576),
        fmt(o.diskDeltaBytes / 1048576, 3),
      ];
    }),
  );
  add('### 同题变化', '差值均为前者减后者。新增和退化按有无前五有效命中配对计算。');
  table(
    [
      '比较',
      '前五新增/退化',
      '前五净增题',
      '前二十净增题',
      '原始点@50 净增题',
      '误报变化题',
      '建库差秒',
      '热 P95 差 ms',
      '峰值差 MiB',
      '索引差 MiB',
    ],
    ['BA', 'CA', 'DB', 'DC'].map(([i, j]) => {
      const a = calibrated[i],
        b = calibrated[j],
        x = obs[i],
        y = obs[j];
      const wins = (l, r) => l.details.filter((q, n) => q.hit5 && !r.details[n].hit5).length;
      return [
        i + '−' + j,
        wins(a, b) + '/' + wins(b, a),
        ...['hit5', 'hit20', 'candidateHit50', 'falsePositiveRate'].map(
          (k) => a.all[k].numerator - b.all[k].numerator,
        ),
        fmt((x.indexMs - y.indexMs) / 1000, 2),
        fmt(x.hotP95 - y.hotP95),
        fmt((x.indexPeak - y.indexPeak) / 1048576),
        fmt((x.diskDeltaBytes - y.diskDeltaBytes) / 1048576, 3),
      ];
    }),
  );
  add(
    '### 前五流失',
    '按有效窗口归因。先看合并后的实际名次，再看合并是否使原本可用的窗口失效，以及去掉门槛后是否有可用窗口。其余为时间或条件不合。采样点位置单独列出，不替代片段可用性。',
  );
  const reasons = {
    top5: '前五',
    'rank6-20': '第 6–20',
    after20: '20 名外',
    merged: '合并损失',
    filtered: '被筛除',
    window: '窗口或条件不合',
  };
  table(
    ['组别', ...Object.values(reasons)],
    groups.map((g) => [g, ...Object.keys(reasons).map((k) => quality[g].categories.all.counts[k] ?? 0)]),
  );
  const source = lock.chosen;
  table(
    ['组别', '未采到正例', '采到但原始排名在 50 外', '可用窗口遭分数筛除', '合并损失'],
    groups.map((g) => {
      const f = quality[g].categories.all.flags;
      return [g, f.unsampled, f.outside50, f.filteredUsable, f.lostInMerge];
    }),
  );
  add('点位、筛除与合并标志可重叠，不能直接相加。');
  const detail = load('calibrated-coverage')[source];
  const queries = load('calibrated-payload').queries;
  const results = both.calibrated[source];
  add(
    '### 工程对照 ' + source + ' 的逐题复核',
    '表中不显示原句，源文件和视频证据仅存本地。点排名和有效片段名次为完整列表中的首次命中，空位表示未出现。',
  );
  table(
    [
      '题号',
      '类别',
      '标注数',
      '前 15/20 实际入围数',
      '采样命中排名',
      '有效片段名次',
      '前五归因',
      '最终显示条数',
    ],
    queries.map((q, i) => {
      const r = detail.find((x) => x.id === q.id),
        run = q.runs[source];
      const pool = run.poolCandidateIds.length;
      const candidates = results[i].production.lineage;
      const sample = candidates.find((c) => q.labels.some((l) => atPoint(c, l)));
      if (q.positive) assert.equal(sample?.rawRank ?? null, r.firstSampleRank);
      return [
        q.id,
        categories[q.category] ?? '无匹配',
        q.labels.length,
        Math.min(pool, 15) + '/' + pool,
        r?.firstSampleRank ?? '—',
        r?.firstUsableRank ?? '—',
        r ? reasons[r.loss] : run.final.length ? '误报' : '正确空结果',
        run.final.length,
      ];
    }),
  );
  console.log(split, 'PASS raw → filters → merge → display, both policies, 160 queries each');
}
add(
  '## 复算依据',
  '窗口复核表摘要为 ' +
    lock.reviewHash +
    '。版本为 ' +
    version +
    '。校准锁定文件摘要为 ' +
    sha(join(root, 'calibration-report/lock.json')) +
    '。两个分组目录各含默认与校准的 #7 输入、判分、覆盖和逐阶段记录。校准阈值复算沿用首次观测，不把重放当作又一次模型测量。',
);
const report = join(root, 'report.md');
if (option === '--verify') assert.equal(readFileSync(report, 'utf8'), out.join('\n'));
else publishFile(report, out.join('\n'));
