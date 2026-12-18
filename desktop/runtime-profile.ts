import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { RuntimeProfile } from '../server/runtime-profile.ts';

/** Run before importing the application bundle or consuming any persisted state. */
export function prepareDesktopEnvironment(
  packaged: boolean,
  env: NodeJS.ProcessEnv,
  smokeHome?: string,
): void {
  if (env.CC_SMOKE === '1') {
    if (!smokeHome) throw new Error('A smoke test requires a private home');
    env.HOME = env.USERPROFILE = smokeHome;
    env.OPENCHATCUT_DATA_DIR = smokeHome;
    env.OPENCHATCUT_DEV_PROFILE_ID = randomUUID();
    delete env.OPENCHATCUT_SETTINGS_FILE;
    delete env.OPENCHATCUT_RUN_RECOVERY_DB;
    delete env.AGENTEDITING_OPENCHATCUT_TOKEN;
    delete env.OPENCHATCUT_MCP_TOKEN;
    return;
  }
  const installedToken = env.AGENTEDITING_OPENCHATCUT_TOKEN?.trim();
  if (packaged && !env.OPENCHATCUT_DEV_PROFILE_ID && installedToken) {
    env.OPENCHATCUT_MCP_TOKEN = installedToken;
  }
}

interface ProfileScopedDesktopApp {
  readonly isPackaged: boolean;
  setPath(name: 'userData', path: string): void;
  requestSingleInstanceLock(): boolean;
}

export function resolveDesktopUserDataOverride(
  profile: RuntimeProfile,
  packaged: boolean,
): string | null {
  if (packaged || profile.mode !== 'isolated-dev') return null;
  return join(profile.rootDir, 'electron-user-data');
}

export function requestProfileScopedSingleInstanceLock(
  application: ProfileScopedDesktopApp,
  profile: RuntimeProfile,
): boolean {
  const userDataPath = resolveDesktopUserDataOverride(profile, application.isPackaged);
  if (userDataPath) application.setPath('userData', userDataPath);
  return application.requestSingleInstanceLock();
}
