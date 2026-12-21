// No labels in this process. Share each text encoding across the fixed comparisons.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nativeEncoder, read, save, sha, verifyModel, isolate } from '../experiment.mjs';
import { childDir, digest } from '../integrity.mjs';
import { prepareRanking, assertProduction, stages, frameExceptions } from '../trace.mjs';
import { workspace, locked, presets, loadIndex, deviceProof, queryCode } from './contract.mjs';
import { windowsFor, select, rawOrder, calibrationPolicies } from './variants.mjs';

const [base, split, number] = process.argv.slice(2);
const root = workspace(base, split);
const dir = childDir(root,split+'-queries');
const project = read(join(base,split+'-project.json'));
const choice = split === 'acceptance' ? locked(root) : null;
const groups = choice ? [choice.preset] : presets;
const geometry = choice ? [choice.policy] : calibrationPolicies;
const sets = Object.fromEntries(groups.map(p=>[p, loadIndex(base, root, split, p)]));
const cache = join(base,'models');
const file = i => join(dir,'q'+i+'.json');
const code = queryCode();
if (number == null) {
  verifyModel(cache,'B');
  const receipts = [];
  for (let i=0; i<project.queries.length; ++i) {
    const task = spawnSync(process.execPath,
      ['--import','tsx',fileURLToPath(import.meta.url),base,split,String(i)],
      {windowsHide:true, encoding:'utf8', timeout:120000});
    if (task.error || task.status !== 0) throw Error(task.error?.message || task.stderr);
    const data = read(file(i));
    assert.equal(data.id,project.queries[i].id);
    assert.equal(data.code,code);
    assert.equal(data.adapter.pid,task.pid);
    receipts.push(sha(file(i)));
    if ((i+1)%5===0) console.log('completed',i+1);
  }
  save(join(dir,'responses.json'),{receipts,groups,geometry,code,choice,
    indexes:groups.map(p=>sets[p].meta.vectorHash)});
} else {
  const i = Number(number);
  assert(Number.isSafeInteger(i) && i>=0 && i<40);
  const home = join(dir,'query-'+i);
  isolate(home);
  const {text,id} = project.queries[i];
  const encode = await nativeEncoder(cache,sets[groups[0]].meta.contract);
  const loadStart = performance.now();
  await encode({action:'load'});
  const loadMs = performance.now()-loadStart;
  const adapter = deviceProof();
  const attempts = [];
  for (let trial=0; trial<4; ++trial) {
    const start = performance.now();
    const vector = await encode({action:'embed-text',text});
    const encoded = performance.now();
    assert(vector.length===sets[groups[0]].meta.contract.embeddingDimension && vector.every(Number.isFinite));
    const results = {};
    for (const preset of ((trial+i)%2 ? groups.toReversed() : groups)) {
      const {records,meta} = sets[preset];
      const config = {...meta.config, minimumScore:.44};
      const begin = performance.now();
      const input = prepareRanking(project,records,vector);
      const ranked = performance.now();
      assert.equal(input.raw.length,records.length);
      assert.equal(frameExceptions(input).length,0);
      assertProduction(input,config,stages(input,config));
      const variants = {};
      for (const policy of geometry) {
        const from = performance.now();
        const result = select(windowsFor(input,policy),config,policy);
        const end = performance.now();
        variants[policy] = {from,end,hash:digest(JSON.stringify(result.merged))};
      }
      results[preset] = {begin,ranked,variants,order:digest(JSON.stringify(rawOrder(input)))};
    }
    attempts.push({vector,start,encoded,results,finished:performance.now()});
  }
  save(file(i),{id,attempts,code,adapter,loadMs,peak:process.resourceUsage().maxRSS*1024});
}
