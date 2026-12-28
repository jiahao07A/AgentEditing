import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createDirectoryScanner, createFolderResolver, hasImportableDrop } from './importScan';
import { buildCommands } from '../editor/storeCommandBuilder';
import { replayActions, type AnyAction } from '../editor/store';
import { isHistoryControlAction } from '../editor/reduce';
import type { ProjectDoc } from '../editor/types';
import { CURRENT_PROJECT_VERSION } from '../../shared/project-version';

// Watch events can arrive before React publishes the previous createFolder.
// Exercise the real command builder and replay both files in one render.
{
  let doc: ProjectDoc = { version: CURRENT_PROJECT_VERSION, assets: [], mediaFolders: [], timelines: [], activeTimelineId: '' };
  const queued: AnyAction[] = [];
  const commands = buildCommands(action => {
    if (!isHistoryControlAction(action)) queued.push(action);
  }, () => doc);
  const resolve = createFolderResolver(commands.createMediaFolder);
  const folder = () => resolve(['root', 'sub'], id => doc.mediaFolders.some(f => f.id === id));
  const first = folder();
  const second = folder();
  assert.ok(first);
  assert.equal(second, first, 'same pending path must resolve to a single folder');
  doc = replayActions(doc, queued.splice(0));
  assert.equal(doc.mediaFolders.length, 2);
  assert.equal(doc.mediaFolders[1].parentId, doc.mediaFolders[0].id);
  assert.equal(doc.mediaFolders[1].id, first);
  assert.equal(folder(), first);
  assert.equal(queued.length, 0);
  doc = replayActions(doc, [{ type: 'pool.deleteFolder', id: first }]);
  const restored = folder();
  doc = replayActions(doc, queued);
  assert.notEqual(restored, first, 'a deleted folder gets a fresh identity');
  assert.equal(doc.mediaFolders.length, 2);
  assert.equal(doc.mediaFolders[1].id, restored);
  assert.equal(doc.mediaFolders[1].parentId, doc.mediaFolders[0].id);
}

const [controller, library, panel, converter, fileImport, dictionary] = await Promise.all([
  readFile(new URL('../editor/useEditorController.tsx', import.meta.url), 'utf8'),
  readFile(new URL('../library/LibraryPanel.tsx', import.meta.url), 'utf8'),
  readFile(new URL('./MediaPoolPanel.tsx', import.meta.url), 'utf8'),
  readFile(new URL('./directoryImportAsset.ts', import.meta.url), 'utf8'),
  readFile(new URL('./useMediaPoolFileImport.ts', import.meta.url), 'utf8'),
  readFile(new URL('../i18n/dict/en/media.ts', import.meta.url), 'utf8'),
]);

assert.match(
  controller,
  /onIngestDirectoryAsset: ingestToPool/,
  'watched descriptors must enter the established ingestToPool/EditorCommands path',
);
const watchOwner = library.indexOf('const directoryImport = useDirectoryImport');
const conditionalMediaPanel = library.indexOf(') : isMyAssets ? (');
assert.ok(
  watchOwner >= 0 && watchOwner < conditionalMediaPanel,
  'always-mounted LibraryPanel must own the watch before the conditional media-tab subtree',
);
assert.match(
  library,
  /useDirectoryImport\(\{[\s\S]*?ingest: onIngestDirectoryAsset/,
  'the lifetime owner binds watched assets to the established ingest callback',
);
assert.doesNotMatch(panel, /useDirectoryImport\(/, 'media-tab unmount must not own or stop the watch');
assert.match(panel, /directoryImport: UseDirectoryImportState/, 'media pool consumes watch controls as state');
assert.match(fileImport, /hasImportableDrop\(transfer\)[\s\S]*?showImport\(parent, transfer\)/,
  'direct drops must go through the same picker and transfer policy as folders');
assert.doesNotMatch(fileImport, /collectDroppedFiles|pickMediaFolder/, 'legacy bounded scans must not bypass the dialog');
const flat = Array.from({ length: 401 }, (_, i) => new File(['x'], `clip-${i}.mp4`));
const item = { kind: 'file', getAsFile: () => flat[0] };
const direct = { files: flat } as unknown as DataTransfer;
const onlyItem = { files: [], items: [item] } as unknown as DataTransfer;
assert.equal(hasImportableDrop(direct), true);
assert.equal(hasImportableDrop(onlyItem), true);
assert.equal(hasImportableDrop({ files: [], items: [] } as unknown as DataTransfer), false);
const received: File[] = [];
const scan = createDirectoryScanner({
  concurrency: () => 32, onSkip() {},
  enabled: () => true, distinctRoot: name => name, problems: [], status() {}, onScanning() {},
  add(file, path) { assert.deepEqual(path, []); received.push(file); },
});
await scan.collect(direct);
await scan.collect(onlyItem);
assert.deepEqual(received.map((f) => f.name), [...flat, flat[0]!].map((f) => f.name));
scan.close();

// Closing a pending batch must not publish its reads or start the queued drop.
const completions: Array<() => void> = [];
let notifyFull!: () => void;
const full = new Promise<void>(resolve => { notifyFull = resolve; });
const late: string[] = [];
const cancellable = createDirectoryScanner({
  enabled: () => true, concurrency: () => 4, onSkip() {}, distinctRoot: name => name,
  problems: [], status() {}, onScanning() {}, add(file) { late.push(file.name); },
});
const scanning = cancellable.scan([], flat.slice(0, 20).map(file => ({
  name: file.name, isFile: true, file(ok: (file: File) => void) {
    completions.push(() => ok(file));
    if (completions.length === 4) notifyFull();
  },
} as unknown as FileSystemFileEntry)));
await full;
await cancellable.scan(flat);
cancellable.close();
completions.forEach(complete => complete());
await scanning;
assert.equal(completions.length, 4);
assert.deepEqual(late, []);
assert.doesNotMatch(
  converter,
  /normalizeUploadedVideo|fetch\(/,
  'renderer must never start watched-file normalization outside main-owned cancellation authority',
);
assert.match(converter, /compatibilityNormalized !== true/, 'ordinary videos require a backend-ready descriptor');
assert.ok(panel.split('\n').length <= 500, 'MediaPoolPanel must stay below the source-file line cap');
for (const key of [
  '导入文件夹…',
  '监听文件夹（自动导入新素材）…',
  '停止监听文件夹「{dir}」',
  '监听文件夹导入失败：{error}',
  '监听目录中的视频尚未完成兼容性处理',
]) {
  assert.ok(dictionary.includes(`'${key}'`), `English media dictionary must contain: ${key}`);
}
