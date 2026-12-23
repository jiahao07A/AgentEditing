import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fullMcpTools } from './mcp-tool-catalog.ts';
import { initialMcpToolExposure, projectMcpToolExposure } from './mcp-tool-exposure.ts';
import { MCP_CONTROL_TOOL_NAMES } from './mcp-controls.ts';
import { registerEditor, resetExternalAgentBrokerForTest } from './broker.ts';
import { bindBrowserForCall, targetMcpProject, type McpBindingSession } from './mcp-binding.ts';
import { beginMcpCheck, readMcpCheck, acceptMcpCheck } from './mcp-checks.ts';
import { projectPage } from './mcp-projects.ts';
import { projectMcpReply, mcpToolError } from './mcp-result.ts';

test('offline progressive has a usable discovery path without expanding authority', () => {
  const tools = fullMcpTools();
  const projected = projectMcpToolExposure(initialMcpToolExposure('progressive'), tools, MCP_CONTROL_TOOL_NAMES);
  assert(projected.some(t => t.name === 'move_item'));
  assert.deepEqual(projected, tools);
});

test('requireBrowser refuses unopened B while A is online, never touches offline store', async () => {
  resetExternalAgentBrokerForTest();
  await registerEditor('A', 'editor-a', 'rev-a', []);
  const session: McpBindingSession = { binding: null, id: 'probe', offline: null, staleReason: null };
  const url = 'http://127.0.0.1:5200/#/editor/B';
  try {
    await assert.rejects(targetMcpProject(session, 'B', url, true), error => {
      const result = mcpToolError(error);
      assert.equal(result.code, 'EDITOR_REQUIRED');
      assert.equal(result.editorUrl, url);
      return true;
    });
    assert.equal(session.offline, null);
    assert.equal(session.binding, null);
    assert.throws(() => bindBrowserForCall(session, undefined),
      error => mcpToolError(error).code === 'TARGET_REQUIRED',
      'a failed explicit target must never fall back to the only open project');
    assert.equal(session.binding, null);
    const pending = targetMcpProject(session, 'A', url, true);
    await assert.rejects(targetMcpProject(session, 'B', url, true), error => mcpToolError(error).code === 'BINDING_BUSY');
    await pending;
    await assert.rejects(targetMcpProject(session, 'B', url, true), error => mcpToolError(error).code === 'PROJECT_MISMATCH');
    assert.equal((session as McpBindingSession).binding?.projectId, 'A');
    assert.throws(() => bindBrowserForCall(session, undefined),
      error => mcpToolError(error).code === 'TARGET_REQUIRED', 'do not edit A after selecting B failed');
    await targetMcpProject(session, 'A', url, true);
    assert.equal(bindBrowserForCall(session, undefined).projectId, 'A');
  } finally { resetExternalAgentBrokerForTest(); }
});
test('one-time checks are independent, expire and cannot poll with the public ID', () => {
  const a = beginMcpCheck(100);
  const b = beginMcpCheck(100);
  assert.equal(readMcpCheck(a.checkId, 101).state, 'expired');
  assert.equal(acceptMcpCheck(a.checkId, 102), true);
  assert.equal(acceptMcpCheck(a.checkId, 103), false);
  assert.equal(readMcpCheck(b.handle, 103).state, 'waiting');
  assert.equal(readMcpCheck(a.handle, 103).state, 'verified');
  assert.equal(readMcpCheck(a.handle, a.expiresAt).state, 'expired');
  assert.equal(acceptMcpCheck(b.checkId, b.expiresAt), false);
});

test('bounded pages preserve all IDs and old clients keep arrays', () => {
  const rows = Array.from({length: 230}, (_, i) => ({id: String(i), name: '长'.repeat(180), description: 'x'.repeat(1500), updatedAt: i}));
  const base = 'http://127.0.0.1:5200';
  const found: string[] = [];
  let cursor: string | undefined;
  do {
    const page = projectPage(rows, { limit: 100, cursor, compact: true }, base);
    assert(!Array.isArray(page));
    projectMcpReply(page);
    found.push(...page.items.map(row => row.id));
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  assert.deepEqual(found, rows.map(p => p.id));
  const exact = projectPage(rows, {projectId: '3'}, base);
  assert(Array.isArray(exact));
  assert.deepEqual(exact.map(p => p.id), ['3']);
  for (const limit of [0, 101, 1.5]) assert.throws(() => projectPage(rows, {limit}, base));
});

test('saving, inserting or deleting between pages requires a restart instead of a silent gap', () => {
  const base = 'http://127.0.0.1:5200';
  const rows = ['A', 'B', 'C'].map((id, i) => ({ id, name: id, updatedAt: 10 - i }));
  const first = projectPage(rows, { limit: 2 }, base);
  assert(!Array.isArray(first));
  for (const changed of [
    [{ ...rows[2], updatedAt: 20 }, ...rows.slice(0, 2)],
    rows.slice(1), [{ id: 'D', name: 'D', updatedAt: 20 }, ...rows],
  ]) {
    assert.throws(() => projectPage(changed, { limit: 2, cursor: first.nextCursor }, base),
      e => mcpToolError(e).code === 'PROJECT_LIST_CHANGED');
  }
});
