import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import ffmpeg from 'ffmpeg-static';
import { verifyGraphicTrackMute, verifyPreviewClockAndPicture } from './previewClock.browser.mjs';

const sources = ['/media/uploads/one.mp4'];
const fixture = await build({
  stdin: {
    resolveDir: process.cwd(),
    loader: 'tsx',
    contents: `
    import { createRoot } from 'react-dom/client';
    import { createElement as h } from 'react';
    import { flushSync } from 'react-dom';
    import { Player } from '@remotion/player';
    import { TimelineComposition as Composition } from './src/editor/TimelineComposition';
    import { MgThumb } from './src/media/MgThumb';
    import { historyReduce as history } from './src/editor/reduce';
    import { usePreviewProjectDoc, usePreviewMediaSource, requestPreviewProxy, failedPreviewSource } from './src/media/previewMedia';
    import { setPreviewSourceMode } from './src/media/qualityPolicy';
    import { usePlayheadPaint } from './src/components/timeline/usePlayheadPaint';
    import { useCallback, useRef } from 'react';
    window.fixture={createRoot,h,Player,Composition,history,flushSync,usePreviewProjectDoc,usePreviewMediaSource,requestPreviewProxy,failedPreviewSource,setPreviewSourceMode};
    Object.assign(window.fixture, { usePlayheadPaint, useCallback, useRef, MgThumb });
  `,
  },
  bundle: true,
  platform: 'browser',
  jsx: 'automatic',
  write: false,
  define: {
    'import.meta.url': '"http://localhost/"',
    'import.meta.env': '{}',
    'process.env.NODE_ENV': '"production"',
  },
});

// Exercise the actual React subscriptions. Dropping the last subscriber must
// cancel waiting work too, and old object URLs cannot survive an A -> B -> A switch.
async function verifyPreviewLifecycle(page) {
  const lifecycle = await page.evaluate(async () => {
    const { createRoot, h, flushSync, usePreviewProjectDoc, requestPreviewProxy, setPreviewSourceMode } =
      window.fixture;
    const originalFetch = window.fetch;
    const originalRevoke = URL.revokeObjectURL;
    const container = document.createElement('div');
    const root = createRoot(container);
    const revoked = [],
      loaded = [],
      proxyRequests = [],
      cancelled = [],
      snapshots = [];
    const makeClip = (name, kind, durationInFrames) => ({
      id: name,
      kind,
      src: '/media/uploads/' + name,
      durationInFrames,
      startFrame: 0,
      track: kind,
    });
    const project = (items) => ({
      assets: [],
      activeTimelineId: 't',
      timelines: [
        {
          id: 't',
          fps: 30,
          width: 320,
          height: 180,
          items,
          tracks: { audio: { kind: 'audio' }, video: { kind: 'video' } },
        },
      ],
    });
    function Preview({ doc }) {
      const { state } = usePreviewProjectDoc(doc, 't');
      return h('output', null, state.items.map((i) => i.src).join(','));
    }
    const render = (doc) => {
      flushSync(() => root.render(h(Preview, { doc })));
      snapshots.push(container.textContent);
    };
    const until = async (ready, label) => {
      const start = performance.now();
      while (!ready()) {
        if (performance.now() - start > 4000) throw Error('Preview did not settle: ' + label);
        await new Promise(requestAnimationFrame);
      }
    };
    setPreviewSourceMode('proxy');
    let oversizedBodyRead = false;
    URL.revokeObjectURL = (url) => {
      revoked.push(url);
      originalRevoke(url);
    };
    window.fetch = async (url, { signal }) => {
      if (url.startsWith('/api/preview-proxy?')) {
        const name = new URL(url, location.href).searchParams.get('src');
        proxyRequests.push(name);
        return new Promise((_, reject) =>
          signal.addEventListener(
            'abort',
            () => {
              cancelled.push(name);
              reject(signal.reason);
            },
            { once: true },
          ),
        );
      }
      loaded.push(url);
      if (url.endsWith('huge.wav'))
        return {
          status: 200,
          headers: new Headers({ 'content-length': String(128 * 1024 * 1024 + 1), 'content-type': 'audio/wav' }),
          blob() {
            oversizedBodyRead = true;
            throw Error('too large');
          },
        };
      return new Response('wave', { headers: { 'content-length': '4', 'content-type': 'audio/wav' } });
    };
    const first = project([makeClip('voice.wav', 'audio', 80), makeClip('short.wav', 'audio', 5)]);
    const before = JSON.stringify(first);
    const queued = project(['a.mp4', 'b.mp4', 'c.mp4'].map((name) => makeClip(name, 'video', 30)));
    try {
      render(first);
      await until(() => container.textContent.startsWith('blob:'), 'initial URL');
      const blob = container.textContent.split(',')[0];
      render(project([makeClip('huge.wav', 'audio', 60)]));
      await until(() => loaded.length === 2 && revoked.length === 1, 'size guard');
      render(first);
      await until(() => container.textContent.startsWith('blob:'), 'replacement URL');
      const replacement = container.textContent.split(',')[0];
      render(queued);
      await until(() => proxyRequests.length === 2, 'proxy requests');
      // Moving a clip or appending another cut must not restart proxy generation.
      const clips = queued.timelines[0].items;
      render(project(clips.map((clip, index) => ({ ...clip, startFrame: 10 + index * 30 }))));
      render(project([...clips, makeClip('d.mp4', 'video', 30)]));
      await new Promise(requestAnimationFrame);
      const cancelledByEdit = [...cancelled];
      const retry = requestPreviewProxy(queued.timelines[0].items[2].src, true);
      root.unmount();
      await Promise.race([
        retry,
        new Promise((_, reject) => setTimeout(() => reject(Error('Cancelled proxy was restarted')), 4000)),
      ]);
      return {
        loaded,
        revoked,
        oversizedBodyRead,
        proxyRequests,
        cancelled,
        cancelledByEdit,
        blob,
        replacement,
        fresh: !snapshots[2].includes('blob:'),
        unchanged: JSON.stringify(first) === before,
      };
    } finally {
      URL.revokeObjectURL = originalRevoke;
      window.fetch = originalFetch;
    }
  });
  assert.deepEqual(lifecycle.loaded, [
    '/media/uploads/voice.wav',
    '/media/uploads/huge.wav',
    '/media/uploads/voice.wav',
  ]);
  assert.equal(lifecycle.oversizedBodyRead, false);
  assert.ok(lifecycle.fresh && lifecycle.unchanged);
  assert.match(lifecycle.blob, /^blob:/);
  assert.match(lifecycle.replacement, /^blob:/);
  assert.notEqual(lifecycle.blob, lifecycle.replacement);
  assert.deepEqual(lifecycle.revoked, [lifecycle.blob, lifecycle.replacement]);
  assert.deepEqual(lifecycle.cancelledByEdit, [], 'timeline edits must keep active preview builds');
  assert.deepEqual(lifecycle.proxyRequests, ['/media/uploads/a.mp4', '/media/uploads/b.mp4']);
  assert.deepEqual(lifecycle.cancelled, lifecycle.proxyRequests);
  console.log(
    'Preview lifecycle: bounded WAV cache, revoked URLs, unchanged project and pending proxy cancellation OK',
  );
}

async function verifyRelinkedPreview(page) {
  const result = await page.evaluate(async () => {
    const { createRoot, h, flushSync, usePreviewProjectDoc, usePreviewMediaSource, setPreviewSourceMode } = window.fixture;
    const originalFetch = window.fetch;
    const target = document.createElement('div');
    const root = createRoot(target);
    const src = '/media/uploads/relink.mp4';
    const requests = [];
    window.fetch = async (url) => {
      requests.push(url);
      const params = new URL(url, location.href).searchParams;
      params.delete('force');
      return Response.json({
        source: { src },
        proxy: { status: 'ready', previewSrc: '/api/preview-proxy-file?' + params },
      });
    };
    function Preview({ revision }) {
      const clip = {
        id: 'v', src, sourceRevision: revision, kind: 'video', track: 'v', durationInFrames: 35, startFrame: 0,
      };
      const timeline = { id: 't', fps: 30, width: 320, height: 180, tracks: { v: { kind: 'video' } }, items: [clip] };
      const doc = { assets: [], activeTimelineId: 't', timelines: [timeline] };
      const preview = usePreviewProjectDoc(doc, 't');
      const card = usePreviewMediaSource(src, true, revision);
      return h('button', { onClick: () => preview.requestFallback(src) },
        JSON.stringify([preview.state.items[0].src, card.previewSrc, card.posterSrc]));
    }
    const render = async (revision) => {
      flushSync(() => root.render(h(Preview, { revision })));
      const immediate = JSON.parse(target.textContent);
      const start = performance.now();
      while (JSON.parse(target.textContent).slice(0, 2).includes(src)) {
        if (performance.now() - start > 4000) throw Error('Relink preview did not settle');
        await new Promise(requestAnimationFrame);
      }
      return { immediate, ready: JSON.parse(target.textContent) };
    };
    try {
      const first = await render('rev-one');
      const next = await render('rev-two');
      flushSync(() => setPreviewSourceMode('original'));
      const master = JSON.parse(target.textContent);
      flushSync(() => target.querySelector('button').click());
      const fallback = JSON.parse(target.textContent);
      return { first, next, requests, src, master, fallback };
    } finally {
      root.unmount();
      setPreviewSourceMode('proxy');
      window.fetch = originalFetch;
    }
  });
  assert.deepEqual(result.next.immediate.slice(0, 2), [result.src, result.src], 'relink showed stale proxy');
  assert.equal(result.requests.length, 2, 'one shared build request per revision');
  assert.deepEqual(result.requests.map((url) => new URL(url, 'http://localhost').searchParams.get('sourceRevision')),
    ['rev-one', 'rev-two']);
  assert.equal(result.next.ready[0], result.next.ready[1], 'card and player must use the same proxy');
  assert.notEqual(result.first.ready[0], result.next.ready[0], 'immutable proxy must change after relink');
  assert.notEqual(result.first.ready[2], result.next.ready[2], 'immutable poster must change after relink');
  assert.deepEqual(result.master.slice(0, 2), [result.src, result.src]);
  assert.deepEqual(result.fallback, result.next.ready, 'master failure should use the cached playable proxy');
}

async function testPlayer() {
  const sample = (filter, ...args) =>
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', filter, ...args, 'pipe:1'], { maxBuffer: 3000000 });
  const video = sample(
    'color=c=red:s=320x180:r=30:d=6',
    '-c:v',
    'libx264',
    '-movflags',
    'frag_keyframe+empty_moov+default_base_moof',
    '-g',
    '15',
    '-f',
    'mp4',
  );
  const audio = sample('sine=frequency=440:duration=6', '-f', 'wav');
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    await verifyGraphicTrackMute(browser, fixture.outputFiles[0].text, sample, audio);
    const page = await browser.newPage();
    const errors = [];
    page.setDefaultTimeout(12000);
    let missing = 0;
    let emptyRequests = 0;
    page.on('pageerror', (e) => errors.push(e.message));
    let releaseAudio;
    const audioReady = new Promise((resolve) => {
      releaseAudio = resolve;
    });
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== 'http://localhost') return route.abort();
      if (url.pathname === '/')
        return route.fulfill({
          contentType: 'text/html',
          body: '<div style="width:320px;height:180px" id="root"></div>',
        });
      if (url.pathname === '/api/preview-proxy')
        return route.fulfill({
          json: {
            source: { src: sources[0] },
            proxy: { status: 'ready', previewSrc: '/api/preview-proxy-file?src=one.mp4' },
          },
        });
      if (url.pathname === '/api/preview-proxy-file') {
        missing++;
        return route.fulfill({ status: 404, json: { error: 'preview proxy is not ready' } });
      }
      if (url.pathname === sources[0]) {
        const range = /bytes=(\d+)-(\d*)/.exec(route.request().headers().range);
        if (!range) return route.fulfill({ body: video, contentType: 'video/mp4' });
        const start = Number(range[1]),
          end = Math.min(Number(range[2] || video.length - 1), video.length - 1);
        return route.fulfill({
          status: 206,
          headers: { 'Content-Range': 'bytes ' + start + '-' + end + '/' + video.length, 'Accept-Ranges': 'bytes' },
          body: video.subarray(start, end + 1),
          contentType: 'video/mp4',
        });
      }
      if (url.pathname === '/deleted.wav') {
        emptyRequests++;
        return route.fulfill({ body: audio, contentType: 'audio/wav' });
      }
      if (url.pathname === '/voice.wav') {
        await audioReady;
        return route.fulfill({ body: audio, contentType: 'audio/wav' });
      }
      return route.abort();
    });
    await page.goto('http://localhost/');
    await page.addScriptTag({ content: fixture.outputFiles[0].text });
    await verifyPreviewLifecycle(page);
    await verifyRelinkedPreview(page);
    assert.deepEqual(errors, []);
    await page.evaluate(async (src) => {
      const {
        createRoot,
        h,
        Player,
        Composition,
        history,
        usePreviewMediaSource,
        requestPreviewProxy,
        failedPreviewSource,
        setPreviewSourceMode,
      } = window.fixture;
      setPreviewSourceMode('proxy');
      await requestPreviewProxy(src, true);
      const single = {
        id: 'blank',
        track: 'blank',
        kind: 'audio',
        src: '/deleted.wav',
        startFrame: 90,
        durationInFrames: 30,
        transcript: [{ text: 'test', start: 0, end: 1000 }],
      };
      const timeline = {
        id: 't',
        fps: 30,
        tracks: { blank: { kind: 'audio' } },
        trackOrder: ['blank'],
        items: [single],
      };
      const initial = { past: [], future: [], present: { timelines: [timeline], activeTimelineId: 't', assets: [] } };
      const [blank] = history(initial, { type: 'deleteWords', id: 'blank', idxs: [0] }).present.timelines[0].items;
      if (blank.durationInFrames !== 1 || blank.deletedWordIdx?.[0] !== 0) throw Error('删除唯一词失败');
      function setPlayer(player) {
        window.player = player;
      }
      function Test() {
        const { previewSrc: url, proxy, requestFallback } = usePreviewMediaSource(src);
        const onErrorCapture = (e) => {
          if (!(e.target instanceof HTMLVideoElement)) return;
          const failed = failedPreviewSource([{ src, proxy }], e.target.currentSrc || e.target.src, location.href);
          if (failed?.proxyFailed) e.stopPropagation();
          if (failed) requestFallback();
        };
        const state = {
          id: 'test',
          width: 320,
          height: 180,
          fps: 30,
          fit: 'contain',
          assets: [],
          tracks: {
            v: { kind: 'video' },
            a: { kind: 'audio' },
            blank: { kind: 'audio' },
          },
          items: [
            blank,
            { id: '1', track: 'v', kind: 'video', src: url, startFrame: 0, durationInFrames: 90, volume: 0 },
            { id: '2', track: 'v', kind: 'video', src, startFrame: 90, durationInFrames: 90, volume: 0 },
            {
              id: '3',
              track: 'a',
              kind: 'audio',
              src: '/voice.wav',
              startFrame: 0,
              durationInFrames: 180,
              volume: 1,
              transcript: [
                { start: 0, end: 2400 },
                { start: 1400, end: 6000 },
              ],
              deletedWordIdx: [],
            },
          ],
        };
        return h(
          'div',
          { onErrorCapture },
          h(Player, {
            style: { width: 320, height: 180 },
            component: Composition,
            inputProps: { state },
            compositionWidth: 320,
            compositionHeight: 180,
            durationInFrames: 180,
            fps: 30,
            spaceKeyToPlayOrPause: false,
            acknowledgeRemotionLicense: true,
            ref: setPlayer,
          }),
        );
      }
      // Like the editor, start playback from a user gesture. Autoplay may
      // silently mute the whole Player when the audio device wakes slowly.
      window.addEventListener('keydown', (event) => {
        if (event.code === 'Space') window.player.toggle();
      }, { once: true });
      createRoot(document.getElementById('root')).render(h(Test));
    }, sources[0]);
    await page.waitForFunction(() => !!window.player);
    await page.keyboard.press('Space');
    await page.waitForFunction(() => window.player?.isPlaying());
    await new Promise((resolve) => setTimeout(resolve, 900));
    const silentFrames = await page.evaluate(() => window.player.getCurrentFrame());
    releaseAudio();
    assert.ok(silentFrames <= 2, 'Playback advanced without audio: ' + silentFrames);
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll('audio')].some(
          (a) => a.currentSrc.endsWith('/voice.wav') && a.readyState >= 3 && a.currentTime > 0,
        ),
      null,
      { timeout: 6000 },
    );
    await page.evaluate(async () => {
      const voice = [...document.querySelectorAll('audio')].find((a) => a.currentSrc.endsWith('/voice.wav'));
      const context = new AudioContext();
      await context.resume();
      const analyser = context.createAnalyser();
      context.createMediaStreamSource(voice.captureStream()).connect(analyser);
      window.tone = () => {
        const bins = new Uint8Array(analyser.frequencyBinCount);
        analyser.getByteFrequencyData(bins);
        return (bins.indexOf(Math.max(...bins)) * context.sampleRate) / analyser.fftSize;
      };
    });
    for (const frame of [50, 110]) {
      await page
        .waitForFunction((f) => window.player?.getCurrentFrame() >= f, frame, { timeout: 12000 })
        .catch((e) => {
          throw Error(errors.join(',') || e.message);
        });
      const png = await page.locator('#root').screenshot();
      const result = await page.evaluate(async (data) => {
        const bitmap = await createImageBitmap(await (await fetch('data:image/png;base64,' + data)).blob());
        const ctx = new OffscreenCanvas(1, 1).getContext('2d');
        ctx.drawImage(bitmap, 160, 90, 1, 1, 0, 0, 1, 1);
        const voice = [...document.querySelectorAll('audio')].find((a) => a.currentSrc.endsWith('/voice.wav'));
        return {
          pixel: Array.from(ctx.getImageData(0, 0, 1, 1).data),
          frame: window.player.getCurrentFrame(),
          seconds: voice?.currentTime,
          tone: window.tone(),
          audible: voice && !voice.paused && !voice.muted && voice.volume > 0 && !window.player.isMuted(),
        };
      }, png.toString('base64'));
      console.log(result);
      assert.ok(result.frame < frame + 30);
      assert.ok(result.pixel[0] > 200 && result.pixel[1] < 30 && result.pixel[2] < 30);
      assert.ok(result.audible && Math.abs(result.seconds - result.frame / 30) < 0.5);
      assert.ok(Math.abs(result.tone - 440) < 30);
    }
    assert.ok(missing > 0);
    assert.equal(emptyRequests, 0, '静音占位不应加载原声');
    assert.deepEqual(errors, []);
    console.log('Player crossed cut after HTTP 404');
    await page.close();
    await verifyPreviewClockAndPicture(browser, fixture.outputFiles[0].text, sample);
  } finally {
    await browser.close();
  }
}

await testPlayer();
