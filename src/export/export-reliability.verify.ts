import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  effectiveIncludeMg,
  exportFilePlan,
  initialExportDialogJobId,
  suggestedExportFilename,
} from './useExportWorkflow';
import { exportMediaExtension } from './exportMediaExtension';
import type { UseExportWorkflowOptions } from './exportWorkflowTypes';
import { createExportJobStore } from './backgroundExportStore';
import { checkedFilename, exportDestinationTargetPath, type ExportDestination } from './exportDestinationModel';
import { createArtifactExporters } from './artifactExportOperations';
import { ExportFailureError } from './exportFailure';
import type { TimelineItem } from '../editor/types';

const exportStore = createExportJobStore();
const finishedId = exportStore.start({
  label: 'completed.mp4', targetPath: null,
  async execute({ setters }) {
    setters.setProgress((progress) => progress ? { ...progress, phase: 'completed', percent: 100 } : progress);
    setters.setBusy(null);
  },
});
await new Promise((resolve) => setTimeout(resolve, 0));
assert.equal(exportStore.getSnapshot().jobs.at(-1)?.progress.phase, 'completed');
assert.equal(initialExportDialogJobId(exportStore.getSnapshot().jobs), null,
  'reopening after a completed export restores the Export action instead of Done');
assert.equal(exportStore.getSnapshot().jobs[0]?.id, finishedId, 'completed export history is retained');

let releaseRender!: () => void;
const activeId = exportStore.start({
  label: 'active.mp4', targetPath: null,
  async execute({ setters }) {
    await new Promise<void>((resolve) => { releaseRender = resolve; });
    setters.setProgress((progress) => progress ? { ...progress, phase: 'completed', percent: 100 } : progress);
    setters.setBusy(null);
  },
});
await Promise.resolve();
assert.equal(initialExportDialogJobId(exportStore.getSnapshot().jobs), activeId,
  'reopening during a render keeps its progress and cancel controls visible');
const newerFinishedId = exportStore.start({
  label: 'newer.mp4', targetPath: null,
  async execute({ setters }) {
    setters.setProgress((progress) => progress ? { ...progress, phase: 'completed', percent: 100 } : progress);
    setters.setBusy(null);
  },
});
await new Promise((resolve) => setTimeout(resolve, 0));
assert.equal(initialExportDialogJobId(exportStore.getSnapshot().jobs), activeId,
  'a newer completed job must not hide an older active render');
assert.ok(exportStore.getSnapshot().jobs.some((job) => job.id === newerFinishedId));
releaseRender();
await new Promise((resolve) => setTimeout(resolve, 0));
assert.equal(initialExportDialogJobId(exportStore.getSnapshot().jobs), null);
assert.equal(initialExportDialogJobId([]), null);
const completedJob = exportStore.getSnapshot().jobs[0]!;
for (const phase of ['failed', 'cancelled'] as const) {
  assert.equal(initialExportDialogJobId([{ ...completedJob, progress: { ...completedJob.progress, phase } }]), completedJob.id,
    'failed or cancelled jobs retain their feedback and retry action');
}

const model = readFileSync(new URL('./useExportDialogModel.ts', import.meta.url), 'utf8');

assert.match(
  model,
  /export const DEFAULT_INCLUDE_MG = true;/,
  'editable-project exports should include rendered motion graphics by default',
);

assert.equal(exportMediaExtension('video', 'h264'), 'mp4');
assert.equal(exportMediaExtension('video', 'vp8'), 'webm');
assert.equal(exportMediaExtension('video', 'prores'), 'mov');
assert.equal(exportMediaExtension('audio', 'mp3'), 'mp3');
assert.match(
  model,
  /useState\(DEFAULT_INCLUDE_MG\)/,
  'the dialog state must use the documented default instead of duplicating a literal',
);

const zeroMgXml = {
  tab: 'xml',
  base: 'project',
  codec: 'h264',
  subtitleFormat: 'srt',
  nleFormat: 'fcp_xml',
  includeMg: true,
  mgItems: [],
} as unknown as UseExportWorkflowOptions;
assert.equal(effectiveIncludeMg(zeroMgXml.includeMg, zeroMgXml.mgItems), false);
assert.equal(
  suggestedExportFilename(zeroMgXml),
  'project-premiere.fcpxml',
  'zero-MG XML exports must request a single-file picker even when the checkbox defaults on',
);
assert.equal(
  suggestedExportFilename({ ...zeroMgXml, tab: 'video', codec: 'prores' }),
  'project.mov',
  'ProRes must use a QuickTime filename at the picker boundary',
);
const longName = '剪'.repeat(80);
const directory = { type: 'desktop-directory', label: 'Exports', grantId: 'a'.repeat(32) } as const;
for (const options of [
  { ...zeroMgXml, resolve: { fallback: true, direct: false, openInResolve: false } },
  { ...zeroMgXml, tab: 'mg' as const },
  { ...zeroMgXml, mgItems: [{} as UseExportWorkflowOptions['mgItems'][number]] },
]) {
  const plan = exportFilePlan({ ...options, base: longName });
  assert.equal(plan.suggestedFilename, undefined);
  assert.ok(plan.label.endsWith(`-${options.tab}`));
  assert.equal(exportDestinationTargetPath(directory, plan.label), `Exports/${plan.label}`);
  if (options.tab === 'xml' && !options.resolve) {
    assert.equal(checkedFilename(`${plan.base}-premiere.fcpxml`), plan.outputName);
  } else {
    assert.equal(plan.base, longName);
  }
}
for (const [tab, suffix] of [['video', '.mp4'], ['audio', '.mp3'], ['subtitles', '.srt'], ['xml', '-premiere.fcpxml']] as const) {
  const options = { ...zeroMgXml, tab, base: longName };
  const plan = exportFilePlan(options);
  assert.equal(checkedFilename(plan.base + suffix), plan.outputName);
  assert.equal(suggestedExportFilename(options), plan.outputName);
  assert.equal(plan.label, plan.outputName);
}
const fileWrites: Array<{ filename: string; text: string }> = [];
const browserDirectory: ExportDestination = {
  type: 'browser-directory', label: 'Exports',
  handle: {
    kind: 'directory', name: 'Exports',
    queryPermission: async () => 'granted',
    requestPermission: async () => 'granted',
    async getFileHandle(filename, { create }) {
      if (!create) throw new DOMException('missing file', 'NotFoundError');
      return { getFile: async () => ({ size: 0, lastModified: 0 }), createWritable: async () => ({
        async write(data) {
          assert.ok(data instanceof Blob);
          fileWrites.push({ filename, text: await data.text() });
        },
        close: async () => undefined,
      }) };
    },
  },
};
for (const tab of ['subtitles', 'xml'] as const) {
  const options: UseExportWorkflowOptions = {
    ...zeroMgXml, tab, base: longName, projectName: longName, includeMg: false,
    state: { fps: 30, width: 320, height: 180, selectedId: null, items: [] },
    subtitleCaptions: { enabled: true, template: 'plain', pacing: 'phrase',
      words: [{ text: 'Hello', start: 0, end: 500 }] },
  };
  const plan = exportFilePlan(options);
  const noop = () => undefined;
  const artifacts = createArtifactExporters({
    destination: browserDirectory, options: { ...options, base: plan.base },
    beginTargetCommit: noop, endTargetCommit: noop, markTargetCommitted: noop,
    setBusy: noop, setProgress: noop, t: key => key,
  });
  if (tab === 'xml') await artifacts.exportXml();
  else await artifacts.exportSubtitles();
  assert.equal(fileWrites.at(-1)?.filename, plan.suggestedFilename);
  assert.ok(fileWrites.at(-1)?.text.includes(tab === 'xml' ? longName : 'Hello'));
}

// A collision during the MOV stage must terminate the package export before XML is written.
const originalFetch = globalThis.fetch;
const writesBeforeConflict = fileWrites.length;
try {
  globalThis.fetch = async () => new Response(new Blob(['mov']));
  const mgItem = {
    id: 'mg-1', name: 'Title', kind: 'motion-graphic', track: 'VIDEO1', startFrame: 0, durationInFrames: 30,
    props: { text: 'Title' },
  } as TimelineItem;
  const destination: ExportDestination = {
    ...browserDirectory,
    handle: {
      ...browserDirectory.handle,
      async getFileHandle(filename, options) {
        if (filename.endsWith('.mov') && !options.create) {
          return { getFile: async () => ({ size: 0, lastModified: 0 }), createWritable: async () => { throw new Error('existing MOV must never be opened'); } };
        }
        return browserDirectory.handle.getFileHandle(filename, options);
      },
    },
  };
  const noop = () => undefined;
  const options = {
    ...zeroMgXml, mgItems: [mgItem], projectName: 'Conflict', includeMg: true,
    state: { fps: 30, width: 320, height: 180, selectedId: null, items: [mgItem] },
  };
  const artifacts = createArtifactExporters({
    destination, options,
    beginTargetCommit: noop, endTargetCommit: noop, markTargetCommitted: noop,
    setBusy: noop, setProgress: noop, t: key => key,
  });
  await assert.rejects(artifacts.exportXml(), (error) => error instanceof ExportFailureError && error.failure.code === 'export_target_exists');
  assert.equal(fileWrites.length, writesBeforeConflict, 'a conflicting MOV must not produce an incomplete XML');
  const desktopWrites: string[] = [];
  globalThis.fetch = async (input) => {
    if (String(input) === '/render-clip') return new Response(new Blob(['mov']));
    desktopWrites.push(String(input));
    return Response.json({ failure: {
      stage: 'destination', code: 'export_target_exists', retryable: false,
      cleanupStatus: 'succeeded', targetPath: 'Exports/mg.mov', message: 'name occupied',
    } }, { status: 409 });
  };
  const desktopArtifacts = createArtifactExporters({
    destination: directory, options,
    beginTargetCommit: noop, endTargetCommit: noop, markTargetCommitted: noop,
    setBusy: noop, setProgress: noop, t: key => key,
  });
  await assert.rejects(desktopArtifacts.exportXml(), (error) => error instanceof ExportFailureError && error.failure.code === 'export_target_exists');
  assert.equal(desktopWrites.length, 1);
  assert.match(desktopWrites[0], /\.mov$/, 'the desktop conflict must terminate before XML is written');
} finally {
  globalThis.fetch = originalFetch;
}
assert.match(
  model,
  /includeMg: includeAvailableMg, mgItems/,
  'the effective MG flag must also reach XML generation',
);

console.log('export-reliability.verify: editable-project exports default to complete MG packages');
