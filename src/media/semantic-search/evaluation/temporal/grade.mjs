// Score once from actual response traces. Only this offline stage joins labels to ranked windows.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, readdirSync, statfsSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { reportStage } from '../integrity.mjs';
import { join } from 'node:path';
import { evaluate } from '../report.mjs';
import { inspect } from '../input.mjs';
import { compileReview } from '../coverage.mjs';
import { tiou } from '../trace.mjs';

const [source, baseline, root, side, python] = process.argv.slice(2);
assert(['calibration', 'acceptance'].includes(side));
const calibration = side === 'calibration';
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const read = (file, hash) => {
  if (hash) assert.equal(sha(file), hash);
  return JSON.parse(readFileSync(file, 'utf8'));
};
const file = suffix => join(root, side + '-' + suffix + '.json');
assert(!existsSync(join(root, side + '-report')), 'Results already published');
// Reconstruct the observations independently from the sealed model events before scoring.
const verify = () => JSON.parse(execFileSync(python, ['-I','-B',
  fileURLToPath(new URL('./directions.py',import.meta.url)),source,root,side,baseline],
  {windowsHide:true,encoding:'utf8'}).trim().split('\n').at(-1));
const verified = verify();
function reserve(bytes) {
  const entries = readdirSync(root, {recursive:true, withFileTypes:true});
  const used = entries.reduce((n, e) => n + (e.isFile() ? statSync(join(e.parentPath, e.name)).size : 0), 0);
  const {bavail,bsize} = statfsSync(root);
  const extra = bytes + 8 * 1024 ** 2;
  assert(used + extra <= 4 * 1024 ** 3 && bavail*bsize >= 20*1024**3 + extra, 'Disk budget');
}
reserve(0);
const stage = reportStage(root,side,false);
const digests = {};
function save(name, data) {
  const bytes = Buffer.from(JSON.stringify(data));
  reserve(bytes.length);
  const output = join(stage.dir,name+'.json');
  writeFileSync(output, bytes, { flag: 'wx', flush: true });
  digests[name] = sha(output);
}
const version = '8016a0dd9afd61022df61a65d88ccd686dfbd8590f8fefa514339a25f6674cd7';
const manifest = read(join(source, 'rc01/manifest.json'), version);
const gold = read(join(source, 'rc01', side + '.private.json'), manifest.files[side + '.private.json']);
const data = read(file('ranks'), verified.ranks);
const reviews = read(file('review'), verified.review);
assert.equal(data.capture,verified.capture);
const ref = read(join(baseline, 'run3', side + '-report', 'calibrated-payload.json'), calibration
  ? '9723db0bf48db116eb3407f3e29f670f43f13456a261fef51f17336c12d71e60'
  : '019fb9c9976b181362957755b294bebf0ea732ddc9184eadcd5eca3726327b06');
const priorCoverage = read(join(baseline, 'run3', side + '-report', 'calibrated-coverage.json'), calibration
  ? 'c8ab5d0d2e1efdbc06e0ec9887174ac91407f4faab9f2832a6e1754808bdaceb'
  : '8f6c56fd804fc2841bbee9302fac83cb6078067240f1bee05397d8bc8a862f97');
assert.equal(ref.datasetVersion, version);
assert.equal(gold.split, side);
assert.equal(ref.split, side);
assert.equal(data.queries.length, gold.queries.length);
const policy = read(join(root, 'plans.json'));
const scoring = createHash('sha256').update(['./grade.mjs', './audit.py', './span_review.py', './directions.py',
  '../report.mjs', '../segments.mjs', '../coverage.mjs','../input.mjs','../trace.mjs']
  .map(path => createHash('sha256').update(readFileSync(new URL(path, import.meta.url),'utf8')
    .replaceAll('\r\n','\n')).digest('hex')).join('')).digest('hex');
assert.equal(scoring,verified.scoring);
const refPath = name => join(root,'calibration-report',name+'.json');
const lock = calibration ? null : read(refPath('lock'),process.env.AE_TEMPORAL_LOCK);
if (lock) {
  assert.equal(lock.scoring, scoring);
  assert.equal(lock.capture, data.capture);
  assert.equal(lock.plan, sha(join(root, 'plans.json')));
  const selected = read(refPath('calibration-result'),lock.calibration).choices[0];
  for (const k of ['width', 'cut', 'floors']) assert.deepEqual(lock[k], selected[k]);
}
assert.equal(policy[side], sha(join(root, side + '.json')));

const questions = gold.queries.map((q, index) => {
  const { runs: _runs, ...base } = ref.queries[index];
  for (const field of Object.keys(base)) assert.deepEqual(q[field], base[field]);
  assert.equal(q.id, data.queries[index].id);
  const review = compileReview(q, gold.evidence.filter(e => e.queryId === q.id),
                               reviews.filter(e => e.queryId === q.id));
  return { base, review, index };
});

function inputs(width, cut, mode) {
  const rows = data.widths[width].rows;
  return questions.map(({ base, review, index }) => {
    const response = data.queries[index].responses[[width,mode,cut].join('-')];
    const { raw, kept, scores } = response;
    assert.equal(raw.length, rows.length);
    const proofs = rows.map(r => review.proof(r));
    assert(!proofs.some(p => p.status === 'pending'), 'Missing exact-window decision');
    const valid = i => proofs[i].status === 'verified' &&
      base.required.every(t => proofs[i].conditions.includes(t)) &&
      base.labels.some(l => tiou(l, rows[i]) >= .5);
    const last = kept.slice(0, 5).find(valid);
    return { base, index, response, rows, proofs, valid, hitScore: scores[last] ?? -Infinity,
      bestScore: scores[kept[0]] ?? -Infinity };
  });
}

function selectFloor(rows) {
  const curve = Array.from({length: 101}, (_, n) => {
    const floor = n / 100;
    return { floor, hit: rows.filter(r => r.base.positive && r.hitScore >= floor).length,
      fp: rows.filter(r => !r.base.positive && r.bestScore >= floor).length };
  });
  const chosen = curve.filter(x => x.hit >= curve[0].hit - 1)
    .sort((a, b) => a.fp - b.fp || a.floor - b.floor)[0];
  return { chosen, curve };
}

function judge(width, cut, mode, floor, rows) {
  const {meta} = data.widths[width];
  const configId = [side,mode,width,cut,floor,data.capture].join('-');
  const candidates = r => r.response.raw.map((i, n) => {
    const {assetId,sourceRevision,startMs,endMs,sampleMs} = r.rows[i];
    return {id:String(i),assetId,sourceRevision,startMs,endMs,sampleMs,rawRank:n+1,rawScore:r.response.scores[i]};
  });
  const config = {
    configId, model:'Qwen/Qwen3-VL-Embedding-2B', revision:'9f2f7e710d6d81056aa5c0a4f04764fec6bb7bda',
    sampling:JSON.stringify({width,cut,mode,floor,frames:4,stride:0.5,sharedIndex:true,tokenTable:'host'}),
    rerank:false, coldScope:'shared-batch', indexMs:meta.elapsed*1000, diskDeltaBytes:meta.bytes,
    peakMemoryBytes:Math.max(data.index.peak, data.query.peak, ...data.pauses.map(p => p.peak)),
  };
  const perQuery = [];
  const queries = rows.map(r => {
    const {base, response, index} = r;
    const {raw, kept, scores} = response;
    const eligible = kept.filter(i => scores[i] >= floor);
    const visible = eligible.slice(0,24);
    if (!calibration) assert.deepEqual(visible,response.display);
    let rank = 0;
    const final = visible.map((i,n) => {
      if (!n || scores[visible[n-1]] !== scores[i]) rank = n+1;
      const {startMs,endMs} = r.rows[i];
      return {candidateId:String(i),startMs,endMs,rank,score:scores[i],conditions:r.proofs[i].conditions};
    });
    const run = {status:'ok', datasetVersion:version, configId, coldMs:index === 0 ? data.queries[0].batchWaitMs : null,
      warm:response.warm.map(firstMs => ({status:'ok',firstMs})), candidates:candidates(r),
      poolCandidateIds:eligible.slice(0,20).map(String), final};
    if (base.positive) {
      const atFrame = i => base.labels.some(l => l.assetId === r.rows[i].assetId &&
        l.sourceRevision === r.rows[i].sourceRevision && r.rows[i].pts.some(t => l.startMs<=t && t<l.endMs));
      perQuery.push({id:base.id,category:base.category, rawAnyFrame50:raw.slice(0,50).some(atFrame),
        rawTiou50:raw.slice(0,50).some(i => base.labels.some(l => tiou(l, r.rows[i]) >= .5)),
        anyUsable:raw.some(r.valid),
        rawUsable50:raw.slice(0,50).some(r.valid), mergedUsable50:kept.slice(0,50).some(r.valid),
        pool15:eligible.slice(0,15).some(r.valid), pool20:eligible.slice(0,20).some(r.valid),
        bestRank:kept.findIndex(r.valid)+1, anyFrameRank:raw.findIndex(atFrame)+1});
    }
    return {...base,runs:{F:run}};
  });
  const payload = {schemaVersion:3, protocol:'segment-v2', timeUnit:'ms',datasetVersion:version,
    split:side,hardware:'isolated-cuda-bf16-host-lookup',groups:{F:config},queries};
  // Identical spans must carry the same evidence mask across all five runs.
  inspect({...payload, groups:{...ref.groups, F:config}, queries:queries.map((q,i) =>
    ({...q, runs:{...ref.queries[i].runs, ...q.runs}}))});
  const group = evaluate(payload).groups.F;
  const counts = {};
  for (const cat of ['direction','multi','abstract','ordinary','all']) {
    const list = perQuery.filter(q => cat === 'all' || q.category === cat);
    counts[cat] = Object.fromEntries(['rawAnyFrame50','rawTiou50','anyUsable','rawUsable50','mergedUsable50','pool15','pool20']
      .map(k=>[k,list.filter(q=>q[k]).length]));
  }
  return {payload, group,counts,perQuery};
}

const choices = [];
for (const width of (lock ? [lock.width] : [2000,4000,8000])) {
  for (const cut of (lock ? [lock.cut] : [.3,.5])) {
    const entry = {width,cut,windows:data.widths[width].rows.length,floors:{}};
    for (const mode of ['video','static']) {
      const records = inputs(width,cut,mode);
      const picked = calibration ? selectFloor(records) : null;
      const floor = entry.floors[mode] = lock?.floors[mode] ?? picked.chosen.floor;
      const {payload, ...metrics} = judge(width,cut,mode,floor,records);
      assert.equal(metrics.group.all.hit5.numerator, records.filter(r=>r.hitScore >= floor).length);
      if (picked) assert.equal(metrics.group.all.falsePositiveRate.numerator,picked.chosen.fp);
      const id = [width,cut,mode].join('-');
      assert.equal(metrics.group.all.coldMs.n,1);
      save(side+'-'+id+'-protocol',payload);
      entry[mode] = {...metrics,curve:picked?.curve};
    }
    const {all,byCategory} = entry.video.group;
    entry.quality = [byCategory.direction.hit5.numerator+byCategory.multi.hit5.numerator,
      all.directionRate.numerator,all.hit5.numerator,-all.falsePositiveRate.numerator,-entry.windows,-cut];
    choices.push(entry);
  }
}
choices.sort((a,b) => {
  for (const [i,k] of a.quality.entries()) if (k!==b.quality[i]) return b.quality[i]-k;
  return 0;
});
const {width,cut,floors} = choices[0];
const result = {side,width,cut,floors,choices,version,capture:data.capture,scoring,
  baselines:evaluate(ref).groups,priorCoverage,review:verified.review,ranks:verified.ranks,
  directions:verified.directions,protocols:{...digests},lock:calibration ? null : process.env.AE_TEMPORAL_LOCK};
assert.deepEqual(verify(), verified);
save(side+'-result',result);
if (calibration) save('lock',{version,width,cut,floors,capture:data.capture,scoring,
    plan:sha(join(root,'plans.json')),calibration:digests['calibration-result']});
for (const [name, digest] of Object.entries(digests)) assert.equal(sha(join(stage.dir,name+'.json')),digest);
reserve(0);
stage.publish();
console.log(side,width,cut,floors,choices[0].quality,digests[side+'-result'],digests.lock ?? '');
