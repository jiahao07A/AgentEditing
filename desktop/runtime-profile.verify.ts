import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { DEV_PROFILE_ID_ENV, resolveRuntimeProfile } from '../server/runtime-profile.ts';
import {
  prepareDesktopEnvironment,
  requestProfileScopedSingleInstanceLock,
  resolveDesktopUserDataOverride,
} from './runtime-profile.ts';

const homeDir = resolve('desktop-runtime-profile-fixtures', 'home');
const cwd = resolve('desktop-runtime-profile-fixtures', 'checkout');
const profileA = resolveRuntimeProfile({
  [DEV_PROFILE_ID_ENV]: '11111111-1111-4111-8111-111111111111',
}, { homeDir, cwd });
const profileB = resolveRuntimeProfile({
  [DEV_PROFILE_ID_ENV]: '22222222-2222-4222-8222-222222222222',
}, { homeDir, cwd });
const defaultProfile = resolveRuntimeProfile({}, { homeDir, cwd });

const profileAUserData = resolveDesktopUserDataOverride(profileA, false);
const profileBUserData = resolveDesktopUserDataOverride(profileB, false);
assert.equal(profileAUserData, join(profileA.rootDir, 'electron-user-data'));
assert.equal(profileBUserData, join(profileB.rootDir, 'electron-user-data'));
assert.notEqual(profileAUserData, profileBUserData, 'worktree desktop profiles must not share Chromium state');
assert.equal(resolveDesktopUserDataOverride(defaultProfile, false), null, 'shared development keeps Electron defaults');
assert.equal(resolveDesktopUserDataOverride(profileA, true), null, 'packaged Electron ignores development profiles');

const installedEnv = {
  AGENTEDITING_OPENCHATCUT_TOKEN: 'installed-only',
  OPENCHATCUT_MCP_TOKEN: 'legacy-only',
};
const devEnv = { ...installedEnv, OPENCHATCUT_DEV_PROFILE_ID: profileA.id };
prepareDesktopEnvironment(true, installedEnv);
assert.equal(installedEnv.OPENCHATCUT_MCP_TOKEN, 'installed-only',
  'the installed AgentEditing identity must win over a legacy editor override');
prepareDesktopEnvironment(false, devEnv);
assert.equal(devEnv.OPENCHATCUT_MCP_TOKEN, 'legacy-only', 'the profile-specific token must win in development');

for (const packaged of [false, true]) {
  const smoke: NodeJS.ProcessEnv = {
    ...installedEnv, CC_SMOKE: '1', OPENCHATCUT_DATA_DIR: defaultProfile.rootDir,
    OPENCHATCUT_DEV_PROFILE_ID: profileA.id, OPENCHATCUT_SETTINGS_FILE: defaultProfile.keystorePath,
    OPENCHATCUT_RUN_RECOVERY_DB: join(defaultProfile.rootDir, 'run-recovery-v1.sqlite3'),
  };
  const smokeHome = resolve('desktop-runtime-profile-fixtures', 'smoke');
  prepareDesktopEnvironment(packaged, smoke, smokeHome);
  const smokeProfile = resolveRuntimeProfile(smoke, { homeDir: smoke.USERPROFILE, cwd });
  assert.equal(smokeProfile.rootDir, smokeHome, 'smoke must not open an inherited project store');
  assert.equal(smokeProfile.mode, 'isolated-dev');
  assert.notEqual(smokeProfile.id, profileA.id, 'smoke must not reuse the dev port or token');
  assert.equal(smokeProfile.keystorePath, join(smokeHome, 'settings.env'));
  assert.equal(smoke.HOME, smokeHome);
  assert.equal(smoke.USERPROFILE, smokeHome);
  assert.equal(smoke.OPENCHATCUT_RUN_RECOVERY_DB, undefined, 'smoke must not write to an inherited recovery database');
  assert.equal(smoke.OPENCHATCUT_MCP_TOKEN, undefined);
  assert.equal(smoke.AGENTEDITING_OPENCHATCUT_TOKEN, undefined);
}

const calls: string[] = [];
let assignedUserData: string | null = null;
const acquired = requestProfileScopedSingleInstanceLock({
  isPackaged: false,
  setPath(name, path) {
    calls.push(`setPath:${name}`);
    assignedUserData = path;
  },
  requestSingleInstanceLock() {
    calls.push('requestSingleInstanceLock');
    return true;
  },
}, profileA);

assert.equal(acquired, true);
assert.equal(assignedUserData, profileAUserData);
assert.deepEqual(
  calls,
  ['setPath:userData', 'requestSingleInstanceLock'],
  'profile userData must be configured before acquiring the singleton lock',
);

console.log('desktop runtime profile: OK');
