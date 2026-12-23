import { createHash } from 'node:crypto';
import { configuredEditorOrigin } from '../editor-auth.ts';
import { ExternalEditorCallError } from './broker.ts';
import { requestedProjectId } from './mcp-binding.ts';
import type { listExternalProjects } from './projects.ts';
import { TOOL_ARTIFACT_THRESHOLD } from '../../src/agent/runtime-ledger-serialization.ts';

export function editorLinks(serverBase: string) {
  const url = URL.parse(serverBase);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password
    || (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.origin !== configuredEditorOrigin())) {
    invalid('Invalid editor origin');
  }
  const origin = url.origin;
  return (projectId: string) => {
    if (!/^[a-zA-Z0-9_-]{1,160}$/.test(projectId)) invalid('Invalid project ID');
    return `${origin}/#/editor/${projectId}`;
  };
}

function invalid(message: string): never {
  throw new ExternalEditorCallError('rejected', message, 'INVALID_ARGUMENT');
}

export function projectPage(
  projects: Awaited<ReturnType<typeof listExternalProjects>>,
  args: Record<string, unknown>,
  base: string,
) {
  const id = requestedProjectId(args.projectId);
  if (args.projectId !== undefined && !id) invalid('projectId must be nonempty');
  const rows = id ? projects.filter(p => p.id === id) : projects;
  const limit = args.limit === undefined ? 25 : args.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) invalid('limit must be 1–100');
  const editorUrl = editorLinks(base);
  const mapRow = (p: typeof rows[number]) => ({
    ...(args.compact === true ? { id: p.id, name: p.name.slice(0, 160), updatedAt: p.updatedAt, deletedAt: p.deletedAt } : p),
    editorUrl: editorUrl(p.id),
  });
  // Preserve the original array result unless paging is explicitly requested.
  if (args.cursor === undefined && args.limit === undefined) return rows.map(mapRow);
  const version = createHash('sha256').update(JSON.stringify([id, args.includeDeleted === true, rows])).digest('hex');
  let start = 0;
  if (args.cursor !== undefined && args.cursor !== 0) {
    const match = typeof args.cursor === 'string' && /^([a-f0-9]{64}):([1-9]\d{0,14})$/.exec(args.cursor);
    if (!match) invalid('Pass the nextCursor from the previous page');
    if (match[1] !== version) {
      throw new ExternalEditorCallError('rejected', 'Project list changed. Restart without a cursor.', 'PROJECT_LIST_CHANGED');
    }
    start = Number(match[2]);
    if (start >= rows.length) invalid('Cursor is outside the project list');
  }
  const items = [];
  let size = 192;
  for (const project of rows.slice(start, start + limit)) {
    const row = mapRow(project);
    size += JSON.stringify(row).length + 1;
    if (size > TOOL_ARTIFACT_THRESHOLD) {
      if (!items.length) throw new ExternalEditorCallError('failed', 'Use compact=true for large project metadata.', 'RESULT_TOO_LARGE');
      break;
    }
    items.push(row);
  }
  const next = start + items.length;
  return { items, nextCursor: next < rows.length ? `${version}:${next}` : null, total: rows.length };
}
