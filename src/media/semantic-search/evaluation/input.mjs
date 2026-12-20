import Ajv from 'ajv';

export const groups = [...'ABCDEFG'];
export const categories = ['direction', 'multi', 'abstract', 'ordinary', 'noMatch'];
const id = { type: 'string', pattern: '\\S' };
const number = { type: 'number' };
const duration = { ...number, minimum: 0 };
const integer = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const list = (items, minItems = 0) => ({ type: 'array', items, minItems });
const strings = { ...list(id), uniqueItems: true };
const record = (properties, optional = []) => ({
  type: 'object', properties, additionalProperties: false,
  required: Object.keys(properties).filter(k => !optional.includes(k)),
});
const byGroup = schema => ({
  type: 'object', minProperties: 1, propertyNames: { enum: groups }, additionalProperties: schema,
});
const interval = { startMs: integer, endMs: integer };
const source = { assetId: id, sourceRevision: id, ...interval };
const candidate = record({ id, ...source, sampleMs: integer, rawRank: integer, rawScore: number });
const result = record({ candidateId: id, ...interval, rank: integer, score: number, conditions: strings });
const identity = { datasetVersion: id, configId: id };
const failure = { enum: ['error', 'timeout'] };
const byStatus = oneOf => ({ type: 'object', discriminator: { propertyName: 'status' }, oneOf });
const attempt = byStatus([
  record({ status: { const: 'ok' }, firstMs: duration, completeMs: duration }, ['completeMs']),
  record({ status: { const: 'fallback' }, reason: failure, firstMs: duration }),
  record({ status: failure, elapsedMs: duration }),
]);
const run = byStatus([
  record({
    ...identity, status: { enum: ['ok', 'fallback'] }, reason: failure,
    coldMs: { anyOf: [duration, { type: 'null' }] }, warm: list(attempt, 3),
    poolCandidateIds: strings, candidates: list(candidate), final: list(result),
  }, ['reason']),
  record({ ...identity, status: failure, elapsedMs: duration, warm: list(attempt) }, ['warm']),
]);
const query = record({
  id, category: { enum: categories }, positive: { type: 'boolean' }, required: strings,
  pairId: id, variant: { enum: ['real', 'reversed'] }, labels: list(record(source)), runs: byGroup(run),
}, ['pairId', 'variant']);
const validate = new Ajv({ strict: true, ownProperties: true, discriminator: true }).compile(record({
  schemaVersion: { const: 3 }, protocol: { const: 'segment-v2' }, timeUnit: { const: 'ms' },
  datasetVersion: id, split: { enum: ['calibration', 'acceptance'] }, hardware: id,
  groups: byGroup(record({
    configId: id, model: id, revision: id, sampling: id, rerank: { type: 'boolean' },
    indexMs: duration, peakMemoryBytes: integer, diskDeltaBytes: integer,
    coldScope: { const: 'shared-batch' },
  }, ['coldScope'])),
  queries: list(query, 1),
}));

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function unique(ids, path) {
  check(new Set(ids).size === ids.length, path + ' 重复 ID 或区间');
}

function validateRun(run, group, version, path) {
  check(run.configId === group.configId && run.datasetVersion === version, path + ' 配置或数据版本混用');
  for (const t of run.warm ?? []) {
    const complete = group.rerank && t.status === 'ok';
    check(complete ? t.completeMs >= t.firstMs : t.completeMs === undefined, path + ' 精排计时缺失、倒置或不适用');
  }
  if (!run.final) return; // An unsuccessful primary response has no quality score.
  check((run.status === 'fallback') === !!run.reason, path + ' 仅回退需要 reason');
  const ids = new Set();
  run.candidates.forEach((c, i) => {
    check(c.rawRank === i + 1 && !ids.has(c.id), path + ' 候选名次或 ID 错误');
    check(c.startMs <= c.sampleMs && c.sampleMs < c.endMs, path + ' 采样点不在源区间');
    ids.add(c.id);
  });
  check(run.poolCandidateIds.every(id => ids.has(id)), path + ' 入围池引用了不存在的候选');
  unique(run.final.map(h => h.candidateId), path + '/final');
  run.final.forEach((h, i) => {
    check(ids.has(h.candidateId) && h.startMs < h.endMs, path + ' 最终片段来源或区间错误');
    check(h.rank === i + 1 || (i > 0 && h.rank === run.final[i - 1].rank), path + ' 最终名次须按 1,1,3 式排列');
  });
}

export const intervalKey = l => JSON.stringify([l.assetId, l.sourceRevision, l.startMs, l.endMs]);

// Evidence belongs to the query and source interval, independently of model and rank.
function checkEvidence(query, group, run, evidence) {
  if (!run.final) return;
  const sources = new Map(run.candidates.map(c => [c.id, c]));
  for (const hit of run.final) {
    const key = intervalKey({ ...sources.get(hit.candidateId), ...hit });
    const mask = query.required.map(condition => Number(hit.conditions.includes(condition))).join('');
    const prior = evidence.get(key);
    if (prior) {
      check(prior.mask === mask, `题 ${query.id} 的必要条件证据冲突：${prior.group} 与 ${group}，区间 ${key}`);
    } else evidence.set(key, { mask, group });
  }
}

// All declared runs must be complete, even for a filtered report.
export function inspect(input, selection) {
  if (!validate(input)) {
    const error = validate.errors[0];
    throw new Error((error.instancePath || '/') + ' ' + error.message + ' ' + JSON.stringify(error.params));
  }
  const declared = Object.keys(input.groups);
  const selected = selection ?? declared;
  unique(selected, 'groups');
  check(selected.length && selected.every(g => declared.includes(g)), '请求的实验组未声明');
  unique(Object.values(input.groups).map(g => g.configId), 'configId');
  unique(input.queries.map(q => q.id), 'queries');
  const pairs = new Map();
  const revisions = new Map();
  for (const [i, q] of input.queries.entries()) {
    const path = '/queries/' + i;
    check(q.positive === (q.labels.length > 0) && q.positive === (q.category !== 'noMatch'), path + ' 正负例不一致');
    check(q.category !== 'multi' || q.required.length >= 2, path + ' 多条件题至少两个条件');
    check(q.labels.every(l => l.startMs < l.endMs), path + ' 标注区间无效');
    unique(q.labels.map(intervalKey), path);
    for (const label of q.labels) {
      const prior = revisions.get(label.assetId);
      check(!prior || prior === label.sourceRevision, path + ' 同素材标注混用源版本');
      revisions.set(label.assetId, label.sourceRevision);
    }
    if (q.category === 'direction') {
      check(q.pairId && q.variant, path + ' 缺少动作对或类型');
      const key = JSON.stringify([q.variant, q.pairId]);
      if (!pairs.has(key)) pairs.set(key, []);
      pairs.get(key).push(q);
    } else check(!q.pairId && !q.variant, path + ' 非方向题不能带动作对');
    check(Object.keys(q.runs).length === declared.length, path + ' 实验组不完整');
    // Each positive label already certifies every required condition for this exact interval.
    const verified = { group: '人工标注', mask: '1'.repeat(q.required.length) };
    const evidence = new Map(q.labels.map(label => [intervalKey(label), verified]));
    for (const g of declared) {
      check(q.runs[g], path + ' 缺组 ' + g);
      const batch = input.groups[g].coldScope === 'shared-batch';
      if (batch) check(g === 'F' && q.runs[g].status === 'ok', path + ' 共享启动只适用于完整的 F 批次');
      if (q.runs[g].final) check((q.runs[g].coldMs === null) === (batch && i > 0),
        path + ' 共享启动仅首题有冷启动观测，其余组逐题计时');
      validateRun(q.runs[g], input.groups[g], input.datasetVersion, path + '/runs/' + g);
      checkEvidence(q, g, q.runs[g], evidence);
    }
  }
  const opposites = new Map();
  for (const pair of pairs.values()) {
    check(pair.length === 2, '每个动作对须有两条相反查询');
    const [a, b] = pair;
    unique([...a.labels, ...b.labels].map(intervalKey), '相反动作');
    opposites.set(a.id, b.labels);
    opposites.set(b.id, a.labels);
  }
  return { selected, opposites };
}
