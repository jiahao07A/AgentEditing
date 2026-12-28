import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ViteDevServer } from 'vite';
import { Sandbox } from '@e2b/code-interpreter';
import { e2bPlugin } from './e2b.ts';

const http = readFileSync(new URL('./export-http.ts', import.meta.url), 'utf8');
const routes = readFileSync(new URL('./export-render-routes.ts', import.meta.url), 'utf8');
const renderer = readFileSync(new URL('../../remotion/render.mjs', import.meta.url), 'utf8');

// Abort wiring was factored into bindRequestAbort(); the /render-clip route
// binds it and threads requestAbort.controller.signal through the render.
assert.match(
  http,
  /function bindRequestAbort\(req[\s\S]*?controller\.abort\([\s\S]*?req\.once\('aborted', abort\)/,
  'abort wiring lives in bindRequestAbort and aborts on client disconnect',
);
assert.match(
  routes,
  /'\/render-clip'[\s\S]*?bindRequestAbort\(req, res\)[\s\S]*?requestAbort\.controller\.signal/,
  'the /render-clip route binds the request abort signal and threads it into the render',
);
assert.match(
  routes,
  /if \(requestAbort\.controller\.signal\.aborted\) return;/,
  'an expected client disconnect must not be logged or answered as a server failure',
);
assert.match(
  renderer,
  /export async function renderClip\(\{[\s\S]*?signal[\s\S]*?cancelSignal/,
  'the clip renderer must bridge AbortSignal to Remotion cancellation',
);

console.log('render-clip-cancellation.verify: aborted MG requests stop local rendering');

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;
const handlers = new Map<string, Handler>();
const errors: string[] = [];
const configure = e2bPlugin({ apiKey: 'isolated-test' }).configureServer;
assert.equal(typeof configure, 'function');
if (typeof configure !== 'function') throw Error('Expected Vite server plugin callback');
configure({
  middlewares: { use: (route: string, handler: Handler) => handlers.set(route, handler) },
  config: { logger: { error: (message: string) => errors.push(message) } },
} as unknown as ViteDevServer);
const transcode = handlers.get('/e2b/transcode-alpha')!;
const create = Sandbox.create;
try {
  for (const stage of ['create', 'run'] as const) {
    let kills = 0;
    let killsDuringRun = 0;
    let commands = 0;
    let reads = 0;
    let replies = 0;
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({
      source: '/voice-samples/elevenlabs-jon.mp3',
    }))]), { method: 'POST' }) as unknown as IncomingMessage;
    const res = Object.assign(new EventEmitter(), {
      setHeader: () => {}, end: () => { replies++; },
    }) as unknown as ServerResponse;
    Sandbox.create = (async () => {
      if (stage === 'create') res.emit('close');
      return {
        files: {
          write: async () => {},
          read: async () => { reads++; throw Error('Cancelled job should not read output'); },
        },
        commands: {
          run: async () => {
            commands++;
            res.emit('close');
            await Promise.resolve();
            killsDuringRun = kills;
          },
        },
        kill: async () => { kills++; },
      };
    }) as unknown as typeof Sandbox.create;
    await transcode(req, res);
    assert.equal(commands, stage === 'create' ? 0 : 1);
    if (stage === 'run') assert.equal(killsDuringRun, 1, 'abort stops the running sandbox immediately');
    assert.equal(kills, 1, 'each request cleans up only its own sandbox once');
    assert.equal(reads, 0);
    assert.equal(replies, 0);
    assert.equal(res.listenerCount('close'), 0);
  }
  assert.deepEqual(errors, []);
} finally {
  Sandbox.create = create;
}
console.log('render-clip-cancellation.verify: aborted alpha transcodes stop their own sandbox');
