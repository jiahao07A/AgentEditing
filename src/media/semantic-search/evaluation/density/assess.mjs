// Score once, then verify against the published output in read-only mode.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readdirSync, statSync, statfsSync } from 'node:fs';
import { read, save, sha, version } from '../experiment.mjs';
import { childDir, digest, observedPoint, reportStage } from '../integrity.mjs';
import { compileReview, interval, metrics, protocolRun } from '../coverage.mjs';
import { evaluate } from '../report.mjs';
import { atPoint, overlap, tiou, ms, prepareRanking } from '../trace.mjs';
import { binding, checked, loadIndex, locked, presets, reference, workspace, queryCode, verifyDevice } from './contract.mjs';
import { calibrationPolicies, controls, rawOrder, select, windowsFor } from './variants.mjs';

const [base, split, python, action] = process.argv.slice(2);
assert(action === undefined || action === '--verify');
const verify = action === '--verify';
const root = workspace(base, split);
const calibration = split === 'calibration';
const choice = calibration ? null : locked(root);
const inputs = read(join(base,'environment.json'));
const project = read(join(base,split+'-project.json'));
const clock = new Map(checked(join(inputs.input,'../timing.private.json'),inputs.timingHash)
  .map(a=>[a.assetId,a.pts]));
for (const asset of project.assets) assert.equal(sha(asset.src),asset.sourceRevision);
const manifest = checked(join(inputs.input,'rc01/manifest.json'),version);
const goldName = split+'.private.json';
const gold = checked(join(inputs.input,'rc01',goldName),manifest.files[goldName]);
const prior = childDir(join(base,'run3'),split+'-report');
const ref = checked(join(prior,'calibrated-payload.json'), calibration
  ? '9723db0bf48db116eb3407f3e29f670f43f13456a261fef51f17336c12d71e60'
  : '019fb9c9976b181362957755b294bebf0ea732ddc9184eadcd5eca3726327b06');
const coverage = checked(join(prior,'calibrated-coverage.json'), calibration
  ? 'c8ab5d0d2e1efdbc06e0ec9887174ac91407f4faab9f2832a6e1754808bdaceb'
  : '8f6c56fd804fc2841bbee9302fac83cb6078067240f1bee05397d8bc8a862f97');
const old = reference(base,split);
const questions = ref.queries.map(({runs:_runs,...q}, i)=>{
  for (const k of Object.keys(q)) assert.deepEqual(q[k],gold.queries[i][k]);
  assert.equal(q.id,project.queries[i].id);
  return q;
});
const groups = choice ? [choice.preset] : presets;
const variants = choice ? [choice.policy] : calibrationPolicies;
const traces = childDir(root,split+'-queries');
const hash = obj=>digest(JSON.stringify(obj));
const GiB = 1024**3;
let spent = 0;
const history = [];
const device = read(join(root,split+'-probe/start.json')).device;
if (!calibration) assert.deepEqual(device,checked(join(root,'calibration-report/lock.json'),process.env.AE_DENSITY_LOCK).device);
for (const phase of ['probe',...groups.map(g=>'index-'+g),'queries']) {
  const folder = childDir(root,split+'-'+phase);
  const state = read(join(folder,'status.json'));
  const start = read(join(folder,'start.json'));
  assert.deepEqual(state.device,device);
  assert.deepEqual(start.device,device);
  if (phase==='probe') verifyDevice(checked(join(folder,'probe.json'),state.output),device);
  for (const k of ['phase','split','lock','spent','initial']) assert.equal(state[k],start[k]);
  assert.equal(state.phase,phase);
  assert.equal(state.split,split);
  assert.equal(state.lock,calibration?null:process.env.AE_DENSITY_LOCK);
  assert.equal(state.spent,spent);
  spent += state.elapsed;
  assert(state.elapsed>0 && spent<=1800 && state.status==='complete' && state.exit===0 && state.released);
  assert(state.releaseSeconds>=0 && state.releaseSeconds<=Math.min(10,state.elapsed)
    && state.initial>=4*GiB && state.peak>0 && state.peak<=11*GiB && state.minHost>=4*GiB);
  const samples = checked(join(folder,'monitor.json'),state.monitor);
  assert(samples.length>0 && samples.length===state.samples);
  let last=0, gap=0, free=state.initial;
  for (const [time,value] of [...samples,[state.elapsed,state.initial]]) {
    assert(time>=last && time-last<=.5 && value>=2*GiB);
    gap=Math.max(gap,time-last);
    free=Math.min(free,value);
    last=time;
  }
  assert.equal(gap,state.maxGap);
  assert.equal(free,state.minFree);
  history.push(state);
}
const receipt = checked(join(traces,'responses.json'),history.at(-1).output);
assert.deepEqual(receipt.groups,groups);
assert.deepEqual(receipt.geometry,variants);
assert.deepEqual(receipt.choice,choice);
assert.equal(receipt.code,queryCode());
assert.equal(receipt.receipts.length,40);
const queries = receipt.receipts.map((h,i)=>{
  const q = checked(join(traces,'q'+i+'.json'),h);
  assert.equal(q.id,questions[i].id);
  assert.equal(q.code,receipt.code);
  assert.equal(q.attempts.length,4);
  verifyDevice(q.adapter,device);
  assert(q.loadMs>0 && q.loadMs+q.attempts.at(-1).finished-q.attempts[0].start<120000);
  return q;
});

function reserve(bytes=0) {
  const files = readdirSync(root,{recursive:true,withFileTypes:true});
  const size = files.reduce((n,f)=>n+(f.isFile()?statSync(join(f.parentPath,f.name)).size:0),0);
  const stat = statfsSync(root);
  const extra = bytes + 16*1024**2;
  assert(size+extra<=4*GiB && stat.bavail*stat.bsize>=20*GiB+extra,'Report storage limit');
}
if (!verify) reserve();
const stage = reportStage(root,split,verify);
const publish = (name, obj)=>{
  const out=join(stage.dir,name+'.json');
  const bytes=JSON.stringify(obj);
  if (verify) assert.equal(sha(out),digest(bytes),name+' replay mismatch');
  else {
    reserve(Buffer.byteLength(bytes));
    save(out,obj);
  }
  return digest(bytes);
};

function pointIn(q, p) {
  return q.labels.some(l=>atPoint(p,l));
}
function sampling(meta) {
  const points = meta.shots.flatMap(shot=>shot.points.map(p=>{
    const measured=observedPoint(p.timestampUs,clock.get(shot.id));
    assert.equal(p.actualMs,measured.actualMs);
    assert.equal(p.frameIndex,measured.frameIndex);
    return {assetId:shot.id,sourceRevision:shot.sourceRevision,sampleMs:p.actualMs,kept:p.retained};
  }));
  assert.equal(points.filter(p=>p.kept).length,meta.vectors);
  return {planned:points.length,retained:meta.vectors,byQuestion:questions.map(q=>({
    planned:points.some(p=>pointIn(q,p)), sampled:points.some(p=>p.kept && pointIn(q,p)),
  }))};
}

function replay(preset, meta, records) {
  const config={...meta.config,minimumScore:.44};
  return queries.map(({attempts,loadMs})=>{
    let primary;
    const trials=attempts.map((trial,i)=>{
      const {start,encoded,results,vector,finished}=trial;
      const {begin,ranked,order,variants:observations}=results[preset];
      assert(start<encoded && encoded<=begin && begin<ranked && ranked<finished && finished-start<120000);
      assert(i===0 || attempts[i-1].finished<=start);
      const input=prepareRanking(project,records,vector);
      assert.equal(input.raw.length,records.length);
      assert.equal(hash(rawOrder(input)),order);
      const times={};
      let last=ranked;
      for (const policy of variants) {
        const measurement=observations[policy];
        const adjusted=windowsFor(input,policy);
        const output=select(adjusted,config,policy);
        assert.equal(measurement.hash,hash(output.merged),'Search replay drift');
        assert(last<=measurement.from && measurement.from<measurement.end && measurement.end<=finished);
        last=measurement.end;
        times[policy]=(i===0?loadMs:0)+encoded-start+ranked-begin+measurement.end-measurement.from;
      }
      if (!i) primary=input;
      return {times,order};
    });
    return {primary,trials};
  });
}
// Evidence is applied only after retrieval. Deduplicate exact spans across policies.
function proofs(rows) {
  const spans = Object.fromEntries(questions.map(q=>[q.id,new Map()]));
  for (const {q,result,open} of rows) {
    const table=spans[q.id];
    for (const h of [...open.hard,...open.merged,...result.merged]) {
      const span=interval(h);
      if (q.labels.some(l=>overlap(span,l)>0)) table.set(JSON.stringify(span),span);
    }
  }
  const payload=Object.fromEntries(questions.map(q=>[q.id,[...spans[q.id].values()]]));
  const decisions=JSON.parse(execFileSync(python,['-I','-B',fileURLToPath(new URL('./proofs.py',import.meta.url)),
    inputs.input,base,split],{input:JSON.stringify(payload),encoding:'utf8',windowsHide:true,maxBuffer:64*1024**2}));
  const lookup=new Map(questions.map(q=>[q.id,compileReview(q,gold.evidence.filter(e=>e.queryId===q.id),
    decisions.filter(e=>e.queryId===q.id))]));
  return {lookup,decisions};
}

function geometryStats(q, spans, first, review) {
  const touches=spans.flatMap(s=>q.labels.filter(l=>overlap(s,l)>0).map(l=>[s,l]));
  const geometric=touches.filter(([s,l])=>tiou(s,l)>=.5);
  const short=(a,b)=>(a.endMs-a.startMs)*2 < b.endMs-b.startMs;
  const same=first.length===5 && new Set(first.map(s=>s.assetId)).size===1;
  const overlaps=first.some((s,i)=>first.slice(i+1).some(t=>overlap(s,t)>0));
  return {same,overlaps,
    tooShort:touches.length>0 && touches.every(([s,l])=>short(s,l)),
    tooLong:touches.length>0 && touches.every(([s,l])=>short(l,s)),
    noOverlap:!touches.length,offset:!geometric.length && touches.some(([s,l])=>!short(s,l)&&!short(l,s)),
    conditions:!review ? null : geometric.length>0 && !geometric.some(([s,l])=>review.usable(s,l)),
    bestGeometry:Math.max(0,...touches.map(([s,l])=>tiou(s,l)))};
}

function rowsFor(set, policy) {
  const {observed,meta}=set;
  const config={...meta.config, minimumScore:.44};
  return observed.map(({primary,trials},i)=>{
    const input=windowsFor(primary,policy);
    const result=select(input,config,policy);
    const open=select(input,config,policy,true);
    const observation={status:'ok',coldMs:trials[0].times[policy],
      warm:trials.slice(1).map(t=>({status:'ok',firstMs:t.times[policy]}))};
    return {q:questions[i],input,open,result,observation,version};
  });
}

function checkSpans(input, list) {
  for (const h of list) {
    const item=input.assets.find(a=>a.id===h.assetId);
    const span=interval(h);
    assert(span.startMs>=0 && span.endMs<=item.durationMs && span.startMs<span.endMs);
    assert(span.startMs>=ms(h.sceneStart??0) && span.endMs<=ms(h.sceneEnd??item.durationMs/1000));
    assert(span.startMs<=input.sampleMs(h) && input.sampleMs(h)<span.endMs);
  }
}

function assess(set,policy,rows,lookup) {
  const {preset,meta}=set;
  const configId=[split,preset,policy].join('-');
  const stats=[];
  const config={...ref.groups.B,configId, indexMs:meta.indexMs,diskDeltaBytes:meta.diskDeltaBytes,
    peakMemoryBytes:Math.max(meta.peakMemoryBytes,...queries.map(q=>q.peak)),
    sampling:JSON.stringify({...meta.config,minimumScore:.44,policy})};
  const payload={...ref,groups:{B:config},queries:rows.map(row=>{
    const {q,input,result,open}=row;
    checkSpans(input,[...open.hard,...open.merged,...result.merged]);
    const review=lookup.get(q.id);
    const data=q.positive ? metrics(q,input,open,result,review) : {};
    const geometry=geometryStats(q,input.raw.map(r=>interval(r.window)),
      result.final.slice(0,5).map(interval),review);
    geometry.collapsed=result.relative.length-result.merged.length;
    const run=protocolRun({...row,review},result,configId);
    assert.equal(review.pending.size,0,'Unresolved span evidence');
    stats.push({id:q.id,category:q.category,...data,...geometry});
    return {...q,runs:{B:run}};
  })};
  const scored=evaluate(payload).groups.B;
  const result={preset,policy,group:scored,stats,counts:counts(stats,scored,set.sampling),
    hashes:{protocol:publish(configId+'-protocol',payload)}};
  // Keep raw order, actual returned items and both real and unfiltered merged rankings.
  const orders=rows.map(({q,result,open})=>({id:q.id,merged:result.merged,unfiltered:open.merged}));
  result.hashes.orders=publish(configId+'-orders',orders);
  return result;
}

function counts(stats,group,sample) {
  const result={};
  const lookup=new Map(stats.map(q=>[q.id,q]));
  for (const category of ['direction','multi','abstract','ordinary','all']) {
    const rows=questions.flatMap((q,i)=>q.positive && (category==='all'||q.category===category)
      ? [{...lookup.get(q.id),...sample.byQuestion[i]}] : []);
    const count=f=>rows.filter(f).length;
    const summary=category==='all'?group.all:group.byCategory[category];
    const n={total:rows.length};
    for (const field of ['planned','sampled','poolUsable15','poolUsable20','poolUsable50','openUsable50',
      'tooLong','tooShort','noOverlap','offset','conditions']) {
      n[field]=rows.every(r=>typeof r[field]==='boolean') ? count(r=>r[field]) : null;
    }
    for (const field of ['unsampled','outside50','filtered','windowMismatch','filteredUsable','lostInMerge','after20','after5'])
      n[field]=count(r=>r.flags[field]);
    for (const field of ['candidateHit5','candidateHit20','candidateHit50','hit5','hit20'])
      n[field]=summary[field].numerator;
    assert.equal(n.hit20,n.poolUsable20);
    assert.equal(n.sampled,n.total-n.unsampled);
    n.bestTiou=summary.bestTiou;
    n.shortCoverage=summary.shortCoverage;
    result[category]=n;
  }
  const total = field => stats.length===questions.length && stats.every(s=>typeof s[field]==='boolean')
    ? stats.filter(s=>s[field]).length : null;
  result.fullSource=total('same');
  result.overlapping=total('overlaps');
  return result;
}
function compare(a,b) {
  for (const [i,x] of a.priority.entries()) if (x!==b.priority[i]) return b.priority[i]-x;
  return 0;
}
function pointChoice(set) {
  const hits = category=>questions.filter((q,i)=>q.category===category &&
    set.observed[i].primary.raw.slice(0,50).some(r=>pointIn(q,{...r.hit,sampleMs:set.observed[i].primary.sampleMs(r.hit)}))).length;
  const d=hits('direction'),m=hits('multi');
  const sampled=questions.filter((q,i)=>q.category==='direction' && set.sampling.byQuestion[i].sampled).length;
  return [Math.min(d/12,m/10),d+m,sampled,-set.meta.vectors];
}

const sets=groups.map((preset,i)=>{
  const {meta,records}=loadIndex(base,root,split,preset);
  assert.equal(meta.vectorHash,receipt.indexes[i]);
  assert(meta.indexMs>0 && meta.proofMs>0 && meta.indexMs+meta.proofMs<=history[i+1].elapsed*1000);
  const observed=replay(preset,meta,records);
  const sample=sampling(meta);
  const tail=observed[0].primary.raw.filter(r=>ms(r.window.end)>project.assets.find(a=>a.id===r.hit.assetId).durationMs).length;
  const set={preset,meta,observed,sampling:sample,tail};
  if (calibration) set.priority=pointChoice(set);
  return set;
});
const selected=calibration ? sets.toSorted(compare)[0] : sets[0];
const options=sets.flatMap(set=>(set===selected?variants:['production'])
  .map(policy=>({set,policy,rows:rowsFor(set,policy)})));
const {lookup,decisions}=proofs(options.flatMap(o=>o.rows));
const review=publish('review',decisions);
const results=options.map(({set,policy,rows})=>{
  const r=assess(set,policy,rows,lookup);
  const {direction,multi,all,fullSource}=r.counts;
  const d=direction.poolUsable20,m=multi.poolUsable20;
  r.priority=[Math.min(d/12,m/10),d+m,d,all.hit5,-r.group.all.falsePositiveRate.numerator,-fullSource];
  return r;
});
const best=results.filter(r=>r.preset===selected.preset && !controls.includes(r.policy)).sort(compare)[0];
const selectedChoice={preset:best.preset,policy:best.policy};
if (choice) assert.deepEqual(selectedChoice,choice);
const baseline=evaluate(ref).groups.B;
const priorStats = new Map(coverage.B.map(s=>[s.id,s]));
const baselineStats=ref.queries.map(q=>{
  const run=q.runs.B;
  assert.equal(run.candidates.length,old.vectors,'B requires complete candidate geometry');
  const source=new Map(run.candidates.map(r=>[r.id,r]));
  const first=run.final.slice(0,5).map(hit=>{
    assert(source.has(hit.candidateId));
    return {...source.get(hit.candidateId),...hit};
  });
  if(q.positive) assert(priorStats.has(q.id));
  return {id:q.id,...priorStats.get(q.id),...geometryStats(q,run.candidates,first,null)};
});
const baselineCounts=counts(baselineStats,baseline,sampling(old));
const summary={version,split,device,binding:binding(),choice:selectedChoice,review,results,history,spent,
  baseline,baselineCounts,baselineStats,lock:history[0].lock,inputs:sets.map(s=>({preset:s.preset,priority:s.priority,
    sampling:s.sampling,tail:s.tail,vectorHash:s.meta.vectorHash,
    unstable:s.observed.filter(o=>o.trials.some(t=>t.order!==o.trials[0].order)).length}))};
const summaryHash=publish('summary',summary);
const lockHash=calibration ? publish('lock',{summary:summaryHash,binding:summary.binding,choice:selectedChoice,version,device}) : null;
if (!verify) stage.publish();
console.log(verify?'verified':'published',split,selectedChoice,summaryHash,lockHash);
