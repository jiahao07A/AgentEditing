import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEV_PROFILE_METADATA,
  loadOrCreateDevProfile,
  profileChildEnvironment,
  resolveDevHeadlessShell,
} from './dev-profile.mjs';

const UUID_A = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const UUID_B = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const fixture = await mkdtemp(join(tmpdir(), 'openchatcut-dev-profile-'));

async function fixturePaths(name) {
  const root = join(fixture, name);
  const gitDir = join(root, 'git-dir');
  const repoRoot = join(root, 'checkout');
  const homeDir = join(root, 'home');
  await Promise.all([
    mkdir(gitDir, { recursive: true }),
    mkdir(repoRoot, { recursive: true }),
    mkdir(homeDir, { recursive: true }),
  ]);
  return { gitDir, repoRoot, homeDir };
}

async function expectInvalid(paths, value, pattern) {
  const metadataPath = join(paths.gitDir, DEV_PROFILE_METADATA);
  await writeFile(metadataPath, value, { mode: 0o600 });
  await assert.rejects(
    loadOrCreateDevProfile({ ...paths, randomId: () => UUID_A }),
    pattern,
  );
}

try {
  const { scripts } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  for (const entry of ['dev', 'desktop:dev']) {
    assert.equal(scripts[entry + ':shared'], scripts[entry],
      'legacy ' + entry + ':shared must launch the same isolated profile as ' + entry);
  }
  const stablePaths = await fixturePaths('stable');
  const first = await loadOrCreateDevProfile({ ...stablePaths, randomId: () => UUID_A });
  const reused = await loadOrCreateDevProfile({ ...stablePaths, randomId: () => UUID_B });
  assert.equal(first.id, UUID_A);
  assert.deepEqual(reused, first);
  assert.equal(first.rootDir, join(stablePaths.homeDir, '.agentediting', 'dev-profiles', UUID_A));
  assert.deepEqual(
    JSON.parse(await readFile(join(stablePaths.gitDir, DEV_PROFILE_METADATA), 'utf8')),
    { version: 1, profileId: UUID_A, repoRoot: stablePaths.repoRoot },
  );
  await writeFile(
    first.keystorePath,
    "OPENAI_API_KEY='profile#secret'\nLLM_BASE_URL=https://example.test/\\$route\nASSEMBLYAI_API_KEY=\n",
    { mode: 0o600 },
  );
  const childEnvironment = await profileChildEnvironment(first, {
    OPENAI_API_KEY: 'checkout-secret',
    UNRELATED: 'inherited',
    AGENTEDITING_OPENCHATCUT_TOKEN: 'desktop-only',
    OPENCHATCUT_MCP_TOKEN: 'desktop-only',
    OPENCHATCUT_DEV_PROFILE_ID: UUID_B,
    OpenChatCut_Dev_Profile_Id: UUID_B,
    OPENCHATCUT_DATA_DIR: join(stablePaths.homeDir, 'installed'),
    OpenChatCut_Data_Dir: join(stablePaths.homeDir, 'other'),
    OPENCHATCUT_SETTINGS_FILE: join(stablePaths.homeDir, 'installed', 'settings.env'),
    OPENCHATCUT_SKILLS_DIR: join(stablePaths.homeDir, 'installed', 'skills'),
    OpenChatCut_Run_Recovery_Db: join(stablePaths.homeDir, 'installed', 'run-recovery-v1.sqlite3'),
    OpenChatCut_Mcp_Token: 'inherited',
    AgentEditing_OpenChatCut_Token: 'inherited',
    ASSEMBLYAI_API_KEY: 'checkout-transcription-secret',
  });
  assert.equal(childEnvironment.OPENAI_API_KEY, 'profile#secret');
  assert.equal(childEnvironment.LLM_BASE_URL, 'https://example.test/$route');
  assert.equal(childEnvironment.UNRELATED, 'inherited');
  assert.equal(childEnvironment.AGENTEDITING_OPENCHATCUT_TOKEN, undefined);
  assert.equal(childEnvironment.OPENCHATCUT_MCP_TOKEN, undefined, 'development must not reuse the installed MCP identity');
  assert.equal(childEnvironment.ASSEMBLYAI_API_KEY, '',
    'an isolated empty-value tombstone must suppress an inherited checkout secret');
  assert.equal(childEnvironment.OPENCHATCUT_DEV_PROFILE_ID, UUID_A);
  const profileKeys = Object.keys(childEnvironment).filter((name) =>
    /^(?:OPENCHATCUT_(?:DEV_PROFILE_ID|DATA_DIR|SETTINGS_FILE|SKILLS_DIR|RUN_RECOVERY_DB|MCP_TOKEN)|AGENTEDITING_OPENCHATCUT_TOKEN)$/i.test(name));
  assert.deepEqual(profileKeys, ['OPENCHATCUT_DEV_PROFILE_ID'],
    'a checkout must not inherit installed paths or a case variant of the desktop identity');
  await writeFile(first.keystorePath, 'OPENCHATCUT_MCP_TOKEN=profile-only\n');
  const explicit = await profileChildEnvironment(first, { OPENCHATCUT_MCP_TOKEN: 'other' });
  assert.equal(explicit.OPENCHATCUT_MCP_TOKEN, 'profile-only');

  const shellExecutable = join(fixture, 'headless-shell');
  await writeFile(shellExecutable, 'test shell', { mode: 0o755 });
  let browserResolutionCalls = 0;
  const resolveCachedBrowser = async (options) => {
    browserResolutionCalls += 1;
    assert.equal(options.chromeMode, 'headless-shell');
    assert.equal(options.logLevel, 'error');
    return { type: 'local-puppeteer-browser', path: shellExecutable };
  };
  assert.equal(
    await resolveDevHeadlessShell({}, resolveCachedBrowser),
    shellExecutable,
    'Remotion-approved executable headless shell is reused',
  );
  const discoveredShellEnvironment = await profileChildEnvironment(first, {}, resolveCachedBrowser);
  assert.equal(discoveredShellEnvironment.CC_BROWSER_EXECUTABLE, shellExecutable);
  const explicitShellEnvironment = await profileChildEnvironment(first, {
    CC_BROWSER_EXECUTABLE: '/explicit/headless-shell',
  }, async () => {
    assert.fail('explicit browser configuration must bypass Remotion resolution');
  });
  assert.equal(
    explicitShellEnvironment.CC_BROWSER_EXECUTABLE,
    '/explicit/headless-shell',
    'an explicit browser executable remains authoritative',
  );
  assert.equal(browserResolutionCalls, 2);
  assert.equal(
    await resolveDevHeadlessShell({}, async (options) => {
      options.onBrowserDownload({ chromeMode: 'headless-shell' });
      return { type: 'no-browser' };
    }),
    undefined,
    'missing or version-mismatched caches fall back without starting a download',
  );
  if (process.platform !== 'win32') {
    await chmod(shellExecutable, 0o644);
    assert.equal(
      await resolveDevHeadlessShell({}, resolveCachedBrowser),
      undefined,
      'a non-executable cache entry is never injected',
    );
  }
  if (process.platform !== 'win32') {
    assert.equal((await stat(first.metadataPath)).mode & 0o777, 0o600);
    assert.equal((await stat(first.rootDir)).mode & 0o777, 0o700);
    assert.equal((await stat(join(first.rootDir, 'electron-user-data'))).mode & 0o777, 0o700);
    assert.equal((await stat(join(first.rootDir, 'project-store-auth-v1'))).mode & 0o777, 0o700);
    assert.equal((await stat(join(first.rootDir, 'media', 'uploads'))).mode & 0o777, 0o700);
  }

  const concurrentPaths = await fixturePaths('concurrent');
  const [left, right] = await Promise.all([
    loadOrCreateDevProfile({ ...concurrentPaths, randomId: () => UUID_A }),
    loadOrCreateDevProfile({ ...concurrentPaths, randomId: () => UUID_B }),
  ]);
  assert.equal(left.id, right.id);
  assert.ok(left.id === UUID_A || left.id === UUID_B);

  await expectInvalid(await fixturePaths('corrupt'), '{not-json', /not valid JSON/);
  await expectInvalid(
    await fixturePaths('partial'),
    JSON.stringify({ version: 1, profileId: UUID_A }),
    /expected only version, profileId, and repoRoot/,
  );
  await expectInvalid(
    await fixturePaths('traversal'),
    JSON.stringify({ version: 1, profileId: '../escape', repoRoot: join(fixture, 'traversal', 'checkout') }),
    /invalid profileId/,
  );

  // Windows editors save CRLF; every line of a hand-edited settings.env must still parse.
  const crlf = await loadOrCreateDevProfile({ ...(await fixturePaths('crlf')), randomId: () => UUID_A });
  await writeFile(
    crlf.keystorePath,
    'OPENCHATCUT_H264_ENCODER=libx264\r\nOPENAI_API_KEY=crlf-secret\r\n',
    { mode: 0o600 },
  );
  const crlfEnvironment = await profileChildEnvironment(crlf, {}, async () => {
    throw new Error('the headless-shell lookup is not under test here');
  });
  assert.equal(crlfEnvironment.OPENCHATCUT_H264_ENCODER, 'libx264');
  assert.equal(crlfEnvironment.OPENAI_API_KEY, 'crlf-secret');

  const movedPaths = await fixturePaths('moved');
  await loadOrCreateDevProfile({ ...movedPaths, randomId: () => UUID_A });
  await assert.rejects(
    loadOrCreateDevProfile({
      ...movedPaths,
      repoRoot: join(fixture, 'other-checkout'),
      randomId: () => UUID_B,
    }),
    /repoRoot changed.*Remove that file to regenerate/s,
  );
} finally {
  await rm(fixture, { recursive: true, force: true });
}
