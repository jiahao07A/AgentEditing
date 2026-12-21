// Read only the eight published segment-v2 inputs. No models, media or user database.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { version } from '../experiment.mjs';
import { digest } from '../integrity.mjs';
import { evaluate } from '../report.mjs';
import { scoreQuery } from '../segments.mjs';

const [root, option, ...extra] = process.argv.slice(2);
assert(root && !extra.length && (!option || option === '--verify'),
  'compare.mjs <隔离评测根目录> [--verify]');

// Each row binds calibration then acceptance. Keep both F representations distinct.
const inputs = [
  ['ABCD', 'issue-9-v2/run3/{split}-report/calibrated-payload.json',
    '9723db0bf48db116eb3407f3e29f670f43f13456a261fef51f17336c12d71e60',
    '019fb9c9976b181362957755b294bebf0ea732ddc9184eadcd5eca3726327b06'],
  ['F', 'issue-12-v4/{split}-report/{split}-8000-0.5-video-protocol.json',
    'd456c55d0ef402274008d749c0ea3c7d751cf86a9fc078e0a23b63b9e449783f',
    'd6baf4360a52a93f6f89fe62024120d20ba1d102f6e6a432e9a075da0afdb23f'],
  ['同帧', 'issue-12-v4/{split}-report/{split}-8000-0.5-static-protocol.json',
    '429d46964344959e06e42b20bbb5a5001367957f50819e06d5d7111c9056cbc8',
    '8ed849c00398317689ec2eb0bf0d422adf24e6959ef2b6460cf0b2cca7391e89'],
  ['#16', 'issue-16-v2/{split}-report/{split}-fine-clip8-protocol.json',
    '85bf68cfe25776a1442387f461834885867bb798fa991d780a98d0ea1fd6e917',
    '51994b569118138ad95c9be05fd0b659e13006e2ed0d849b112189dd5ef73336'],
];

function replay(split) {
  const groups = {};
  let questions;
  for (const [alias, pattern, cal, test] of inputs) {
    const bytes = readFileSync(join(root, pattern.replaceAll('{split}', split)));
    assert.equal(digest(bytes), split === 'calibration' ? cal : test, alias + ' 输入版本变化');
    const payload = JSON.parse(bytes.toString('utf8'));
    assert.equal(payload.split, split);
    assert.equal(payload.datasetVersion, version);
    const report = evaluate(payload);
    const keys = payload.queries.map(({ runs: _runs, ...key }) => key);
    questions ??= keys;
    assert.deepEqual(keys, questions, '同侧题目、标注、条件或顺序不一致');
    for (const key of Object.keys(payload.groups)) {
      const group = report.groups[key];
      assert.equal(group.all.valid, 40);
      assert.equal(group.all.warmFailureRate.denominator, 120);
      group.details.forEach((detail, i) => {
        const q = payload.queries[i];
        const run = q.runs[key];
        assert(run.final.length <= 24);
        if (!q.positive) return;
        // Find the first qualifying result with the same eligibility test as #7.
        const pos = run.final.findIndex(h => scoreQuery(q, { ...run, final: [h] }).hit5);
        detail.first = pos < 0 ? Infinity : pos + 1;
        assert.equal(detail.hit5, detail.first <= 5);
        assert.equal(detail.hit20, detail.first <= 20);
        assert.equal(detail.bestOverlapAll >= 0.5, detail.first <= 50);
      });
      groups[alias === 'ABCD' ? key : alias] = group;
    }
  }
  return groups;
}

const cal = replay('calibration');
const test = replay('acceptance');
const names = Object.keys(test);
const labels = { direction: '方向', multi: '组合', abstract: '抽象', ordinary: '普通', noMatch: '无匹配' };
const lines = [];
function table(title, headings, rows) {
  const line = row => '| ' + row.join(' | ') + ' |';
  lines.push('## ' + title, '', line(headings), line(headings.map(() => '---')));
  for (const row of rows) {
    assert.equal(row.length, headings.length);
    lines.push(line(row));
  }
  lines.push('');
}
const ratio = ({ numerator: x, denominator: n }) => n ? x + '/' + n : '—';
const count = (rows, fn) => rows.filter(fn).length;
const triple = (stats, prefix) => [5, 20, 50].map(k => stats[prefix + k].numerator).join('/');
const positiveRows = test.B.details.filter(d => d.category !== 'noMatch');

lines.push('# #14 冻结结果复算表', '',
  '[研究结论、口径与复算方法](README.md) · B 为静态基线，同帧为 F 的静态对照，第 16 号实验采用 1 秒采样。E、G 未运行，均无成绩。', '',
  '除首表的校准列外，均为验收组。命中三列的数字依次为前 5、20、50 的题数。原始点落入和窗口相交均未校验全部条件。最终片段要求同源同版本、必要条件齐备且 tIoU ≥ 0.5，实际列表最多 24 条。最终 @50 只数已有返回，不外推第 25–50 名。', '');
table('整体命中与定位', ['组', '校准最终片段@5 /34', '点 /34', '窗 /34', '最终片段 /34', 'P@5', '前五最佳 tIoU 中位数', '短段覆盖', '误报'],
  names.map(n => {
    const { all, details } = test[n];
    return [n, cal[n].all.hit5.numerator, triple(all, 'candidateHit'), triple(all, 'windowHit'),
      [all.hit5.numerator, all.hit20.numerator, count(details, d => d.first <= 50)].join('/'),
      ratio(all.precision5), all.bestTiou.median.toFixed(3), ratio(all.shortCoverage), ratio(all.falsePositiveRate)];
  }));

table('分组结果', ['类别', '组', '题数', '点', '窗', '最终片段', 'P@5', 'tIoU 中位数', '误报', '失败', '回退'],
  Object.entries(labels).flatMap(([category, label]) => names.map(n => {
    const { byCategory, details } = test[n];
    const s = byCategory[category];
    const rows = details.filter(d => d.category === category);
    const hits = category === 'noMatch' ? ['—', '—', '—', '—', '—'] :
      [triple(s, 'candidateHit'), triple(s, 'windowHit'),
        [s.hit5.numerator, s.hit20.numerator, count(rows, d => d.first <= 50)].join('/'),
        ratio(s.precision5), s.bestTiou.median.toFixed(3)];
    return [label, n, s.queries, ...hits, ratio(s.falsePositiveRate), ratio(s.failureRate), ratio(s.fallbackRate)];
  })));

table('方向与运行状态', ['组', '方向胜出', '反向未返回 /12', '双向均入池胜率', '热失败', '热回退'],
  names.map(n => {
    const s = test[n].all;
    return [n, ratio(s.directionRate), s.reverseMissing, ratio(s.pairedWinRate),
      ratio(s.warmFailureRate), ratio(s.warmFallbackRate)];
  }));
lines.push('“—”表示无对应样本或不适用。双向入池按无歧义的独立采样点判定。反向未返回也可能同时缺少正确片段。', '');

function paired(a, b) {
  const rows = test[a].details.map((d, i) => [d, test[b].details[i]]);
  const positive = rows.filter(([d]) => d.category !== 'noMatch');
  const negative = rows.filter(([d]) => d.category === 'noMatch');
  const diff = (list, key) => list.map(([x, y]) => Number(x[key]) - Number(y[key]));
  const changes = xs => count(xs, v => v > 0) + '/' + count(xs, v => v < 0);
  const hit = diff(positive, 'hit5');
  const net = hit.reduce((s, x) => s + x, 0);
  const omit = x => (100 * (net - x) / (hit.length - 1)).toFixed(2);
  return [a + ' − ' + b, changes(hit), changes(diff(positive, 'hit20')),
    changes(diff(positive, 'matches5')), changes(diff(negative, 'falsePositive')),
    (100 * net / hit.length).toFixed(2), omit(Math.max(...hit)) + ' 至 ' + omit(Math.min(...hit))];
}
table('同题差值与敏感性', ['比较', '前五增/失', '前二十增/失', '前五匹配数增/减题', '误报增/减', '前五差 pp', '去掉任一正例后差值范围 pp'],
  [...names.filter(n => n !== 'B').map(n => paired(n, 'B')), paired('F', '同帧')]);
lines.push('差值为前者减后者。pp 为百分点。各项按题计数，误报增加是退化。逐一去掉 1 题的范围只衡量单题影响，不能用来估算新素材的命中率。', '');

const ceiling = positiveRows.reduce((s, d) => s + Math.min(5, d.labels), 0);
lines.push('下表每格为首个合格位置和前五一对一匹配数。“空”表示无合格片段。无匹配题单列是否误报。每题上限按 min(5, 正例数) / 5 计算，总上限 ' + ceiling + '/170。序号只用于表内横向比较。', '');
table('逐题对照', ['序号', '类别', '正例数', 'P@5 上限', ...names],
  test.B.details.map((d, i) => [i + 1, labels[d.category], d.labels, d.labels ? Math.min(5, d.labels) + '/5' : '—',
    ...names.map(n => {
      const r = test[n].details[i];
      if (!d.labels) return r.falsePositive ? '误报' : '正确空';
      return (Number.isFinite(r.first) ? r.first : '空') + ' / ' + r.matches5;
    })]));

// The frozen acceptance library contains 60 sources totaling 1,021,708 ms.
const sourceMs = 1_021_708;
const times = t => t.n ? [t.p50, t.p95].map(x => x.toFixed(2)).join('/') : '未测';
table('验收侧离线计时与资源', ['组', '冷 n', '冷 ms', '热 n', '热 ms', '精排 ms', '建库 s', '素材秒/秒', '峰值 GiB', '索引 MiB'],
  names.map(n => {
    const { all: s, config: c } = test[n];
    return [n, s.coldMs.n, times(s.coldMs), s.firstMs.n, times(s.firstMs), times(s.completeMs),
      (c.indexMs / 1000).toFixed(2), (sourceMs / c.indexMs).toFixed(2),
      (c.peakMemoryBytes / 2 ** 30).toFixed(2), (c.diskDeltaBytes / 2 ** 20).toFixed(3)];
  }));
lines.push('时间按最近秩 P50/P95。F 与同帧共享同一次测量，禁止相加。冷 n=1 的两个位置均为唯一观测。吞吐量以同一验收库 1,021.708 秒素材除以对应建库时间。峰值是协议记录的进程内存，详见研究报告。');
const report = lines.join('\n') + '\n';
if (option === '--verify') {
  const saved = readFileSync(new URL('./METRICS.md', import.meta.url), 'utf8');
  assert.equal(saved.replaceAll('\r\n', '\n'), report);
  console.log('PASS #14 · 8 份冻结输入，2 × 40 题，7 个配置，整份复算表一致');
} else {
  process.stdout.write(report);
}
