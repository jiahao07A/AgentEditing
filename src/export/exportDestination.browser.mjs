import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

// Real browser file handles in a fresh, isolated origin. Neither a native
// picker nor access to the user's downloads or media library is needed.
const bundle = await build({
  entryPoints: ['src/export/exportDestination.ts'],
  platform: 'browser', format: 'iife', globalName: 'exportsForTest',
  bundle: true, write: false, define: { 'import.meta.env': '{}' },
});
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({ offline: true });
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<title>Output conflict</title>' }));
  await page.goto('https://export-destination.test/');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const result = await page.evaluate(async () => {
    const directory = await navigator.storage.getDirectory();
    const destination = { type: 'browser-directory', label: 'Exports', handle: directory };
    const write = (name, data, target = destination) =>
      window.exportsForTest.writeBlobToDestination(target, name, new Blob([data]));
    const read = async name => (await (await directory.getFileHandle(name)).getFile()).text();
    await write('one.mov', 'first');
    const occupied = await write('one.mov', 'second').then(() => 'overwritten', error => error.failure?.code);
    // Both writers must see the same initial absence. Only one may commit.
    let readers = 0;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const barrier = {
      ...destination,
      handle: {
        kind: 'directory', name: 'Exports',
        queryPermission: options => directory.queryPermission(options),
        requestPermission: options => directory.requestPermission(options),
        async getFileHandle(name, options) {
          if (options.create) return directory.getFileHandle(name, options);
          try {
            return await directory.getFileHandle(name, options);
          } finally {
            if (++readers === 2) release();
            await gate;
          }
        },
      },
    };
    const writes = await Promise.all(['left', 'right'].map(data => write('two.mov', data, barrier)
      .then(() => data, error => error.failure?.code ?? error.message)));
    async function cancel(name) {
      const stop = new AbortController();
      const handle = {
        ...barrier.handle,
        async getFileHandle(filename, options) {
          const file = await directory.getFileHandle(filename, options);
          if (!options.create) return file;
          return {
            getFile: () => file.getFile(),
            isSameEntry: other => file.isSameEntry(other),
            async createWritable(opts) {
              const out = await file.createWritable(opts);
              return {
                async write(blob) { await out.write(blob); stop.abort(); },
                close: () => out.close(),
                abort: reason => out.abort(reason),
              };
            },
          };
        },
      };
      return window.exportsForTest.writeBlobToDestination({ ...destination, handle }, name,
        new Blob(['abandoned']), stop.signal).then(() => 'unexpected commit', error => error.name);
    }
    const aborted = await cancel('retry.mov');
    const again = new AbortController();
    const interruptedLookup = { ...barrier.handle, async getFileHandle(name, options) {
      const file = await directory.getFileHandle(name, options);
      again.abort();
      return file;
    } };
    const cancelledAgain = await window.exportsForTest.writeBlobToDestination(
      { ...destination, handle: interruptedLookup }, 'retry.mov', new Blob(['abandoned again']), again.signal
    ).then(() => 'unexpected commit', error => error.name);
    const retried = await write('retry.mov', 'resumed').then(() => read('retry.mov'), error => error.failure?.code);
    await cancel('changed.mov');
    const changed = await directory.getFileHandle('changed.mov');
    const out = await changed.createWritable();
    await out.write('someone else');
    await out.close();
    const denied = await write('changed.mov', 'retry').then(() => 'unexpected commit', error => error.failure?.code);
    return { first: await read('one.mov'), occupied, second: await read('two.mov'), writes,
      aborted, cancelledAgain, retried, denied, preserved: await read('changed.mov') };
  });
  assert.equal(result.first, 'first');
  assert.equal(result.occupied, 'export_target_exists');
  assert.ok(['left', 'right'].includes(result.second));
  assert.deepEqual(result.writes.sort(), [result.second, 'export_target_exists'].sort());
  assert.equal(result.aborted, 'AbortError');
  assert.equal(result.cancelledAgain, 'AbortError');
  assert.equal(result.retried, 'resumed', 'aborted empty placeholder blocked a same-directory retry');
  assert.equal(result.denied, 'export_target_exists');
  assert.equal(result.preserved, 'someone else');
  console.log('Chromium export: original retained, exactly one concurrent writer committed', result);
} finally {
  await browser.close();
}
