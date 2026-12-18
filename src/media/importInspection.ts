import { importLimits } from './importOptions';
import type { NormalizationInfo } from '../../server/media-normalization-info';

type Inspection = NormalizationInfo & {
  path: string; width?: number; height?: number; durationSeconds?: number; fps?: number;
};
type Job = { src: string } & ReturnType<typeof Promise.withResolvers<Inspection | null>>;
const pending: Job[] = [];
let streams = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

async function inspect(jobs: Job[]) {
  const remaining = new Set(jobs);
  try {
    const response = await fetch('/api/normalize-media', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-import-batch': '1' },
      body: JSON.stringify(jobs.map(job => job.src)),
    });
    // An occupied server can still run the ordinary checked single-file route.
    if (response.status === 429) {
      await response.body?.cancel();
      for (const job of jobs) job.resolve(null);
      return;
    }
    if (!response.ok || !response.body) throw Error('HTTP ' + response.status);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const lines = (buffer + value).split('\n');
      buffer = lines.pop()!;
      for (const line of lines) {
        const { index, result, error } = JSON.parse(line);
        const job = jobs[index];
        if (!Number.isInteger(index) || !remaining.delete(job)) throw Error('invalid inspection index');
        if (error) job.reject(Error(error));
        else if (result?.required === true && result.mode !== 'source') job.resolve(result);
        else if (result?.required === false && result.mode === 'source' && result.path === job.src
          && typeof result.sourceBytes === 'number') job.resolve(result);
        else job.reject(Error('invalid inspection result'));
      }
    }
    if (remaining.size) throw Error('incomplete inspection stream');
  } catch (error) {
    for (const job of remaining) job.reject(error);
  }
}

function flush() {
  timer = undefined;
  if (!pending.length || streams >= 4) return;
  streams++;
  void inspect(pending.splice(0, importLimits.videos)).finally(() => {
    streams--;
    schedule();
  });
}

function schedule() {
  if (pending.length && streams < 4 && timer === undefined) timer = setTimeout(flush, 8);
}

export function inspectReference(src: string) {
  const job = { src, ...Promise.withResolvers<Inspection | null>() };
  pending.push(job);
  schedule();
  return job.promise;
}
