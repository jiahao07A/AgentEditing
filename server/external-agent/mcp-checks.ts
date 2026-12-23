import { randomUUID } from 'node:crypto';

// Public per-process identity for matching an editor handoff, never a credential.
export const mcpInstanceId = randomUUID();

// Public correlation ID and private polling handle are deliberately separate.
// Neither token is accepted as authorization. Entries live only in this process.
const checks = new Map<string, { checkId: string; expiresAt: number; verifiedAt?: number; codex?: boolean }>();

export function beginMcpCheck(now = Date.now()) {
  for (const [handle, entry] of checks) {
    if (entry.expiresAt <= now || checks.size >= 64) checks.delete(handle);
  }
  const handle = randomUUID();
  const entry = { checkId: randomUUID(), expiresAt: now + 180_000 };
  checks.set(handle, entry);
  return { handle, ...entry };
}

export function acceptMcpCheck(id: unknown, now = Date.now(), clientName?: string): boolean {
  if (typeof id !== 'string') return false;
  for (const entry of checks.values()) {
    if (entry.checkId === id && entry.expiresAt > now && !entry.verifiedAt) {
      entry.verifiedAt = now;
      // Client metadata is a UI hint only. It grants no permissions.
      entry.codex = clientName === 'codex-mcp-client';
      return true;
    }
  }
  return false;
}

export function readMcpCheck(handle: unknown, now = Date.now()) {
  const entry = typeof handle === 'string' ? checks.get(handle) : null;
  if (!entry || entry.expiresAt <= now) return { state: 'expired' } as const;
  return entry.verifiedAt
    ? { state: 'verified', verifiedAt: entry.verifiedAt, codex: entry.codex === true } as const
    : { state: 'waiting' } as const;
}
