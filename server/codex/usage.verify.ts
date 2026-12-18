import assert from 'node:assert/strict';
import { mapCodexUsage, readCodexUsage, readCodexAccount } from './usage.ts';
import { CodexRpcError } from './app-server.ts';

const weekly = { windowDurationMins: 10080, usedPercent: 58, resetsAt: 1800000000 };
const hourly = { windowDurationMins: 300, usedPercent: 32, resetsAt: null };
const result = mapCodexUsage({
  accountId: 'private', rateLimits: { limitId: 'other' },
  rateLimitsByLimitId: { codex: { primary: weekly, secondary: hourly, credits: 'private' } },
});
assert.equal(result.state, 'ready');
assert.deepEqual(result.windows, [
  { minutes: 300, remaining: 68, resetsAtMs: null },
  { minutes: 10080, remaining: 42, resetsAtMs: 1800000000000 },
]);
assert.ok(!JSON.stringify(result).includes('private'));
for (const usedPercent of [0, 100]) {
  const single = mapCodexUsage({ rateLimits: { secondary: { ...weekly, usedPercent } } });
  assert.equal(single.state, 'ready');
  assert.equal(single.windows.length, 1);
  assert.equal(single.windows[0].remaining, 100 - usedPercent);
}
for (const invalid of [null, {}, { usedPercent: 0 }, ...[null, NaN, -1, 101, '0'].map(usedPercent =>
  ({ ...hourly, usedPercent }))]) {
  assert.equal(mapCodexUsage({ rateLimits: { primary: invalid } }).state, 'unavailable');
}
assert.equal(mapCodexUsage({ rateLimits: { limitId: 'other', primary: hourly } }).state, 'unavailable');
const client = {
  usageSession: 'a',
  async request(method: string) {
    assert.equal(method, 'account/rateLimits/read');
    client.usageSession = 'b';
    return { rateLimits: { primary: hourly } };
  },
};
assert.equal((await readCodexUsage(client, 'a')).state, 'changed');
assert.equal((await readCodexUsage(client, 'a')).state, 'changed');
for (const code of [-32601, -1]) {
  const response = await readCodexUsage({
    usageSession: 'b', request: async () => { throw new CodexRpcError('account/rateLimits/read', code); },
  }, 'b');
  assert.deepEqual(response, { state: code === -32601 ? 'unavailable' : 'failed' });
}
// A login notification may be processed before the old RPC continuation runs.
let reads = 0;
const switching = {
  usageSession: 'a',
  async request() {
    reads++;
    const email = this.usageSession + '@example.org';
    this.usageSession = 'b';
    return { account: { type: 'chatgpt', email, planType: 'plus' } };
  },
};
const snapshot = await readCodexAccount(switching);
assert.equal(reads, 2);
assert.equal(snapshot.account?.email, 'b@example.org');
assert.equal(snapshot.usageSession, 'b');
let changing = 'a';
await assert.rejects(readCodexAccount({
  get usageSession() { return changing; },
  async request() {
    changing += 'x';
    return { account: null };
  },
}), /changed/);
console.log('Codex quota normalization, privacy, stale sessions and failures passed');
