import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const exe = [process.env.CC_BROWSER_EXECUTABLE, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(path => path && existsSync(path));
if (!exe && process.argv.includes('--if-available') && !process.env.CC_BROWSER_EXECUTABLE) {
  console.log('SKIP editor queue integration requires Chromium (set CC_BROWSER_EXECUTABLE)');
  process.exit(0);
}
if (!exe) throw Error('Chromium is required for the editor queue regression');
const bundle = await build({
  bundle: true, write: false, platform: 'browser', jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env.DEV': 'false', 'import.meta.env.PROD': 'true' },
  loader: { '.glsl': 'text', '.frag': 'text', '.vert': 'text', '.svg': 'dataurl', '.md': 'text', '.css': 'empty' },
  stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import { createRoot } from 'react-dom/client';
    import { startTransition } from 'react';
    import { flushSync } from 'react-dom';
    import { useEditor } from './src/editor/store';
    import { commitProposalDocument } from './src/agent/proposal-commit';
    import { commitExternalProposal } from './src/agent/external-proposal-apply';
    import { useServerRunProposalCallbacks } from './src/agent/serverRunProposalLifecycle';
    import { configureSharedKvBackend } from './src/persist/sharedKv';
    import { ProposalCard } from './src/components/chat/ProposalCard';
    import { buildOperation, buildProposal, replayProposalSelection } from './src/agent/proposal';
    import { makeDraft } from './src/editor/store';
    const timeline = {id:'timeline', name:'Demo', fps:30, width:1920, height:1080, items:[], selectedId:null};
    const base = {version:3, timelines:[timeline], assets:[], mediaFolders:[], activeTimelineId:timeline.id};
    window.autoConflict = async () => {
      const originalFetch = window.fetch;
      const container = document.createElement('div');
      const root = createRoot(container);
      const item = { id:'title', kind:'text', name:'title', track:'V1', startFrame:0, durationInFrames:60,
        props:{ text:'original' } };
      const initial = { ...base, timelines:[{ ...timeline, items:[item] }] };
      const runId = 'auto-conflict';
      const ctx = { ...makeDraft(initial), getApprovalMode: () => 'auto' };
      const messages = [], settled = [];
      const state = { ctxRef:{current:ctx}, llmProviderRef:{}, runningRef:{}, abortRef:{},
        setMessages: fn => messages.push(...fn([])), setRunning:()=>{}, setProposalStale:()=>{} };
      let callbacks;
      function Fixture() {
        callbacks = useServerRunProposalCallbacks(state, ctx, 'isolated-project');
        return null;
      }
      try {
        configureSharedKvBackend({ get:async()=>undefined, set:async()=>{}, del:async()=>{}, keys:async()=>[] });
        window.fetch = async (url, options) => {
          if (String(url).endsWith('/settle')) settled.push(JSON.parse(options.body).status);
          return Response.json({ok:true});
        };
        flushSync(() => root.render(<Fixture/>));
        await callbacks.onRunStart({runId, text:'edit', content:'edit', askOnly:false, references:[], baseDoc:initial});
        ctx.commands.updateItemProps(item.id, { text:'Manual' });
        let blocked = false;
        try {
          await callbacks.onToolAction({runId,toolCallId:'call',argsDigest:'edit',name:'update_item_props',
            args:{}, result:{ok:true}, actions:[{type:'updateProps',id:item.id,patch:{text:'Agent'}}]});
        } catch (error) {
          blocked = error.message.includes('变化');
        }
        await callbacks.onTerminal({runId,status:'completed',assistantText:'Done'});
        return { blocked, settled, text:ctx.getState().items[0].props.text,
          reported:messages.some(message => message.role === 'error' && message.text.includes('变化')) };
      } finally {
        root.unmount();
        window.fetch = originalFetch;
        configureSharedKvBackend(null);
      }
    };
    function Editor() { window.editor = useEditor(base); return null; }
    const root = createRoot(document.getElementById('root'));
    flushSync(() => root.render(<Editor/>));
    window.run = async () => {
      const result = {...base, timelines:[{...timeline, name:'Approved'}]};
      const writes = [];
      const outcome = await commitProposalDocument({ projectId:'test', before:base, result, versionLabel:'fixture' }, {
        saveVersion: async () => {},
        getDoc: () => window.editor.commands.getCommittedDoc(),
        isCurrent: () => window.editor.commands.getCommittedDoc() === base,
        waitForEdits: window.editor.commands.waitForPendingEdits,
        saveDoc: async (_id, next) => {
          writes.push(next.mediaFolders.length);
          if (writes.length === 1) startTransition(() => window.editor.commands.createMediaFolder('Manual'));
          return {saved:true};
        },
        publish: () => window.editor.commands.publishDoc(base, result),
      });
      return {status: outcome.status, writes, names: window.editor.doc.mediaFolders.map(f=>f.name), timeline:window.editor.doc.timelines[0].name};
    };
    window.approveAndUndo = () => {
      const {commands, doc} = window.editor;
      const result = {...doc, timelines:[{...timeline, name:'Approved'}]};
      const published = commands.publishDoc(doc, result);
      const immediatelyVisible = window.editor.doc === result && window.editor.getUndoTarget() === doc;
      flushSync(() => commands.undo());
      const undone = window.editor.doc === doc && window.editor.getRedoTarget() === result;
      flushSync(() => commands.redo());
      return [published, immediatelyVisible, undone, window.editor.doc === result && commands === window.editor.commands];
    };
    window.mixedUpdates = async () => {
      const {commands} = window.editor;
      startTransition(() => commands.createMediaFolder('Background'));
      flushSync(() => commands.renameTimeline(timeline.id, 'Foreground'));
      await commands.waitForPendingEdits();
      return [commands.getCommittedDoc() === window.editor.doc, window.editor.doc.timelines[0].name,
        window.editor.doc.mediaFolders.map(f => f.name), commands.waitForPendingEdits() === undefined];
    };
    window.failedPublication = async mode => {
      const container = document.createElement('div');
      document.body.append(container);
      const isolatedRoot = createRoot(container);
      let editor;
      function IsolatedEditor() { editor = useEditor(base); return null; }
      flushSync(() => isolatedRoot.render(<IsolatedEditor/>));
      const commands = editor.commands;
      flushSync(() => commands.renameTimeline(timeline.id, 'Before approval'));
      flushSync(() => commands.renameTimeline(timeline.id, 'Existing redo'));
      flushSync(() => commands.undo());
      const before = editor.doc;
      const draft = makeDraft(before);
      draft.commands.renameTimeline(timeline.id, 'Proposal');
      const operation = buildOperation('manage_timelines', {}, draft.takeActions());
      const proposal = buildProposal([operation], '', before, draft.getState());
      const writes = [];
      const session = { id:'session', status:'awaiting_review', baseRevision:'start', operationCount:1, proposal };
      let stored = { ...session, sessionId:session.id };
      let current = true;
      let error = null;
      try {
        await commitExternalProposal({
          projectId:'failure-test', session,
          proposal, selected:new Set([0]), force:false, exposeProposal:true,
          context:{commands, getDoc:commands.getCommittedDoc},
          isCurrent:() => current, publishStale:() => {}, markTerminal:async () => {},
          persistence:{
            saveProject:async (_id, next) => {writes.push(next.timelines[0].name); return {saved:true};},
            saveAutomaticVersion:async () => null,
            readExternalProposal:async () => {
              if (mode === 'unknown') throw Error('storage unavailable after publication');
              return stored;
            },
            saveExternalProposal:async (_, terminal) => {
              if (mode === 'confirmed' || mode === 'unknown') stored = structuredClone(terminal);
              if (mode === 'manual') startTransition(() => commands.renameTimeline(timeline.id, 'Manual after approval'));
              if (mode === 'undoRedo') {
                flushSync(() => commands.undo());
                flushSync(() => commands.redo());
              }
              if (mode === 'switched') current = false;
              if (mode === 'closed') isolatedRoot.unmount();
              throw Error('terminal write failed');
            },
          },
        });
      } catch (failure) {error = failure.outcome;}
      const saved = editor.doc.timelines[0].name;
      const redo = editor.getRedoTarget()?.timelines[0].name ?? null;
      if (mode === 'rollback') flushSync(() => commands.undo());
      const afterUndo = editor.doc.timelines[0].name;
      if (mode !== 'closed') isolatedRoot.unmount();
      container.remove();
      return {error, saved, writes, redo, afterUndo};
    };
    window.detach = async () => {
      const {commands, doc} = window.editor;
      startTransition(() => commands.createMediaFolder('Pending'));
      const pending = commands.waitForPendingEdits();
      root.unmount();
      await pending;
      return [commands.isMounted(), commands.publishDoc(doc, base)];
    };
    window.review = () => {
      const draft = makeDraft(base);
      const track = draft.commands.createTrack('video', {name:'Review'});
      const first = buildOperation('edit_track', {}, draft.takeActions());
      draft.commands.addMediaItem({id:'image', name:'Photo', kind:'image', src:'image.png', durationInFrames:90}, {track});
      const second = buildOperation('edit_item', {}, draft.takeActions());
      const proposal = buildProposal([first, second], '', base, draft.getState());
      const preview = state => { window.preview = state?.items.length ?? null; };
      const card = createRoot(document.getElementById('root'));
      const render = (doc) => flushSync(() => card.render(<ProposalCard proposal={proposal}
        currentDoc={doc} stale={doc !== base} onPreview={preview}
        onForceApply={selected => { window.appliedCount = replayProposalSelection(proposal, selected, doc).result.timelines[0].items.length; }}
        onApply={selected => {window.approved = [...selected];}} onReject={()=>{}} />));
      render(base);
      window.manual = () => render({...base, timelines:[{...timeline, items:[
        {id:'manual', name:'Manual', kind:'solid', track:'V1', startFrame:0, durationInFrames:40},
      ]}]});
      window.closeCard = () => card.unmount();
    };
  ` },
});
const browser = await chromium.launch({ executablePath: exe, headless: true });
try {
  const page = await browser.newPage({ offline: true });
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }));
  await page.goto('https://editor-queue.test/');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  assert.deepEqual(await page.evaluate(() => window.autoConflict()), {
    blocked:true, settled:['failed'], text:'Manual', reported:true,
  });
  assert.deepEqual(await page.evaluate(() => window.run()), {
    status:'stale', writes:[0,1], names:['Manual'], timeline:'Demo',
  });
  assert.deepEqual(await page.evaluate(() => window.approveAndUndo()), [true, true, true, true]);
  assert.deepEqual(await page.evaluate(() => window.mixedUpdates()), [true, 'Foreground', ['Manual', 'Background'], true]);
  assert.deepEqual(await page.evaluate(() => window.failedPublication('rollback')), {
    error:'failed', saved:'Before approval', writes:['Proposal', 'Before approval'], redo:'Existing redo', afterUndo:'Demo',
  });
  assert.deepEqual(await page.evaluate(() => window.failedPublication('manual')), {
    error:'failed', saved:'Manual after approval', writes:['Proposal', 'Manual after approval'], redo:null, afterUndo:'Manual after approval',
  });
  assert.deepEqual(await page.evaluate(() => window.failedPublication('undoRedo')), {
    error:'failed', saved:'Proposal', writes:['Proposal', 'Proposal'], redo:null, afterUndo:'Proposal',
  });
  assert.deepEqual(await page.evaluate(() => window.failedPublication('confirmed')), {
    error:null, saved:'Proposal', writes:['Proposal'], redo:null, afterUndo:'Proposal',
  });
  for (const mode of ['switched', 'closed', 'unknown']) {
    assert.deepEqual(await page.evaluate(mode => window.failedPublication(mode), mode), {
      error:'failed', saved:'Proposal', writes:['Proposal'], redo:null, afterUndo:'Proposal',
    });
  }
  console.log('Failed proposal publication preserves undo/redo and newer editor activity');
  assert.deepEqual(await page.evaluate(() => window.detach()), [false, false]);
  await page.evaluate(() => window.review());
  const checks = page.getByRole('checkbox');
  const preview = page.locator('.cc-proposal-preview');
  const apply = page.locator('.cc-proposal-apply');
  await checks.nth(1).uncheck();
  await preview.click();
  assert.equal(await page.evaluate(() => window.preview), 0, 'unchecked clip stays out of the preview');
  await checks.nth(1).check();
  assert.equal(await page.evaluate(() => window.preview), 1, 'preview follows the current selection');
  await checks.nth(0).uncheck();
  assert.equal(await page.evaluate(() => window.preview), null);
  assert.ok(await page.getByRole('alert').isVisible());
  assert.ok(await apply.isDisabled() && await preview.isDisabled());
  await checks.nth(1).uncheck();
  assert.ok(await apply.isDisabled() && await preview.isDisabled());
  await checks.nth(0).check();
  await apply.click();
  assert.deepEqual(await page.evaluate(() => window.approved), [0]);
  await preview.click();
  assert.equal(await page.evaluate(() => window.preview), 0);
  await page.evaluate(() => window.manual());
  assert.equal(await page.evaluate(() => window.preview), 1, 'a manual edit during preview remains visible');
  await checks.nth(1).check();
  assert.equal(await page.evaluate(() => window.preview), 2, 'select-all previews the latest document');
  await checks.nth(1).uncheck();
  const beforeForce = await page.evaluate(() => window.preview);
  await apply.click();
  assert.equal(await page.evaluate(() => window.appliedCount), beforeForce, 'preview and force-apply use the same input');
  await preview.click();
  await page.evaluate(() => window.closeCard());
  assert.equal(await page.evaluate(() => window.preview), null, 'unmount releases the preview');
  console.log('Partial proposal preview and prerequisites verified');
  console.log('Queued manual edit survives proposal persistence');
} finally {
  await browser.close();
}
