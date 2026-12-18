import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const profileId = 'a4d463b2-33b1-4eca-a76a-ee0d5e65ddba';
const profilePath = (root: string) => join(root, '.agentediting', 'dev-profiles', profileId);

async function verifyEmbeddedStore(root: string): Promise<void> {
  const profileRoot = profilePath(root);
  // Embedded startup captures its runtime environment; load it only after isolating the fixture.
  const { startEmbeddedServer } = await import('./embedded-server.ts');
  const embedded = await startEmbeddedServer(join(root, 'dist'));
  // Reuse the storage module initialized by the isolated embedded startup, never the real profile.
  const { resetSqliteStoreForTests, sqliteStoreReady } = await import('../server/storage/sqlite-store.ts');
  const { resetRunRecoveryStoreForTest } = await import('../server/agent-runs/run-recovery-store.ts');
  const { resetSearchForTests } = await import('../server/storage/fulltext-search.ts');
  try {
    // Wait for the plugin's pending startup write before Windows removes its fixture.
    const { initXaiOauth } = await import('../server/xai-oauth-session.ts');
    await initXaiOauth();
    const { getKey } = await import('../server/keystore.ts');
    assert.equal(getKey('UI_SCALE'), '1.15', 'saved desktop profile settings must win over checkout defaults');
    const editorHeaders = {
      Origin: embedded.origin,
      'Sec-Fetch-Site': 'same-origin',
    };
    assert.equal(sqliteStoreReady(), true, 'embedded startup must initialize SQLite without an opt-in');
    // Isolated settings must work even if the installed editor's pointer is damaged.
    writeFileSync(join(root, '.agentediting', 'data-dir.json'), 'damaged');
    const settings = await fetch(`${embedded.origin}/api/keys`, { headers: editorHeaders });
    assert.equal(settings.status, 200, 'profile settings must ignore the installed storage pointer');
    const body = await settings.json() as { dataDir: string; models: Record<string, string> };
    assert.equal(body.dataDir, profileRoot);
    assert.equal(body.models.OPENCHATCUT_DATA_DIR, profileRoot);
    assert.equal(body.models.UI_SCALE, '1.15');
    const unauthorizedWrite = await fetch(`${embedded.origin}/api/project-store/entry`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ key: 'embedded-http-smoke', value: { ready: true } }),
    });
    assert.equal(unauthorizedWrite.status, 403, 'embedded project-store writes must require same-origin requests');

    const write = await fetch(`${embedded.origin}/api/project-store/entry`, {
      method: 'PUT',
      headers: { ...editorHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'embedded-http-smoke', value: { ready: true } }),
    });
    assert.equal(write.status, 200, 'embedded project-store must accept same-origin writes');
    const read = await fetch(`${embedded.origin}/api/project-store/entry?key=embedded-http-smoke`, {
      headers: editorHeaders,
    });
    assert.equal(read.status, 200, 'embedded project-store must expose persisted entries');
    const readBody = await read.json() as { found?: boolean; value?: { ready?: boolean } };
    assert.deepEqual(readBody, { found: true, value: { ready: true } });
  } finally {
    await new Promise<void>((resolve) => embedded.server.close(() => resolve()));
    resetSqliteStoreForTests();
    // The store's search index keeps its own connection; Windows cannot remove
    // the fixture directory while that file handle is open.
    resetSearchForTests();
    resetRunRecoveryStoreForTest();
  }
}

// On Windows, a native process spawned while loading the server can keep its
// working directory open. Wait for the fixture process to exit before cleanup.
if (process.argv[2] === '--embedded-fixture') {
  const root = process.cwd();
  assert.equal(process.env.OPENCHATCUT_DEV_PROFILE_ID, profileId);
  assert.equal(process.env.OPENCHATCUT_RUN_RECOVERY_DB, join(profilePath(root), 'run-recovery-v1.sqlite3'));
  await verifyEmbeddedStore(root);
} else {
  const root = mkdtempSync(join(tmpdir(), 'occ-embedded-project-store-'));
  try {
    const profileRoot = profilePath(root);
    mkdirSync(join(root, 'dist'), { recursive: true });
    mkdirSync(profileRoot, { recursive: true });
    writeFileSync(join(root, '.env.local'), 'UI_SCALE=1.25\n');
    writeFileSync(join(profileRoot, 'settings.env'), 'UI_SCALE=1.15\n');
    writeFileSync(join(root, 'dist', 'index.html'), '<!doctype html><title>AgentEditing</title>', { flush: true });
    execFileSync(process.execPath, [
      '--import', import.meta.resolve('tsx'), fileURLToPath(import.meta.url), '--embedded-fixture',
    ], {
      cwd: root, stdio: 'inherit', windowsHide: true, timeout: 60_000,
      env: {
        ...process.env, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
        OPENCHATCUT_DEV_PROFILE_ID: profileId, OPENCHATCUT_DATA_DIR: '',
        OPENCHATCUT_MCP_TOKEN: '', AGENTEDITING_OPENCHATCUT_TOKEN: '',
        OPENCHATCUT_RUN_RECOVERY_DB: join(profileRoot, 'run-recovery-v1.sqlite3'),
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  console.log('embedded-project-store-http.verify: automatic SQLite startup, auth, write, and read passed');
}
