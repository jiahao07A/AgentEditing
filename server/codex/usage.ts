import type { CodexAccountSummary, CodexUsage, CodexUsageWindow } from '../../shared/codex-agent.ts';
import { CodexRpcError, type CodexAppServerClient } from './app-server.ts';

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

// Allowlist numeric fields only. Never forward account IDs, credits or raw RPC errors.
export function mapCodexUsage(value: unknown): CodexUsage {
  const response = record(value);
  const bucket = record(record(response?.rateLimitsByLimitId)?.codex) ?? record(response?.rateLimits);
  if (!bucket || (bucket.limitId != null && bucket.limitId !== 'codex')) return { state: 'unavailable' };
  const windows: CodexUsageWindow[] = [];
  for (const raw of [bucket.primary, bucket.secondary]) {
    const row = record(raw);
    const minutes = row?.windowDurationMins;
    const used = row?.usedPercent;
    if (typeof minutes !== 'number' || !Number.isSafeInteger(minutes) || minutes <= 0 ||
        typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100 ||
        windows.some(w => w.minutes === minutes)) continue;
    const reset = row?.resetsAt;
    windows.push({ minutes, remaining: 100 - used,
      resetsAtMs: typeof reset === 'number' && Number.isSafeInteger(reset) && reset > 0 && reset <= 8.64e12
        ? reset * 1000 : null });
  }
  return windows.length
    ? { state: 'ready', windows: windows.sort((a, b) => a.minutes - b.minutes), updatedAtMs: Date.now() }
    : { state: 'unavailable' };
}

export async function readCodexUsage(client: Pick<CodexAppServerClient, 'usageSession' | 'request'> | null,
  session: string): Promise<CodexUsage> {
  if (!client || client.usageSession !== session) return { state: 'changed' };
  try {
    const result = await client.request('account/rateLimits/read', {}, { timeoutMs: 15_000 });
    return client.usageSession === session ? mapCodexUsage(result) : { state: 'changed' };
  } catch (error) {
    if (client.usageSession !== session) return { state: 'changed' };
    return { state: error instanceof CodexRpcError && error.code === -32601 ? 'unavailable' : 'failed' };
  }
}

const ACCOUNT_READ_TIMEOUT_MS = 30_000;
function accountSummary(value: unknown): CodexAccountSummary | null {
  const account = record(value);
  if (account?.type === 'apiKey') return { type: 'apiKey', email: null, planType: null };
  if (account?.type !== 'chatgpt') return null;
  return {
    type: 'chatgpt',
    email: typeof account.email === 'string' ? account.email : null,
    planType: typeof account.planType === 'string' ? account.planType : null,
  };
}

export async function readCodexAccount(client: Pick<CodexAppServerClient, 'usageSession' | 'request'>) {
  // Capture the generation before dispatch. Notifications can arrive in the
  // same stdout chunk as the response, before the awaiting caller resumes.
  for (let attempt = 0; attempt < 2; attempt++) {
    const session = client.usageSession;
    const response = record(await client.request(
      'account/read',
      { refreshToken: false },
      { timeoutMs: ACCOUNT_READ_TIMEOUT_MS },
    ));
    if (session === client.usageSession) return { account: accountSummary(response?.account), usageSession: session };
  }
  throw new Error('Codex account changed during status read.');
}
