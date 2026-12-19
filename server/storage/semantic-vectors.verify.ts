import { LARGE_SCOPE_PREFIX } from '../../shared/vector-inference-contract.ts';
// Phase C verify: semantic vectors via sqlite-vec (server-side TopK search).
// Real SQLite + the real vec0 extension: upsert / search ranking / scope
// isolation / prune / clear, against a temporary HOME profile.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolateVerifyHome } from '../../shared/verify-home.ts';

function vector(seed: number): number[] {
  // Unit vector biased toward `seed`: cosine/L2 ranking is deterministic.
  const values = Array.from({ length: 512 }, (_, index) => Math.sin(seed * 1000 + index) * 0.05);
  values[seed % 512] = 1;
  const norm = Math.sqrt(values.reduce((sum, v) => sum + v * v, 0));
  return values.map((v) => v / norm);
}

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'occ-semantic-vec-verify-'));
  const restoreHome = isolateVerifyHome(root);
  const previousEnv = process.env.OPENCHATCUT_SQLITE_STORE;
  delete process.env.OPENCHATCUT_SQLITE_STORE;

  try {
    // Runtime profile is cached at module load; install the isolated HOME first.
    const { initializeSqliteProjectStore, resetSqliteStoreForTests } = await import('./sqlite-store.ts');
    const {
      clearSemanticVectors,
      publishSemanticVectors,
      pruneSemanticVectors,
      resetSemanticVectorsForTests,
      readVectorPage, searchSemanticVectors,
      semanticVectorsAvailable,
      upsertSemanticVectors,
    } = await import('./semantic-vectors.ts');

    assert.equal(semanticVectorsAvailable(), false, 'vectors wait for complete storage initialization');
    await initializeSqliteProjectStore();
    assert.equal(semanticVectorsAvailable(), true, 'the extension must load on this platform');

    // ── upsert two assets, one with multiple samples ──
    upsertSemanticVectors('project-a', 'asset-1', [
      { assetId: 'asset-1', sampleTime: 0, sourceRevision: 'rev-1', vector: vector(1) },
      { assetId: 'asset-1', sampleTime: 1, sourceRevision: 'rev-1', vector: vector(2) },
    ]);
    upsertSemanticVectors('project-a', 'asset-2', [
      { assetId: 'asset-2', sampleTime: 0, sourceRevision: 'rev-1', vector: vector(50) },
    ]);

    const large = LARGE_SCOPE_PREFIX + 'project-a';
    const embedding = [...vector(1), ...Array(256).fill(0)];
    const sample = { assetId: 'asset-1', sampleTime: 3, sourceRevision: 'rev-1', vector: embedding };
    const stage = large + '~next';
    upsertSemanticVectors(stage, sample.assetId, [{ ...sample, generation: 'attempt-a' }], true);
    upsertSemanticVectors(stage, sample.assetId, [{ ...sample, generation: 'attempt-b' }], true);
    assert.throws(() => publishSemanticVectors(stage, { 'asset-1': 'attempt-a' }), /changed/);
    assert.equal(publishSemanticVectors(stage, { 'asset-1': 'attempt-b' }).ok, true);
    const { sqliteReadEntry } = await import('./sqlite-store.ts');
    const pointer = await sqliteReadEntry('semantic-large:project-a');
    const published = (pointer.value as { generation: string }).generation;
    assert.ok(published);
    assert.throws(() => publishSemanticVectors(stage, { 'asset-1': 'attempt-b' }), /publication changed/);
    clearSemanticVectors(large);
    assert.deepEqual(await sqliteReadEntry('semantic-large:project-a'), pointer);
    assert.throws(() => upsertSemanticVectors(stage, sample.assetId, [{ ...sample,
      generation: 'late-attempt-a', sampleTime: 9 }], true), /already published/);
    assert.equal(searchSemanticVectors(stage, embedding, 1)[0]?.sampleTime, 3);
    pruneSemanticVectors(stage, [sample.assetId], new Map([[sample.assetId, 'rev-2']]));
    assert.deepEqual(readVectorPage({ scopeId: stage, assetIds: [sample.assetId], after: 0 }).manifest, []);
    assert.throws(() => publishSemanticVectors(stage, { 'asset-1': 'attempt-b' }, published), /index changed/);
    clearSemanticVectors(stage);
    assert.equal((await sqliteReadEntry('semantic-large:project-a')).found, false);
    assert.throws(() => upsertSemanticVectors('project-a', 'asset-1', [sample]));
    upsertSemanticVectors(large, 'asset-1', [sample]);
    assert.throws(() => searchSemanticVectors(large, vector(1), 1));
    assert.equal(searchSemanticVectors(large, embedding, 1)[0]?.sampleTime, 3);
    assert.equal(readVectorPage({ scopeId: large, assetIds: ['asset-1'], after: 0 }).records[0]?.vector.length, 768);
    clearSemanticVectors(large);
    assert.equal(searchSemanticVectors(large, embedding, 1).length, 0);
    assert.equal(searchSemanticVectors('project-a', vector(1), 1)[0]?.sampleTime, 0);

    // ── replace semantics: re-upserting an asset drops its old samples ──
    upsertSemanticVectors('project-a', 'asset-1', [
      { assetId: 'asset-1', sampleTime: 0, sourceRevision: 'rev-2', samplingKey: 'dense1', generation: '200-new', vector: vector(1) },
    ]);

    // ── search: query close to asset-1 → asset-1 first, distances ascending ──
    const page = readVectorPage({ scopeId: 'project-a', assetIds: ['asset-1'], after: 0 });
    assert.equal(page.records.length, 1);
    assert.deepEqual(page.records[0]!.vector, vector(1).map(Math.fround));
    assert.equal(page.records[0]!.generation, '200-new');
    assert.equal(readVectorPage({ scopeId: 'project-a', assetIds: ['asset-1'], after: 0,
      known: { 'asset-1': '200-new' } }).records.length, 0);
    assert.equal(page.records[0]!.samplingKey, 'dense1');
    assert.equal(page.records[0]!.sourceRevision, 'rev-2');
    upsertSemanticVectors('pages', 'a', Array.from({ length: 130 }, (_, i) => ({
      assetId: 'a', sourceRevision: 'rev', sampleTime: i, vector: vector(1),
    })));
    const request = { scopeId: 'pages', assetIds: ['a', 'b'], after: 0 };
    const first = readVectorPage(request);
    assert.equal(first.records.length, 128);
    const last = readVectorPage({ ...request, after: first.next! });
    assert.deepEqual(last.records.map(r => r.sampleTime), [128, 129]);
    assert.equal(last.next, null);
    const hits = searchSemanticVectors('project-a', vector(1), 10);
    assert.equal(hits.length, 2, 'both assets remain searchable');
    assert.equal(hits[0]!.assetId, 'asset-1', 'the nearest asset must rank first');
    assert.equal(hits[0]!.sourceRevision, 'rev-2', 'the replaced sample must win');
    assert.ok(hits[0]!.distance < hits[1]!.distance, 'distances must ascend');
    assert.equal(hits[1]!.assetId, 'asset-2');

    // ── scope isolation ──
    const otherScope = searchSemanticVectors('project-b', vector(1), 10);
    assert.equal(otherScope.length, 0, 'another scope must not see these vectors');

    // ── prune: stale model / missing asset / stale source revision ──
    upsertSemanticVectors('project-a', 'asset-3', [
      { assetId: 'asset-3', sampleTime: 0, sourceRevision: 'rev-old', vector: vector(3) },
    ]);
    const pruned = pruneSemanticVectors('project-a', ['asset-1', 'asset-3'],
      new Map([['asset-1', 'rev-2'], ['asset-3', 'rev-old']]));
    assert.equal(pruned.staleModelRemoved, false);
    assert.equal(pruned.staleSourceRemoved, false);
    assert.equal(searchSemanticVectors('project-a', vector(50), 10).some((h) => h.assetId === 'asset-2'), false,
      'a missing asset must be pruned');
    pruneSemanticVectors('project-a', ['asset-1', 'asset-3'],
      new Map([['asset-1', 'rev-2'], ['asset-3', 'rev-new']]));
    assert.equal(searchSemanticVectors('project-a', vector(3), 10).some((h) => h.assetId === 'asset-3'), false,
      'a stale source revision must be pruned');

    // ── input validation ──
    assert.throws(() => upsertSemanticVectors('project-a', 'asset-1', [
      { assetId: 'asset-1', sampleTime: 0, vector: [0.1] },
    ]), /invalid semantic vector sample/, 'short vectors must be rejected');
    assert.throws(() => searchSemanticVectors('bad scope!', vector(1), 10), /invalid semantic search/);

    // ── clear ──
    clearSemanticVectors('project-a');
    assert.equal(searchSemanticVectors('project-a', vector(1), 10).length, 0, 'clear must empty the scope');

    // ── reopen persistence ──
    upsertSemanticVectors('project-a', 'asset-1', [
      { assetId: 'asset-1', sampleTime: 0, sourceRevision: 'rev-3', vector: vector(7) },
    ]);
    resetSemanticVectorsForTests();
    resetSqliteStoreForTests();
    assert.equal(semanticVectorsAvailable(), false, 'readiness gates reopen after restart');
    process.env.OPENCHATCUT_SQLITE_STORE = '0';
    await initializeSqliteProjectStore();
    const reopened = searchSemanticVectors('project-a', vector(7), 10);
    assert.equal(reopened.length, 1, 'vectors must survive a connection reopen');
    assert.equal(reopened[0]!.assetId, 'asset-1');
    resetSemanticVectorsForTests();
    resetSqliteStoreForTests();

    console.log('✓ semantic-vectors verify: upsert/replace/search/scope-isolation/prune/clear/reopen all passed');
  } finally {
    (await import('./semantic-vectors.ts')).resetSemanticVectorsForTests();
    (await import('./sqlite-store.ts')).resetSqliteStoreForTests();
    if (previousEnv === undefined) delete process.env.OPENCHATCUT_SQLITE_STORE;
    else process.env.OPENCHATCUT_SQLITE_STORE = previousEnv;
    restoreHome();
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
