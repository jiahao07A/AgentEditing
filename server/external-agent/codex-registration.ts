import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { codexCommand } from '../codex/command.ts';
import { inspectCodexInstallation } from '../codex/installation.ts';
import {
  installedMcpVariable, devMcpVariable, requiredHandoffTools,
  type CodexReport, type Registration, type Credential,
} from '../../shared/mcp-connection.ts';

const execute = promisify(execFile);
const legacy = 'OPENCHATCUT_MCP_TOKEN';
const accepted = [installedMcpVariable, legacy, devMcpVariable];
type Entry = {
  name: string;
  enabled: boolean;
  enabled_tools?: string[] | null;
  disabled_tools?: string[] | null;
  transport: {
    type: string;
    url?: string;
    bearer_token_env_var?: string | null;
    http_headers_helper?: string | null;
    http_headers?: Record<string, string> | null;
    env_http_headers?: Record<string, string> | null;
  };
};
type Inspection = { state: Registration; variable: string | null; blockedTools?: string[]; headerHelper?: boolean };

function sameLocalEndpoint(value: unknown, endpoint: string): boolean {
  if (typeof value !== 'string') return false;
  try {
    const actual = new URL(value);
    const target = new URL(endpoint);
    if (actual.username || actual.password || actual.hash) return false;
    // Legacy setup used localhost. Treat only documented loopback aliases
    // and exposure switches as equivalent, never another port or path.
    if (actual.hostname === 'localhost') actual.hostname = '127.0.0.1';
    if (target.hostname === 'localhost') target.hostname = '127.0.0.1';
    return actual.origin === target.origin && actual.pathname === target.pathname
      && ['', '?toolExposure=full', '?toolExposure=progressive'].includes(actual.search);
  } catch {
    return false;
  }
}

export function inspectEntry(entries: unknown, dev: boolean, endpoint: string, workspaceSelected = false): Inspection {
  if (!Array.isArray(entries) || !entries.every(e => typeof e?.name === 'string')) throw Error('Invalid inventory');
  const entry: Entry | undefined = entries.find(e => e.name === (dev ? 'agentediting-dev' : 'openchatcut'));
  if (!entry) return { state: 'missing', variable: null };
  const variable = entry.transport?.bearer_token_env_var;
  const known = variable && accepted.includes(variable) ? variable : null;
  // The CLI redacts the helper command. Inspect its presence only. Never run it
  // during inspection or infer a successful connection from configuration.
  const helper = entry.transport?.http_headers_helper;
  const headerHelper = dev && workspaceSelected && variable == null
    && typeof helper === 'string' && !!helper.trim()
    && [entry.transport.http_headers, entry.transport.env_http_headers].every(headers =>
      !Object.keys(headers ?? {}).some(key => key.toLowerCase() === 'authorization'));
  const matching = entry.transport?.type === 'streamable_http' && sameLocalEndpoint(entry.transport.url, endpoint)
    && (dev ? known === devMcpVariable || headerHelper : known === installedMcpVariable || known === legacy);
  const blockedTools = requiredHandoffTools.filter(name =>
    (Array.isArray(entry.enabled_tools) && !entry.enabled_tools.includes(name))
    || entry.disabled_tools?.includes(name));
  return {
    state: entry.enabled === false ? 'disabled' : matching ? 'matching' : 'different',
    variable: known, blockedTools, ...(headerHelper && matching ? { headerHelper: true } : {}),
  };
}

export function registrationAction(
  dev: boolean, global: Registration, variable: string | null, credential: Credential, workspace: Registration,
): CodexReport['action'] {
  if (dev || (workspace !== 'unknown' && workspace !== global)) return 'none';
  if (credential === 'different' || credential === 'unknown') return 'none';
  if (global === 'missing') return 'register';
  return global === 'matching' && variable === installedMcpVariable && credential === 'missing' ? 'credential' : 'none';
}

function credential(value: string | undefined, token: string): Credential {
  return !value ? 'missing' : value === token ? 'matching' : 'different';
}

async function cli(bin: string, home: string, cwd: string, args: string[]) {
  const command = codexCommand(bin, args);
  const { stdout } = await execute(command.executable, command.args, {
    encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: command.windowsVerbatimArguments,
    timeout: 15_000, maxBuffer: 2_000_000, cwd, env: { ...process.env, CODEX_HOME: home },
  });
  return stdout;
}

// Never emit the value or interpolate it into a shell command. Only create an
// absent user variable. Other workspaces may start using it at any time.
async function windowsCredential(variable: string, token: string, op: 'read' | 'create'): Promise<Credential> {
  if (process.platform !== 'win32' || !accepted.includes(variable)) return 'unknown';
  const script = [
    "$ErrorActionPreference='Stop'",
    "$name=$env:AE_MCP_NAME",
    "$v=[Environment]::GetEnvironmentVariable($name,'User')",
    "if ($env:AE_MCP_OP -eq 'create' -and $null -eq $v) { [Environment]::SetEnvironmentVariable($name,$env:AE_MCP_VALUE,'User'); 'created'; exit }",
    "if ($null -eq $v) { 'missing' } elseif ($v -ceq $env:AE_MCP_VALUE) { 'matching' } else { 'different' }",
  ].join('; ');
  const bin = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await execute(bin, ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, timeout: 12_000, encoding: 'utf8',
    env: { ...process.env, AE_MCP_NAME: variable, AE_MCP_VALUE: token, AE_MCP_OP: op },
  });
  const result = stdout.trim();
  if (op === 'create' && result === 'created') return 'matching';
  if (op === 'read' && (result === 'matching' || result === 'missing' || result === 'different')) return result;
  throw Error('credential changed');
}

async function revision(home: string) {
  const config = await readFile(join(home, 'config.toml')).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  return createHash('sha256').update(home).update(config ?? '<absent>').digest('hex');
}

type Receipt = { revision: string };
let receipt: Receipt | undefined;
let writing = false;

export async function manageCodexRegistration(
  endpoint: string, token: string, dev: boolean, request: Record<string, unknown>,
  credentialStore: typeof windowsCredential = windowsCredential,
): Promise<CodexReport> {
  const changing = request.action === 'apply' || request.action === 'undo';
  if (changing && (dev || writing || process.platform !== 'win32')) throw Error('read only');
  if (changing) writing = true;
  try {
    const install = await inspectCodexInstallation();
    const defaultHome = join(homedir(), '.codex');
    const home = resolve(process.env.CODEX_HOME?.trim() || defaultHome);
    const workspace = typeof request.workspace === 'string' && request.workspace ? request.workspace : null;
    if (workspace && (!isAbsolute(workspace) || /^[\\/]{2}/.test(workspace))) throw Error('local workspace required');
    const workspaceRevision = workspace ? await revision(join(workspace, '.codex')) : undefined;
    const bin = install.path;
    const exists = await stat(home).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (exists && !exists.isDirectory()) throw Error('invalid configuration directory');
    if (!exists) {
      const canInitialize = !dev && process.platform === 'win32' && !!bin && !!install.version
        && !/^[\\/]{2}/.test(home);
      const emptyRevision = await revision(home);
      if (changing) {
        if (!canInitialize || request.action !== 'apply' || request.expectedAction !== 'initialize'
          || request.revision !== emptyRevision) throw Error('preview changed');
        await mkdir(home, { recursive: true, mode: 0o700 });
        // Re-inspect policy and workspace overrides. Registration needs its
        // own preview; creating a directory must never write a credential.
        return await manageCodexRegistration(endpoint, token, dev, { action: 'inspect', workspace }, credentialStore);
      }
      return {
        version: install.version, cli: !!bin, customHome: home !== resolve(defaultHome), configHome: home,
        global: 'missing', workspace: 'unknown', variable: null, globalVariable: null,
        blockedTools: [], processCredential: 'unknown', userCredential: 'unknown',
        action: canInitialize ? 'initialize' : 'none', canUndo: false, revision: emptyRevision, workspaceRevision,
      };
    }
    const inspect = async (cwd: string, selected = false): Promise<Inspection> => {
      if (bin) {
        try {
          const alias = dev ? 'agentediting-dev' : 'openchatcut';
          const entry = JSON.parse(await cli(bin, home, cwd, ['mcp', 'get', alias, '--json']));
          if (entry?.name === alias) return inspectEntry([entry], dev, endpoint, selected);
        } catch {
          // Missing entries and malformed configs both exit non-zero. Only
          // a successful inventory may authorize adding a new global entry.
          try {
            return inspectEntry(JSON.parse(await cli(bin, home, cwd, ['mcp', 'list', '--json'])), dev, endpoint, selected);
          } catch { /* Unknown must never fall through to a write. */ }
        }
      }
      return { state: 'unknown', variable: null };
    };
    const before = await revision(home);
    const [global, project] = await Promise.all([inspect(homedir()), workspace ? inspect(workspace, true) : null]);
    const globalVariable = global.variable ?? (global.state === 'missing' ? (dev ? devMcpVariable : installedMcpVariable) : null);
    const variable = project && project.state !== 'missing' ? project.variable : globalVariable;
    const blockedTools = (project ?? global).blockedTools ?? [];
    const readUser = async (name: string | null): Promise<Credential> =>
      dev || !name || name === devMcpVariable ? 'unknown'
        : credentialStore(name, token, 'read').catch(() => 'unknown' as const);
    const [user, workspaceUser] = await Promise.all([
      readUser(globalVariable), variable === globalVariable ? null : readUser(variable),
    ]);
    const action = !blockedTools.length && process.platform === 'win32' && !!install.version && (!workspace || (project && project.state !== 'unknown' && project.variable === global.variable))
      ? registrationAction(dev, global.state, global.variable, user, project?.state ?? 'unknown') : 'none';
    const canUndo = !dev && receipt?.revision === before
      && global.state === 'matching' && global.variable === installedMcpVariable;
    if (!changing) {
      return {
        version: install.version, cli: !!bin, customHome: home !== resolve(defaultHome), configHome: home,
        global: global.state, workspace: project?.state ?? 'unknown', variable, globalVariable, blockedTools,
        workspaceHeaderHelper: project?.headerHelper === true,
        processCredential: variable ? credential(process.env[variable], token) : 'unknown',
        userCredential: workspaceUser ?? user, action, canUndo, revision: before, workspaceRevision,
      };
    }
    if (!bin || before !== request.revision || before !== await revision(home)) throw Error('preview changed');
    if (request.action === 'undo') {
      if (!canUndo || !receipt) throw Error('cannot undo');
      // A user-scoped credential is shared, even when it was created here.
      // Only the new global registration has a verifiable ownership receipt.
      await cli(bin, home, homedir(), ['mcp', 'remove', 'openchatcut']);
      receipt = undefined;
    } else {
      if (action === 'none' || action !== request.expectedAction || user !== request.expectedCredential) throw Error('preview changed');
      if (action === 'register') {
        await cli(bin, home, homedir(), ['mcp', 'add', 'openchatcut', '--url', endpoint, '--bearer-token-env-var', installedMcpVariable]);
        receipt = { revision: await revision(home) };
      }
      if (user === 'missing') {
        await credentialStore(installedMcpVariable, token, 'create');
      }
    }
    const result = await manageCodexRegistration(endpoint, token, dev, { action: 'inspect', workspace }, credentialStore);
    if (request.action === 'undo' && result.global !== 'missing') throw Error('undo verification failed');
    if (request.action === 'apply' && (result.global !== 'matching' || result.userCredential !== 'matching'
      || (workspace && result.workspace !== 'matching'))) {
      throw Error('registration verification failed');
    }
    return result;
  } finally {
    if (changing) writing = false;
  }
}
