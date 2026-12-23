import assert from 'node:assert/strict';
import sharp from 'sharp';

// A muted clip at 40.70s starts 0.50s into its file. Its 6.10s clock must
// never stand in for the voice or seek the timeline back from 46.30s.
function mountPreview(proxy) {
  const { createRoot, h, Player, Composition, usePreviewProjectDoc, setPreviewSourceMode,
    useRef, useCallback, usePlayheadPaint } = window.fixture;
  setPreviewSourceMode('original');
  const voice = { id: 'a', track: 'a', kind: 'audio', src: '/media/uploads/test.wav',
    startFrame: 0, durationInFrames: 1800, volume: 1 };
  const clip = { id: 'v', track: 'v', kind: 'video', src: '/media/uploads/test.mp4',
    startFrame: 1221, srcInFrame: 15, durationInFrames: 189, volume: 0 };
  const next = { ...clip, id: 'next', startFrame: 1410, src: '/media/uploads/next.mp4',
    srcInFrame: 30, durationInFrames: 150, sourceRevision: 'rev-cut' };
  if (proxy) next.src = '/api/preview-proxy-file?src=%2Fmedia%2Fuploads%2Fnext.mp4&sourceRevision=rev-cut';
  const doc = { assets: [], activeTimelineId: 't', timelines: [{
    id: 't', fps: 30, width: 320, height: 180, fit: 'contain',
    tracks: { v: { kind: 'video', muted: true }, a: { kind: 'audio' } }, items: [clip, next, voice],
  }] };
  function Preview() {
    const { state } = usePreviewProjectDoc(doc, 't');
    const playerRef = useRef(null);
    const getAudibleItem = useCallback(() => ({
      startFrame: 0, playbackRate: 1, srcInFrame: 0, src: voice.src,
    }), []);
    const hook = usePlayheadPaint({ playerRef, fps: 30, total: 1800, px: 1, getAudibleItem });
    window.snapshot = () => ({
      frame: playerRef.current.getCurrentFrame(),
      head: hook.playheadRef.current,
      seconds: [...document.querySelectorAll('audio')].find(a => a.currentTime > 0)?.currentTime,
    });
    window.playerRef = playerRef;
    window.cached = state.items[2].src.startsWith('blob:');
    return h(Player, { ref: playerRef, component: Composition, inputProps: { state },
      style: { width: 320, height: 180 }, compositionWidth: 320, compositionHeight: 180,
      durationInFrames: 1800, fps: 30, acknowledgeRemotionLicense: true, spaceKeyToPlayOrPause: false });
  }
  createRoot(document.getElementById('root')).render(h(Preview));
}

async function serveMedia(route, data, contentType) {
  const range = /^bytes=(\d+)-(\d*)/.exec(route.request().headers().range ?? '');
  const start = range ? Number(range[1]) : 0;
  const end = range?.[2] ? Math.min(Number(range[2]), data.length - 1) : data.length - 1;
  const headers = { 'accept-ranges': 'bytes' };
  if (range) headers['content-range'] = `bytes ${start}-${end}/${data.length}`;
  return route.fulfill({ status: range ? 206 : 200, contentType, headers, body: data.subarray(start, end + 1) });
}

async function pixel(page) {
  const png = await page.locator('#root').screenshot();
  return [...await sharp(png).extract({ left: 160, top: 90, width: 1, height: 1 }).raw().toBuffer()];
}

export async function verifyPreviewClockAndPicture(browser, bundle, sample) {
  const video = sample('color=c=green:s=320x180:r=30:d=16', '-c:v', 'libx264',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-g', '15', '-f', 'mp4');
  const audio = sample('anullsrc=r=16000:cl=mono', '-t', '60', '-f', 'wav');
  const still = await sharp({ create: { width: 320, height: 180, channels: 3, background: '#2345fa' } }).jpeg().toBuffer();
  for (const native of [true, false]) {
    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    const errors = [];
    const frames = [];
    page.on('pageerror', err => errors.push(err.message));
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    try {
      await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin !== 'http://localhost') return route.abort();
        if (url.pathname === '/') return route.fulfill({ contentType: 'text/html',
          body: '<body style="margin:0;background:#888"><div id="root"></div></body>' });
        if (url.pathname === '/api/media-frame') {
          const time = Number(url.searchParams.get('time'));
          frames.push([url.searchParams.get('src'), time, url.searchParams.get('sourceRevision')]);
          if (time === 4 && native && frames.filter(([, t]) => t === 4).length === 1) {
            return route.fulfill({ status: 503, body: '' });
          }
          return route.fulfill({ contentType: 'image/jpeg', body: still });
        }
        if (url.pathname === '/api/preview-proxy-file') {
          await gate;
          return serveMedia(route, video, 'video/mp4');
        }
        if (url.pathname.endsWith('next.mp4')) await gate;
        if (url.pathname.endsWith('.mp4')) return serveMedia(route, video, 'video/mp4');
        if (url.pathname.endsWith('.wav')) return serveMedia(route, audio, 'audio/wav');
        return route.abort();
      });
      await page.goto('http://localhost/');
      if (native) await page.evaluate(() => { delete window.VideoDecoder; delete window.AudioDecoder; });
      await page.addScriptTag({ content: bundle });
      await page.evaluate(mountPreview, !native);
      await page.waitForFunction(() => window.cached && window.playerRef.current);
      await page.evaluate(() => window.playerRef.current.seekTo(1363));
      await page.waitForFunction(() => window.snapshot().frame === 1363);
      if (native) await page.waitForFunction(() => document.querySelector('video')?.readyState >= 2);
      await page.evaluate(() => window.playerRef.current.play());
      await page.waitForFunction(() => window.snapshot().frame >= 1384);
      const first = await page.evaluate(() => window.snapshot());
      await page.waitForFunction(() => window.snapshot().frame >= 1418);
      const late = await page.evaluate(() => window.snapshot());
      const waiting = await pixel(page);
      await page.evaluate(() => {
        window.playerRef.current.pause();
        window.playerRef.current.seekTo(1500);
      });
      // The second file is still pending. A scrub to frame 1500 must replace
      // the 1s poster with (1500 - 1410 + 30) / 30 = 4s from the same file.
      await page.waitForFunction(() => window.snapshot().frame === 1500);
      await page.waitForFunction(() => {
        const img = document.querySelector('[data-preview-still]');
        return img?.naturalWidth && new URL(img.src).searchParams.get('time') === '4';
      }, null, { timeout: 2500 });
      assert.equal(await page.evaluate(() => window.snapshot().head), 1500);
      // A small paused scrub must not retain the previous in-point. Rapid
      // scrubs should only extract the last requested frame.
      await page.evaluate(() => {
        for (const frame of [1460, 1490, 1503]) window.playerRef.current.seekTo(frame);
      });
      await page.waitForFunction(() => document.querySelector('[data-preview-still]')?.src.includes('time=4.1'),
        null, { timeout: 2500 });
      assert.deepEqual(frames.filter(([src]) => src.endsWith('next.mp4')).map(([, time]) => time),
        native ? [1, 4, 4, 4.1] : [1, 4, 4.1]);
      assert.ok(frames.filter(([src]) => src.endsWith('next.mp4')).every(([, , rev]) => rev === 'rev-cut'));
      release();
      await page.evaluate(() => window.playerRef.current.play());
      await page.waitForFunction(() => window.snapshot().frame >= 1512);
      await page.evaluate(() => window.playerRef.current.pause());
      const paused = await page.evaluate(() => window.snapshot());
      console.log({ native, first, late, paused, waiting, frames });
      for (const snapshot of [first, late, paused]) {
        assert.ok(Math.abs(snapshot.frame - snapshot.head) < 8, 'playhead followed the muted video clock');
      }
      assert.ok(paused.frame >= late.frame, 'late metadata rewound the Player');
      assert.ok(paused.frame >= 1512, 'late metadata overrode the scrub');
      if (first.seconds !== undefined) {
        assert.ok(Math.abs(first.seconds - first.frame / 30) < 0.45);
        assert.ok(late.seconds > first.seconds, 'voice stopped for the delayed cut');
      }
      assert.ok(waiting[2] > 200, 'late cut exposed an empty video layer');
      assert.ok(frames.some(([src, time]) => src.endsWith('next.mp4') && time === 1), 'wrong source in-point');
      await page.waitForFunction(() => !document.querySelector('[data-preview-still]'));
      const decoded = await pixel(page);
      assert.ok(decoded[1] > 85 && decoded[2] < 60, 'video did not replace the temporary frame');
      assert.deepEqual(errors, []);
    } finally {
      release();
      await page.close();
    }
  }
}
