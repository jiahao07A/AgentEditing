import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const skillRoot = resolve(root, 'skills/openchatcut');
const skillPath = resolve(skillRoot, 'SKILL.md');
const skill = readFileSync(skillPath, 'utf8').replace(/\r\n?/g, '\n');

assert.match(skill, /^---\nname: openchatcut\ndescription: .+\n---/);
assert.ok(skill.split('\n').length <= 500, 'SKILL.md must stay within 500 lines');

const references = [...new Set([...skill.matchAll(/`(references\/[^`]+\.md)`/g)].map((match) => match[1]))];
assert.ok(references.length > 0, 'SKILL.md must route to at least one reference');
for (const reference of references) {
  assert.ok(existsSync(resolve(skillRoot, reference)), `missing ${reference}`);
}

const skillVersion = /## Skill version\s+\n`([^`]+)`/.exec(skill)?.[1];
const mcp = readFileSync(resolve(root, 'server/external-agent/mcp.ts'), 'utf8');
const serverBaseline = /OPENCHATCUT_SKILL_BASELINE = '([^']+)'/.exec(mcp)?.[1];
assert.equal(skillVersion, serverBaseline, 'skill version must match the MCP baseline');
const knownErrors = readFileSync(resolve(skillRoot, 'references/known-errors.md'), 'utf8');
assert.match(knownErrors, /`list_edit_sessions`/);
assert.match(knownErrors, /`recover_edit_session`/);
const guide = readFileSync(resolve(skillRoot, 'references/getting-started.md'), 'utf8');
const workflow = readFileSync(resolve(skillRoot, 'references/editing-workflow.md'), 'utf8');
const metadata = readFileSync(resolve(skillRoot, 'agents/openai.yaml'), 'utf8');
const instructions = readFileSync(resolve(root, 'server/external-agent/mcp-instructions.ts'), 'utf8');
const controls = readFileSync(resolve(root, 'server/external-agent/mcp-controls.ts'), 'utf8');
for (const field of ['checkId', 'requireBrowser', 'expectedInstanceId']) {
  for (const surface of [skill, guide, workflow, instructions, controls]) assert(surface.includes(field), 'missing ' + field);
}
for (const field of ['catalogChangedSinceList', 'EDITOR_REQUIRED', 'OWNER_CONFLICT', 'RESULT_TOO_LARGE', 'BINDING_BUSY', 'TARGET_REQUIRED',
  'INSTANCE_MISMATCH', 'APPROVAL_MODE_MISMATCH', 'PROJECT_LIST_CHANGED']) {
  assert(knownErrors.includes(field), 'missing recovery for ' + field);
}
assert.doesNotMatch(metadata, /localhost:|127\.0\.0\.1:/);
assert.doesNotMatch(guide, /codex mcp remove|export OPENCHATCUT_MCP_TOKEN=/);
assert.match(workflow, /nextOffset/);
assert.match(workflow, /approvalMode: "manual"/);
assert.match(knownErrors, /agentediting-dev/);
assert.match(knownErrors, /requireBrowser/);
assert.match(workflow, /discard_edit_session/);
assert.match(workflow, /operationCount/);
for (const field of ['/mediaPool/assets/', 'sourceStartFrame', 'volume: 0', 'track_export', 'needs_confirmation']) {
  assert(workflow.includes(field), 'missing live workflow guidance for ' + field);
}
assert.match(skill, /inspection.*empty draft/i);
assert.doesNotMatch(knownErrors, /Update the single `openchatcut`/);
assert.match(guide, /disabled_tools/);

console.log(`external skill verify: ok (${skillVersion}, ${references.length} references)`);
