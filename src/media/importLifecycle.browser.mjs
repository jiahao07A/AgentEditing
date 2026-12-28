import assert from 'node:assert/strict';
import { projectReduce } from '../editor/reducerProject.ts';
import { mediaAssetRelinkPatch } from './mediaAssetRelink.ts';
import { restrictedSources } from '../persist/portableProject.ts';

export async function verifyImportLifecycle(page, code) {
  const ui = (id) => page.locator('dialog #' + id);
  const close = async () => {
    await ui('close').click();
    await page.waitForSelector('dialog', { state: 'detached' });
  };
  // Exercise the normal browser upload with isolated fake server responses.
  let uploads = 0, catalogs = 0, extractions = 0;
  await page.route('**/*', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/asr-models') {
      catalogs++;
      return route.fulfill({ json: { models: [] } });
    }
    if (pathname.includes('extract-audio')) extractions++;
    if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<body></body>' });
    if (pathname === '/upload/presign') return route.fulfill({ json: { uploadUrl: '/upload' } });
    if (pathname === '/upload') {
      uploads++;
      const file = route.request().headers()['content-type'] === 'text/plain' ? 'caption.srt' : 'copy.jpg';
      return route.fulfill({ json: { path: '/media/uploads/' + file, contentHash: 'ab'.repeat(32) } });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto('http://127.0.0.1/');
  await page.addScriptTag({ content: code });
  await page.evaluate(() => {
    window.openChatCutDesktop = {
      getPathForFile: (f) => f.desktopPath,
      importLocalMedia: async () => { throw Error('Copy must bypass native registration'); },
    };
    window.photo = (folder, modified = 1) => {
      const photo = new File(['x'], 'same.jpg', { type: 'image/jpeg', lastModified: modified });
      photo.desktopPath = 'D:/' + folder + '/same.jpg';
      return photo;
    };
    window.options = {
      onMoveAssets() {}, onCreateFolder: (name) => name, setError() {}, t: (s) => s,
      onImport: async (file, onProgress, life) => {
        const asset = await importMedia(file, 30, { ...life, onProgress });
        window.copied = JSON.parse(JSON.stringify(asset));
        return asset;
      },
    };
    const pool = mountPool({ ...options, assets: [{ id: 'another', name: 'same.jpg' }] });
    return pool.pickFiles([photo('original')]);
  });
  await ui('storage').selectOption('copy');
  await ui('start').click();
  await page.getByText('导入完成', { exact: true }).waitFor();
  await close();
  const copied = await page.evaluate(() => window.copied);
  assert.equal(copied.name, 'same (2).jpg');
  assert.equal(copied.originalFilePath, undefined, 'XML must still relink to the managed copy');
  assert.equal(JSON.stringify(copied).includes('D:/original'), false, 'never persist a copy source path');
  const apply = (doc, patch) => projectReduce(doc, { type: 'pool.relinkAsset', id: copied.id, ...patch });
  const doc = apply({ assets: [{ id: copied.id }], timelines: [] }, mediaAssetRelinkPatch(copied));
  assert.equal(doc.assets[0].src, copied.src, 'the first upload can fill an unlicensed placeholder');
  const unknown = { assets: [{ id: copied.id, sharedSource: { selection: { portable: false } } }], timelines: [] };
  assert.equal(apply(unknown, mediaAssetRelinkPatch(copied)), unknown,
    'missing previous path and hash cannot prove a restricted source was replaced');
  await page.evaluate((assets) => mountPool({ ...options, assets }).pickFiles([
    photo('original'), photo('elsewhere'), photo('original', 2),
  ]), doc.assets);
  assert.match(await ui('status').innerText(), /匹配 2 \/ 3 项.*疑似重复 1 项/);
  await close();
  const replaced = apply(doc, { src: '/media/uploads/other.jpg', sourceContentHash: 'cd'.repeat(32) });
  await page.evaluate((assets) => mountPool({ ...options, assets }).pickFiles([photo('original')]), replaced.assets);
  assert.match(await ui('status').innerText(), /匹配 1 \/ 1 项.*疑似重复 0 项/);
  await close();
  assert.equal(uploads, 1);

  // A desktop folder must keep native paths even when a handle picker exists.
  await page.evaluate(() => {
    window.showDirectoryPicker = async () => { throw Error('unexpected pathless picker'); };
    return mountPool({ ...options, assets: [] }).pickDirectory();
  });
  const cancelled = page.waitForEvent('filechooser');
  await ui('folder').click();
  await cancelled;
  await ui('dirs').dispatchEvent('cancel');
  assert.equal(await ui('folder').isEnabled(), true);
  assert.doesNotMatch(await ui('info').innerText(), /等待/);
  assert.match(await ui('tree').innerText(), /拖入/);
  const chooser = page.waitForEvent('filechooser');
  await ui('folder').click();
  const pendingPicker = await chooser;
  assert.match(await ui('tree').innerText(), /正在读取目录/);
  assert.equal(await ui('folder').isDisabled(), true);
  assert.equal(await ui('start').isDisabled(), true);
  assert.equal(await ui('cancel').isEnabled(), true);
  await page.waitForFunction(() => document.querySelector('dialog div').shadowRoot
    .getElementById('info').textContent.includes('1 秒'));
  await pendingPicker.setFiles('assets/branding');
  await page.getByText('branding', { exact: true }).waitFor();
  assert.equal(await ui('start').isDisabled(), true);
  await close();
  await page.evaluate(() => { delete window.showDirectoryPicker; });

  await page.evaluate(() => {
    window.skippedAsr = [];
    window.openChatCutDesktop.importLocalMedia = async f => ({ src: '/media/uploads/' + f.name, storedName: f.name });
    const pool = mountPool({ ...options, assets: [], onImport: (file, onProgress, life) =>
      importMedia(file, 30, { ...life, onProgress, onUploaded: info => skippedAsr.push(info.skipTranscription) }) });
    return pool.pickFiles([1,2,3].map(n => Object.assign(new File(['x'.repeat(n)], n + '.wav'),
      { desktopPath: 'D:/sample/' + n + '.wav' })));
  });
  await ui('start').click();
  await page.getByText('导入完成', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => skippedAsr), [true, true, true]);
  assert.equal(catalogs, 1);
  assert.equal(extractions, 0);
  assert.equal(uploads, 1, 'no extra copies during desktop reference import');
  await close();

  // Leaving the project can unmount the panel while metadata or an upload is in flight.
  await page.evaluate(async () => {
    window.starts = [];
    window.moves = [];
    window.owner = mountPool({
      ...options,
      assets: [],
      onMoveAssets(ids) { moves.push(...ids); },
      async onImport(f) {
        starts.push(f.name);
        if (starts.length === 1) await new Promise(resolve => { window.finishFirst = resolve; });
        return { id: f.name };
      },
    });
    await owner.pickFiles([photo('first'), photo('second')], 'old-folder');
  });
  await ui('start').click();
  await page.waitForFunction(() => !!window.finishFirst);
  await page.evaluate(() => { owner.unmount(); finishFirst(); });
  assert.deepEqual(await page.evaluate(() => [starts, moves]), [['same.jpg'], []]);
  assert.equal(await page.locator('dialog').count(), 0);
  await page.evaluate(async () => {
    const previous = mountPool({ ...options, assets: [] });
    await previous.pickFiles([photo('previous')]);
    const next = previous.render('another');
    await next.pickDirectory();
  });
  assert.match(await ui('info').innerText(), /将导入 0 项/);
  await close();

  // A manually selected document is still governed by the active storage choice.
  await page.evaluate(() => {
    window.documentStatus = [];
    window.openChatCutDesktop.importLocalMedia = async () => null;
    window.documents = mountPool({
      ...options, assets: [],
      setError(error) { if (error) documentStatus.push(error); },
      async onImport(...args) {
        const asset = await options.onImport(...args);
        documentStatus.push(asset.src);
        return asset;
      },
    });
  });
  const chooseCaption = async (storage) => {
    await page.evaluate(() => documents.pickDirectory());
    await ui('storage').selectOption(storage);
    page.once('dialog', (d) => d.accept());
    await ui('loose').setInputFiles({ name: 'caption.srt', mimeType: 'text/plain', buffer: Buffer.from('subtitle') });
    await page.waitForSelector('dialog', { state: 'detached' });
    await page.waitForFunction(() => documentStatus.length === 1);
    return page.evaluate(() => documentStatus.pop());
  };
  assert.match(await chooseCaption('reference'), /原片/);
  assert.equal(uploads, 1, 'strict reference cannot upload a pathless subtitle');
  await page.evaluate(() => {
    window.openChatCutDesktop.importLocalMedia = async () => ({ src: '/media/uploads/reference.srt', storedName: 'reference.srt' });
  });
  assert.equal(await chooseCaption('copy'), '/media/uploads/caption.srt');
  assert.equal(uploads, 2);

  await page.evaluate(() => {
    window.docEvents = [];
    window.oldDocPool = mountPool({
      ...options, assets: [],
      onMoveAssets(ids, folderId) { docEvents.push([ids, folderId]); },
      setError(error) { if (error) docEvents.push(error); },
      async onImport(f) {
        await new Promise(resolve => { window.finishDoc = resolve; });
        return { id: f.name };
      },
    });
  });
  page.once('dialog', (d) => d.accept());
  await page.evaluate(() => {
    window.pendingDoc = oldDocPool.pickFiles([Object.assign(new File(['abc'], 'script.txt'), { desktopPath: 'D:/script.txt' })], 'old-folder');
  });
  await page.waitForFunction(() => !!window.finishDoc);
  await page.evaluate(async () => {
    oldDocPool.render('next');
    finishDoc();
    await pendingDoc;
  });
  assert.deepEqual(await page.evaluate(() => docEvents), [], 'a previous project must never place a late document or report errors');

  await page.evaluate(async () => {
    window.dragPool = mountPool({ ...options, assets: [] });
    await dragPool.handleDrop({ files: [], items: [{ kind: 'string' }] });
  });
  assert.equal(await page.locator('dialog').count(), 0, 'text drags are not file imports');
  await page.evaluate(() => dragPool.handleDrop({ files: [], items: [{
    kind: 'file', webkitGetAsEntry: () => ({
      isDirectory: true, name: 'Empty', createReader: () => ({ readEntries: (ok) => ok([]) }),
    }),
  }] }));
  assert.match(await ui('empty').innerText(), /文件夹为空/);
  assert.equal(await ui('start').isDisabled(), true);
  await close();
  await page.evaluate(() => dragPool.handleDrop({ files: [new File([], 'empty.mp4')] }));
  assert.match(await ui('status').innerText(), /已过滤 1 项/);
  assert.equal(await ui('start').isDisabled(), true);
  await close();
  await page.evaluate(() => dragPool.handleDrop({
    files: [], items: [{ kind: 'file', getAsFile: () => photo('items') }],
  }));
  assert.equal(await page.locator('dialog').count(), 1, 'a file drop with only DataTransferItem still opens the same dialog');
  assert.match(await ui('info').innerText(), /将导入 1 项/);
  await close();

  // Both real picker callbacks import the media, then pass the source identity
  // into the pool reducer. The project's portable export excludes the new URL.
  const shared = {
    ...copied, id: 'restricted-still', src: '/media/uploads/old.jpg', name: 'same.jpg', sourceFilename: 'same.jpg',
    sourceContentHash: 'ab'.repeat(32),
    sharedSource: { id: 'restricted', stamp: 'stamp', selection: { portable: false } },
  };
  const edits = await page.evaluate(async (asset) => {
    window.openChatCutDesktop.importLocalMedia = async () => ({
      src: '/media/uploads/copy.jpg', storedName: 'copy.jpg', contentHash: 'ab'.repeat(32),
    });
    const patches = [];
    const relink = mountRelink({
      assets: [asset], offlineAssetIds: new Set([asset.id]), fps: 30,
      onAssetLoadError() {}, onRelinkAsset: (id, next) => patches.push({ id, next }),
      setBusy() {}, setError: error => { if (error) throw new Error(error); }, t: value => value,
    });
    const file = new File(['x'], 'same.jpg', { type: 'image/jpeg' });
    relink.start(asset.id);
    await relink.single([file]);
    await relink.folder([file]);
    relink.unmount();
    return patches;
  }, shared);
  assert.equal(edits.length, 2);
  for (const { id, next } of edits) {
    assert.equal(id, shared.id);
    assert.equal(next.sourceContentHash, shared.sourceContentHash);
    assert.equal(next.durationFps, 30);
    const relinked = projectReduce({ assets: [shared], timelines: [] }, { type: 'pool.relinkAsset', id, ...next });
    assert.equal(relinked.assets[0].src, '/media/uploads/copy.jpg');
    assert.equal(restrictedSources(relinked).has(relinked.assets[0].src), true);
  }
}
