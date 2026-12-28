import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { OGrafDesign, OGrafResult } from '../../shared/ograf.ts';

export function compilerPath(resources?: string): string {
  return join(resources ?? join(process.cwd(), 'desktop-dist'), 'ograf-compiler.cjs');
}

// Reuse successful builds between preflight and export. The compiler bundle
// contains the runtime, so changing it must invalidate all prior output.
type NativeResult = Extract<OGrafResult, { kind: 'native' }>;
const compiled = new Map<string, NativeResult>();
const maxCacheBytes = 8 * 1024 * 1024;
let cachedBytes = 0;

function remember(key: string, result: NativeResult) {
  const { bytes } = result;
  if (bytes.byteLength > maxCacheBytes || compiled.has(key)) return;
  while (cachedBytes + bytes.byteLength > maxCacheBytes || compiled.size >= 32) {
    const oldest = compiled.keys().next().value!;
    cachedBytes -= compiled.get(oldest)!.bytes.byteLength;
    compiled.delete(oldest);
  }
  compiled.set(key, { ...result, bytes: bytes.slice() });
  cachedBytes += bytes.byteLength;
}

/** No project data is evaluated on the host. The worker parses, transpiles and archives only. */
export async function compileOGraf(design: OGrafDesign, options: {
  resources?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
} = {}): Promise<OGrafResult> {
  const { signal, timeoutMs = 15000, resources } = options;
  signal?.throwIfAborted();
  const path = compilerPath(resources);
  let key: string | undefined;
  if (options.timeoutMs === undefined) {
    const file = await stat(path, { bigint: true });
    signal?.throwIfAborted();
    key = createHash('sha256').update([path, file.size, file.mtimeNs, file.ctimeNs].join('|'))
      .update(JSON.stringify(design)).digest('hex');
    const cached = compiled.get(key);
    if (cached) return { ...cached, bytes: cached.bytes.slice() };
  }
  const worker = new Worker(path, {
    workerData: design, execArgv: [], env: {}, resourceLimits: { maxOldGenerationSizeMb: 192 },
  });
  const pending = Promise.withResolvers<OGrafResult>();
  const cancel = () => pending.reject(signal?.reason);
  const timer = setTimeout(() => pending.reject(new Error('OGraf 编译超时')), timeoutMs);
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    worker.once('message', pending.resolve);
    worker.once('error', pending.reject);
    worker.once('exit', code => pending.reject(new Error('OGraf 编译进程退出 ' + code)));
    const result = await pending.promise;
    signal?.throwIfAborted();
    if (key && result.kind === 'native') remember(key, result);
    return result;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    await worker.terminate();
  }
}
