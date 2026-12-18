import { Worker } from 'node:worker_threads';
import { availableParallelism } from 'node:os';
import pLimit from 'p-limit';
import { importLimits } from '../shared/import-limits.ts';

// Keep SHA-256 CPU work off Electron's main event loop. Each worker multiplexes
// bounded streams. Inline static code also works in the bundled desktop main.
const workerCode = `
const { parentPort } = require('node:worker_threads');
const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
parentPort.on('message', async ({ id, path }) => {
  try {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path, { highWaterMark: 65536 })) hash.update(chunk);
    parentPort.postMessage({ id, digest: hash.digest('hex') });
  } catch (error) {
    parentPort.postMessage({ id, error: error.message });
  }
});
`;

const slots = pLimit(importLimits.total);
const width = Math.max(1, Math.min(8, availableParallelism() - 1));
type Pending = ReturnType<typeof Promise.withResolvers<string>>;
const workers = new Map<number, { worker: Worker; jobs: Map<number, Pending> }>();
let sequence = 0;

function start(index: number) {
  const worker = new Worker(workerCode, { eval: true, execArgv: [] });
  const jobs = new Map<number, Pending>();
  const dispose = (error: Error) => {
    if (workers.get(index)?.worker !== worker) return;
    workers.delete(index);
    for (const job of jobs.values()) job.reject(error);
    jobs.clear();
  };
  worker.on('error', dispose);
  worker.once('exit', code => dispose(new Error('Media hash worker exited: ' + code)));
  worker.on('message', ({ id, digest, error }) => {
    const job = jobs.get(id);
    if (!job) return;
    jobs.delete(id);
    if (error) job.reject(new Error(error));
    else job.resolve(digest);
    if (!jobs.size) worker.unref();
  });
  const entry = { worker, jobs };
  workers.set(index, entry);
  return entry;
}

export function hashImportFile(path: string): Promise<string> {
  return slots(() => {
    const id = sequence++;
    const index = id % width;
    const { worker, jobs } = workers.get(index) ?? start(index);
    const job = Promise.withResolvers<string>();
    worker.ref();
    jobs.set(id, job);
    worker.postMessage({ id, path });
    return job.promise;
  });
}
