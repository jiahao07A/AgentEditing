import assert from 'node:assert/strict';
import { locate, policies, controls, calibrationPolicies, suppress, rawOrder, windowsFor, select } from './variants.mjs';
import { prepareRanking, stages } from '../trace.mjs';
import { DEFAULT_SAMPLING_CONFIG } from '../../samplingConfig.ts';
import { sourceRevisionOf } from '../../../../editor/mediaSourceRevision.ts';

const asset = { id:'a', kind:'video', durationMs:10250, durationInFrames:308, src:'a.mp4' };
const sourceRevision = sourceRevisionOf(asset);
const frame = (time,scene,start,end,score) => ({
  assetId:'a',sourceRevision,sampleTime:time,sceneId:scene,sceneStart:start,sceneEnd:end,
  vector:[score,0],observedMs:Math.round(time*1000),
});
const records=[
  frame(.15,'head',0,4,.6),frame(.8,'head',0,4,.95),frame(3.95,'head',0,4,.7),
  frame(4.02,'flash',4,4.09,.8),frame(4.22,'tail',4.09,10.26,.7),frame(10.23,'tail',4.09,10.26,.85),
];
const input=prepareRanking({assets:[asset],fps:30},records,[1,0]);
const config={...DEFAULT_SAMPLING_CONFIG,minimumScore:.44};
const order=rawOrder(input);
assert.equal(order.length,6);
assert.equal(policies.length,10);
assert.equal(controls.length,2);
for (const p of calibrationPolicies) {
  const source=windowsFor(input,p);
  assert.deepEqual(rawOrder(source),order);
  for (const diagnostic of [true,false]) {
    const result=select(source,config,p,diagnostic);
    for (const h of [...result.hard,...result.merged,...result.final]) {
      assert(h.start>=h.sceneStart && h.end<=Math.min(10.25,h.sceneEnd));
      assert(h.start<=h.sampleTime && h.sampleTime<h.end);
    }
    if (diagnostic) {
      const flash=result.merged.find(r=>r.sceneId==='flash');
      assert.equal(flash.start,4);
      assert.equal(flash.end,4.09);
      assert(result.merged.some(r=>r.end===10.25));
    }
  }
}
const first=input.raw.find(r=>r.hit.sampleTime===.15).window;
const shift=locate(first,10250,150,'shift2');
const clip=locate(first,10250,150,'clip2');
assert.deepEqual([shift.start,shift.end],[0,2]);
assert.deepEqual([clip.start,clip.end],[0,1.15]);
assert.throws(()=>locate(first,10250,4000,'clip1'));
assert.throws(()=>windowsFor(input,'other'));
const high={...first,start:1,end:3,score:.9};
const low={...high,start:2,end:4,score:.8};
const newSource={...low,sourceRevision:'replacement'};
const newShot={...low,sceneId:'different'};
assert.deepEqual(suppress([high,low,newShot,newSource]),[high,newShot,newSource]);
assert.equal(stages(input,config).final[0].score,.95);
assert.deepEqual(rawOrder(input),order);
const observed={...records[4],sampleTime:6.55,observedMs:6520};
const shifted=prepareRanking({assets:[asset],fps:30},[observed],[1,0]);
const windows=p=>windowsFor(shifted,p).raw.map(r=>r.window);
assert.deepEqual(windows('actual-independent'),windows('shift4'));
assert.deepEqual(windows('actual-merged'),windows('shift4'));
assert.notDeepEqual(windows('independent'),windows('shift4'));
assert.deepEqual(windows('production'),windows('independent'));
console.log('PASS immutable raw scores, ten variants, two anchor controls, flash, exact cut, tail clamp, suppression isolation');
