// Explicit integration test. The real CLI sees a disposable home only.
// Credential writes are in memory and never reach the Windows user profile.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveCodexCli } from '../codex/installation.ts';
import { manageCodexRegistration } from './codex-registration.ts';
import type { CodexReport, Credential } from '../../shared/mcp-connection.ts';

if (process.argv.includes('--if-available') && (process.platform !== 'win32' || !await resolveCodexCli())) {
  console.log('SKIP Codex registration integration requires Windows and the Codex CLI');
  process.exit(0);
}
const root = await mkdtemp(join(tmpdir(), 'ae-codex-isolated-'));
process.env.USERPROFILE = process.env.HOME = root;
process.env.CODEX_HOME = join(root, 'custom');
const path = join(process.env.CODEX_HOME, 'config.toml');
const independent = '[mcp_servers.keep_me]\nurl = "http://127.0.0.1:51783/mcp"\ntool_timeout_sec = 187\n';
const token = randomUUID();
const address = 'http://127.0.0.1:5199/api/external-mcp/mcp';
let saved: Credential = 'missing';
let fail = false;
function run(action: string, report?: CodexReport) {
  return manageCodexRegistration(address, token, false, {
    action, revision: report?.revision, expectedAction: report?.action, expectedCredential: report?.userCredential,
  }, async (variable, value, op) => {
    assert.equal(variable, 'AGENTEDITING_OPENCHATCUT_TOKEN');
    assert.equal(value, token);
    if (op === 'create') {
      if (fail) throw Error('simulated write failure');
      saved = 'matching';
    }
    return saved;
  });
}

const missingHome = await run('inspect');
assert.equal(missingHome.action, 'initialize');
await assert.rejects(stat(process.env.CODEX_HOME), { code: 'ENOENT' });
const initialized = await run('apply', missingHome);
assert.equal(initialized.action, 'register');
assert.equal(saved, 'missing');
assert((await stat(process.env.CODEX_HOME)).isDirectory());
await writeFile(path, independent);
const blankWorkspace = join(root, 'empty');
await mkdir(blankWorkspace);
const blank = await manageCodexRegistration(address, token, false, { action: 'inspect', workspace: blankWorkspace }, async () => 'missing');
assert.equal(blank.action, 'register');
assert.equal(blank.userCredential, 'missing', 'empty project must use the proposed global credential');
const initial = await run('inspect');
assert(initial.cli && initial.version && initial.customHome);
assert.equal(initial.action, 'register');
fail = true;
await assert.rejects(run('apply', initial), /simulated write failure/);
const partial = await run('inspect');
assert.equal(partial.action, 'credential');
assert.equal(partial.canUndo, true);
fail = false;
const connected = await run('apply', partial);
assert(connected.canUndo && connected.action === 'none');
assert(!JSON.stringify(connected).includes(token));
assert(!(await readFile(path, 'utf8')).includes(token));
await assert.rejects(run('apply', initial), /preview changed/);
const sharedConfig = join(blankWorkspace, '.codex', 'config.toml');
await mkdir(join(blankWorkspace, '.codex'));
const sharedEntry = '[mcp_servers.openchatcut]\nurl = "' + address + '"\nbearer_token_env_var = "AGENTEDITING_OPENCHATCUT_TOKEN"\n';
await writeFile(sharedConfig, sharedEntry);
const undone = await run('undo', connected);
assert.equal(await readFile(sharedConfig, 'utf8'), sharedEntry);
assert.equal(undone.global, 'missing');
assert.equal(saved, 'matching', 'other workspaces may depend on the shared credential');
assert.match(await readFile(path, 'utf8'), /tool_timeout_sec = 187/);
const workspace = join(root, 'trusted workspace');
await mkdir(join(workspace, '.codex'), { recursive: true });
await mkdir(join(workspace, '.git'));
await writeFile(path, independent + '\n[projects.' + JSON.stringify(workspace) + ']\ntrust_level = "trusted"\n');
const registered = await run('apply', await run('inspect'));
const projectConfig = join(workspace, '.codex', 'config.toml');
await writeFile(projectConfig, sharedEntry);
const afterUndo = await manageCodexRegistration(address, token, false,
  { action: 'undo', workspace, revision: registered.revision },
  async (_, __, op) => { assert.equal(op, 'read'); return saved; });
assert.equal(afterUndo.global, 'missing');
assert.equal(afterUndo.workspace, 'matching');
assert.equal(afterUndo.userCredential, 'matching');
assert.equal(await readFile(projectConfig, 'utf8'), sharedEntry);
const secondRegistration = await run('apply', await run('inspect'));
await writeFile(projectConfig, '[mcp_servers.openchatcut]\nurl = "' + address + '"\nbearer_token_env_var = "OPENCHATCUT_MCP_TOKEN"\n');
const scoped = await manageCodexRegistration(address, token, false, { action: 'inspect', workspace },
  async name => name === 'OPENCHATCUT_MCP_TOKEN' ? 'different' : 'matching');
assert.equal(scoped.workspace, 'matching');
assert(afterUndo.workspaceRevision && scoped.workspaceRevision !== afterUndo.workspaceRevision,
  'matching entries with different workspace configuration must invalidate prior checks');
assert.equal(scoped.globalVariable, 'AGENTEDITING_OPENCHATCUT_TOKEN');
assert.equal(scoped.variable, 'OPENCHATCUT_MCP_TOKEN');
assert.equal(scoped.userCredential, 'different', 'credentials must match the selected workspace variable');
assert.equal(scoped.action, 'none');
await writeFile(projectConfig, '[mcp_servers.openchatcut]\nurl = "http://127.0.0.1:5200/api/external-mcp/mcp"\n');
const clash = await manageCodexRegistration(address, token, false, { action: 'inspect', workspace }, async () => 'matching');
assert.equal(clash.workspace, 'different');
assert.equal(clash.action, 'none');
await writeFile(projectConfig, '[mcp_servers.openchatcut]\nurl = "' + address + '"\nbearer_token_env_var = "AGENTEDITING_OPENCHATCUT_TOKEN"\ndisabled_tools = ["target_project"]\n');
const restricted = await manageCodexRegistration(address, token, false, { action: 'inspect', workspace }, async () => 'matching');
assert.deepEqual(restricted.blockedTools, ['target_project']);
assert.equal(restricted.action, 'none');
const again = secondRegistration;
await writeFile(path, (await readFile(path, 'utf8')) + '\n# user edit\n');
await assert.rejects(run('undo', again), /preview changed/);
assert.equal((await run('inspect')).canUndo, false);
assert.match(await readFile(path, 'utf8'), /# user edit/);
console.log('Codex isolated integration passed', initial.version, 'partial repair, idempotence, undo and drift protection');
