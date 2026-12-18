import assert from 'node:assert/strict';
import { mediaSources as index, createMediaChecks as create } from './useOfflineMedia.ts';
const tick = () => new Promise((resolve) => setTimeout(resolve, 8));
const local = (i) => '/media/uploads/' + i + '.mp4';
const wait = async (test) => {
  for (let i = 0; i < 100; i++) {
    if (test()) return;
    await tick();
  }
  assert.fail('检查未按时结束');
};
(async () => {
  const burst = new Map(), seen = [];
  const continuous = create({ delay: 30, probe: async src => { seen.push(src); return true; }, publish: () => {} });
  for (let i = 0; i < 10; i++) {
    burst.set('blob:' + i, 0);
    continuous.sync(burst);
    await tick();
  }
  assert.ok(seen.includes('blob:0'), '持续导入时首项检查不能无限推迟');
  continuous.stop();
  const doc = {
    assets: [
      { src: local(0), sourceRevision: 'a' },
      { kind: 'motion-graphic', src: 'skip' },
    ],
    timelines: [{ items: [{ src: local(0), denoisedSrc: 'clean.wav' }, { src: 'blob:preview' }] }],
  };
  assert.deepEqual([...index(doc).keys()], [local(0), 'clean.wav', 'blob:preview']);
  const timelineOnly = (sourceContentHash) => index({
    assets: [],
    timelines: [{ items: [{ src: local(0), sourceContentHash }] }],
  });
  assert.equal(timelineOnly('ab'.repeat(32)).get(local(0)), 'source-sha256-' + 'ab'.repeat(32));
  const guards = [];
  const revisions = create({ delay: 1, probe: async () => false, publish: () => {},
    recover: async ([src], guard) => { guards.push(guard); return { ok: [src] }; } });
  revisions.sync(new Map([[local(0), 'a']]));
  await wait(() => guards.length === 1);
  assert.equal(guards[0]({ sourceRevision: 'a' }), true);
  assert.equal(guards[0]({ sourceRevision: 'b' }), false);
  assert.equal(guards[0]({}), false);
  revisions.sync(new Map([[local(0), 'b']]));
  assert.equal(guards[0]({ sourceRevision: 'a' }), false);
  revisions.stop();
  assert.notEqual(
    timelineOnly('ab'.repeat(32)).get(local(0)), timelineOnly('cd'.repeat(32)).get(local(0)),
    '同路径的时间线独立素材换源后必须重新检查',
  );
  let now = 0,
    active = 0,
    peak = 0,
    offline = new Set();
  const log = [],
    verified = [],
    missing = new Set(),
    recovered = new Set();
  const inspect = async ([src]) => {
    active++;
    peak = Math.max(active, peak);
    log.push(src);
    await Promise.resolve();
    active--;
    if (missing.has(src)) return { ok: [], restored: [], missing: [src] };
    if (recovered.has(src)) return { ok: [], restored: [src], missing: [] };
    return { ok: [src], restored: [], missing: [] };
  };
  const queue = create({
    recover: inspect,
    probe: async (src) => {
      verified.push(src);
      return !missing.has(src);
    },
    publish: (set) => {
      offline = set;
    },
    delay: 1,
    clock: () => now,
  });
  const files = new Map(Array.from({ length: 1000 }, (_, i) => [local(i), 'a']));
  queue.sync(files);
  await wait(() => log.length === 1000 && !active);
  assert.ok(peak <= 4);
  assert.equal(verified.length, 0);
  for (let n = 1000; n < 1100; n++) {
    files.set(local(n), 'a');
    queue.sync(new Map(files));
  }
  await wait(() => log.length === 1100 && !active);
  assert.equal(new Set(log).size, 1100);
  files.set(local(0), 'b');
  queue.sync(new Map(files));
  await wait(() => log.length === 1101);
  assert.equal(log.at(-1), local(0));
  files.delete(local(0));
  queue.sync(new Map(files));
  await tick();
  assert.equal(log.length, 1101);
  missing.add(local(4));
  now += 61000;
  queue.refresh();
  await wait(() => offline.has(local(4)));
  missing.clear();
  recovered.add(local(4));
  const beforeOnline = log.length;
  queue.mark(local(4)); // Duplicate playback errors must respect the failure cache.
  queue.refresh();
  await tick();
  assert.equal(log.length, beforeOnline);
  queue.online();
  await wait(() => !offline.has(local(4)));
  assert.equal(log.length, beforeOnline + 1);
  assert.ok(verified.includes(local(4)));
  queue.sync(new Map([['blob:abc', '']]));
  await tick();
  assert.ok(verified.includes('blob:abc'));
  queue.stop();
  // Reconnect while a probe is still failing. Only one retry may run.
  let releaseProbe,
    attempts = 0;
  const reconnect = create({
    delay: 1,
    recover: async () => ({ ok: [] }),
    probe: async () => {
      if (++attempts === 1)
        return new Promise((resolve) => {
          releaseProbe = resolve;
        });
      return true;
    },
    publish: () => assert.fail('重连期间不应发布已过时的离线结果'),
  });
  reconnect.sync(new Map([[local(3), 'a']]));
  await wait(() => !!releaseProbe);
  reconnect.online();
  reconnect.online();
  releaseProbe(false);
  await wait(() => attempts === 2);
  await tick();
  assert.equal(attempts, 2);
  reconnect.stop();
  // A blocked earlier revision cannot report a missing replacement or run queued work.
  let unblock;
  const held = new Promise((resolve) => {
    unblock = resolve;
  });
  let calls = 0;
  const states = [];
  const second = create({
    delay: 1,
    recover: async ([src]) => {
      if (++calls <= 4) {
        await held;
        return { ok: [], missing: [src], restored: [] };
      }
      return { ok: [src] };
    },
    probe: async () => false,
    publish: (set) => states.push([...set]),
  });
  second.sync(files);
  await wait(() => calls === 4);
  second.sync(new Map([[local(1), 'changed']]));
  unblock();
  await wait(() => calls === 5);
  await tick();
  assert.ok(states.every((s) => !s.length));
  assert.equal(calls, 5);
  second.mark(local(1));
  assert.deepEqual(states.at(-1), [local(1)]);
  second.sync(new Map());
  assert.deepEqual(states.at(-1), []);
  second.sync(files);
  second.stop();
  await tick();
  assert.equal(calls, 5);
  console.log(
    '通过：1000+100 增量检查、同源去重、四路限流、替换、移除、丢失恢复、短时重连、重复播放错误、过期结果与卸载。',
  );
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
