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

async function pixel(page, left = 160) {
  const png = await page.locator('#root').screenshot();
  return [...await sharp(png).extract({ left, top: 90, width: 1, height: 1 }).raw().toBuffer()];
}

export async function verifyGraphicTrackMute(browser, bundle, sample, audio) {
  const video = sample('color=c=green:s=160x90:r=30:d=6', '-f', 'lavfi', '-i',
    'sine=frequency=330:duration=6', '-c:v', 'libx264', '-c:a', 'aac',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4');
  const page = await browser.newPage();
  const errors = [];
  page.setDefaultTimeout(12000);
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== 'http://localhost') return route.abort();
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
      if (url.pathname.endsWith('.wav')) return serveMedia(route, audio, 'audio/wav');
      if (url.pathname.endsWith('.mp4')) return serveMedia(route, video, 'video/mp4');
      return route.abort();
    });
    await page.goto('http://localhost/');
    await page.addScriptTag({ content: bundle });
    await page.evaluate(() => {
      const { createRoot, h, Player, Composition, flushSync, MgThumb } = window.fixture;
      // The same compiled template must honor two different tracks at once.
      const code = `const Graphic = ({item}) => <div data-graphic={item.props.id}>
        <Audio src={'/' + item.props.id + '.wav'} muted={false} />
        <Video src={'/' + item.props.id + '.mp4'} muted={false} />
        <audio data-native="a" muted={false} /><video data-native="v" />
        <audio data-quiet="" muted />
      </div>`;
      const root = createRoot(document.getElementById('root'));
      const dimensions = { fps: 30, width: 320, height: 180 };
      const clip = { startFrame: 0, durationInFrames: 180, width: 320, height: 180 };
      const graphic = (id) => ({ ...clip, id, track: id, kind: 'motion-graphic', code, props: { id } });
      const ref = (player) => { window.graphicPlayer = player; };
      window.paintGraphics = (parentMuted, childMuted) => {
        const state = { ...dimensions, id: 'root', tracks: { direct: { kind: 'video' },
          parent: { kind: 'video', muted: parentMuted } }, items: [graphic('direct'),
          { ...clip, kind: 'sequence', id: 'nested', track: 'parent', timelineId: 'inner' }] };
        const child = { ...dimensions, id: 'inner', tracks: { inside: { kind: 'video', muted: childMuted } },
          items: [graphic('inside')] };
        const project = { activeTimelineId: 'root', assets: [], timelines: [state, child] };
        flushSync(() => root.render(h(Player, { ref, component: Composition, inputProps: { state, project },
          compositionWidth: 320, compositionHeight: 180, durationInFrames: 180, fps: 30, loop: true,
          numberOfSharedAudioTags: 32, acknowledgeRemotionLicense: true })));
      };
      window.showGraphicThumb = () => root.render(h(MgThumb, { asset: graphic('thumb'), active: true, fps: 30 }));
      window.readGraphic = (id) => {
        const media = [...document.querySelectorAll('audio,video')];
        const host = document.querySelector('[data-graphic="' + id + '"]');
        const source = (ext) => media.find((el) => el.currentSrc && new URL(el.currentSrc).pathname === '/' + id + ext);
        const sound = source('.wav');
        const picture = source('.mp4');
        if (!host || !sound || !picture || picture.readyState < 2) return null;
        return [sound.muted || !sound.volume, picture.muted || !picture.volume,
          ...[...host.querySelectorAll('[data-native],[data-quiet]')].map((el) => el.muted)];
      };
      window.paintGraphics(false, false);
    });
    await page.waitForFunction(() => window.readGraphic('direct') && window.readGraphic('inside'));
    await page.evaluate(() => window.graphicPlayer.play());
    await page.waitForFunction(() => ['direct', 'inside'].every((id) =>
      [...document.querySelectorAll('audio')].some((el) => el.currentSrc.endsWith('/' + id + '.wav')
        && !el.paused && el.currentTime > 0.05 && !el.muted && el.volume > 0)));
    const audible = [false, false, false, false, true];
    const silent = [true, true, true, true, true];
    for (const [parent, child] of [[false, false], [true, false], [false, true], [false, false]]) {
      const result = await page.evaluate(async ([outer, inner]) => {
        window.paintGraphics(outer, inner);
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return [window.readGraphic('direct'), window.readGraphic('inside')];
      }, [parent, child]);
      assert.deepEqual(result, [audible, parent || child ? silent : audible],
        'graphic media mute flags for parent=' + parent + ', child=' + child);
    }
    await page.evaluate(() => window.showGraphicThumb());
    await page.waitForFunction(() => window.readGraphic('thumb'));
    assert.deepEqual(await page.evaluate(() => window.readGraphic('thumb')), silent);
    assert.deepEqual(errors, []);
    console.log('Graphic audio/video track mute, nested playback, shared templates and silent thumbnail passed');
  } catch (error) {
    console.error(errors, await page.evaluate(() => ({
      text: document.body.innerText.slice(0, 300),
      tags: [...document.querySelectorAll('audio,video')].filter((el) => !el.src.startsWith('data:'))
        .map((el) => [el.src.slice(0, 80), el.readyState, el.muted, el.error?.message]),
    })));
    throw error;
  } finally {
    await page.close();
  }
}

async function verifyAudibleClock(page, bundle) {
  await page.goto('http://localhost/');
  await page.addScriptTag({ content: bundle });
  await page.evaluate(() => {
    const { createRoot, h, Player, Composition, useRef, useCallback, usePlayheadPaint } = window.fixture;
    const voice = { id: 'voice', track: 'a', kind: 'audio', src: '/media/uploads/voice.mp3',
      startFrame: 15, srcInFrame: 30, playbackRate: 0.5, durationInFrames: 300, volume: 1 };
    const state = { id: 't', fps: 30, width: 320, height: 180, fit: 'contain',
      tracks: { a: { kind: 'audio' } }, items: [voice] };
    function Preview() {
      const playerRef = useRef(null);
      // Observe reads of the source in-point by the clock mapper. The Player
      // also knows the clip geometry, so give it the original object.
      const getAudibleItem = useCallback(() => ({
        ...voice, get srcInFrame() { window.clockReads++; return voice.srcInFrame; },
      }), []);
      const hook = usePlayheadPaint({ playerRef, fps: 30, total: 315, px: 1, getAudibleItem });
      const setPlayer = useCallback(player => {
        playerRef.current = player;
        window.clock = () => ({ head: hook.playheadRef.current, frame: player.getCurrentFrame() });
        window.playerRef = playerRef;
      }, [hook.playheadRef]);
      return h('div', { 'data-preview-player': '' }, h(Player, {
        ref: setPlayer, component: Composition, inputProps: { state }, initialFrame: 75,
        style: { width: 320, height: 180 }, compositionWidth: 320, compositionHeight: 180,
        numberOfSharedAudioTags: 32, durationInFrames: 315, fps: 30, acknowledgeRemotionLicense: true,
      }));
    }
    window.clockReads = 0;
    createRoot(document.getElementById('root')).render(h(Preview));
  });
  await page.waitForFunction(() => window.playerRef?.current);
  await page.evaluate(() => window.playerRef.current.play());
  await page.waitForFunction(() => {
    const el = [...document.querySelectorAll('[data-preview-player] audio')]
      .find(audio => audio.currentSrc.endsWith('/voice.mp3'));
    return el && !el.paused && !el.seeking && el.readyState >= 2 && el.currentTime > 2.1;
  });
  await page.waitForFunction(() => window.clock().frame >= 90);
  const result = await page.evaluate(() => {
    const { head, frame } = window.clock();
    const reads = window.clockReads;
    const player = window.playerRef.current;
    player.seekTo(180);
    return { head, frame, reads, seek: window.clock().head };
  });
  assert.ok(result.reads > 0, 'the audible MP3 clock must be sampled, got ' + JSON.stringify(result));
  assert.ok(Math.abs(result.head - result.frame) <= 15, 'audio and player clocks diverged');
  assert.equal(result.seek, 180, 'a seek during playback must release the previous audio clock immediately');
  await page.waitForFunction(reads => window.clock().frame >= 185 && window.clockReads > reads,
    result.reads, { timeout: 3000 });
  const isolated = await page.evaluate(async () => {
    const player = window.playerRef.current;
    const wrapper = player.getContainerNode().parentElement;
    const own = [...wrapper.querySelectorAll('audio')].find(audio => audio.currentSrc.endsWith('/voice.mp3'));
    const neighbor = document.createElement('div');
    neighbor.setAttribute('data-preview-player', '');
    document.getElementById('root').prepend(neighbor);
    const other = new Audio(own.src);
    neighbor.appendChild(other);
    await other.play();
    const sample = async () => {
      const reads = window.clockReads;
      for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame);
      return window.clockReads - reads;
    };
    const available = await sample();
    own.muted = true;
    const muted = await sample();
    own.muted = false;
    wrapper.prepend(other);
    const ambiguous = await sample();
    other.pause();
    player.pause();
    player.seekTo(200);
    return { available, muted, ambiguous };
  });
  assert.ok(isolated.available > 0, 'a different preview must not hide this preview’s clock');
  assert.equal(isolated.muted, 0, 'never use another preview’s audio when this preview is muted');
  assert.equal(isolated.ambiguous, 0, 'two active tags for the same URL must fall back to Player time');
  await page.waitForFunction(() => window.clock().head === 200);
  console.log('Verified shared audio clock, seek and isolation', result, isolated);
}

// The top video shares a decoder after splitting. It must still cover the
// lower track and the right segment's fade must start on its own first frame.
async function verifySharedLayers(page, bundle, native) {
  await page.goto('http://localhost/');
  if (native) await page.evaluate(() => { delete window.VideoDecoder; delete window.AudioDecoder; });
  await page.addScriptTag({ content: bundle });
  await page.evaluate(() => {
    const { createRoot, h, Player, Composition } = window.fixture;
    const root = createRoot(document.getElementById('root'));
    const clip = { id: 'clip', kind: 'video', track: 'top', src: '/media/uploads/test.mp4',
      volume: 0, srcInFrame: 0, startFrame: 30, durationInFrames: 90 };
    const bg = { id: 'bg', kind: 'solid', track: 'bottom', startFrame: 0, durationInFrames: 210,
      props: { color: '#ff0000' } };
    const state = { id: 't', fps: 30, width: 320, height: 180, fit: 'contain',
      trackOrder: ['top', 'bottom'], tracks: { top: { kind: 'video' }, bottom: { kind: 'video' } } };
    window.showPortrait = (shared) => {
      window.cutPlayer = null;
      const portrait = { ...clip, src: '/media/uploads/portrait.mp4', width: 180, height: 320 };
      const cut = { ...portrait, id: 'cut', startFrame: 60, srcInFrame: 30,
        zoom: { shape: 'instant', magnification: 1.5, focalPointX: 0, focalPointY: 0.5 } };
      const items = shared ? [bg, { ...portrait, durationInFrames: 30 }, cut] : [bg, cut];
      root.render(h(Player, { key: 'portrait' + shared, ref: player => { window.cutPlayer = player; },
        component: Composition, inputProps: { state: { ...state, items } }, initialFrame: 110,
        style: { width: 320, height: 180 }, compositionWidth: 320, compositionHeight: 180,
        durationInFrames: 210, fps: 30, acknowledgeRemotionLicense: true }));
    };
    window.showCut = (split, initialFrame, zoom = false) => {
      window.cutPlayer = null;
      const items = split
        ? [bg, clip, { ...clip, id: 'cut', startFrame: 120, srcInFrame: 90,
          ...(zoom ? { zoom: { magnification: 1.5 } } : { fadeInFrames: 30 }) }]
        : [bg, { ...clip, durationInFrames: 180 }];
      root.render(h(Player, { key: [split, zoom].join(), ref: player => { window.cutPlayer = player; },
        component: Composition, inputProps: { state: { ...state, items } }, initialFrame,
        style: { width: 320, height: 180 }, compositionWidth: 320, compositionHeight: 180,
        durationInFrames: 210, fps: 30, acknowledgeRemotionLicense: true }));
    };
  });
  const expectColor = async (color, label, left) => {
    let rgb;
    const deadline = Date.now() + 3500;
    do {
      rgb = await pixel(page, left);
      if (color === 'green' ? rgb[1] > 85 && rgb[0] < 60 : rgb[0] > 230 && rgb[1] < 30) return;
    } while (Date.now() < deadline);
    assert.fail(label + ': expected ' + color + ', got ' + rgb.join(','));
  };
  for (const split of [false, true]) {
    await page.evaluate(split => window.showCut(split, 55), split);
    await page.waitForFunction(() => window.cutPlayer?.getCurrentFrame() === 55);
    await expectColor('green', split ? 'shared upper track' : 'unsplit upper track');
  }
  for (const frame of [120, 150]) {
    await page.evaluate(frame => window.cutPlayer.seekTo(frame), frame);
    await page.waitForFunction(frame => window.cutPlayer.getCurrentFrame() === frame, frame);
    await expectColor(frame === 120 ? 'red' : 'green', 'fade at frame ' + frame);
  }
  await page.evaluate(() => window.showCut(true, 105, true));
  await page.waitForFunction(() => window.cutPlayer?.getCurrentFrame() === 105);
  await expectColor('green', 'before zoom');
  await page.evaluate(() => {
    window.decoder = document.querySelector('#root video, #root canvas');
    window.cutPlayer.play();
  });
  await page.waitForFunction(() => window.cutPlayer.getCurrentFrame() >= 125);
  assert.equal(await page.evaluate(() => {
    window.cutPlayer.pause();
    return window.decoder?.isConnected;
  }), true, 'a zoom on only one side of a split must not restart the shared decoder');
  await expectColor('green', 'after zoom');
  for (const shared of [false, true]) {
    await page.evaluate(shared => window.showPortrait(shared), shared);
    await page.waitForFunction(() => window.cutPlayer?.getCurrentFrame() === 110);
    await expectColor('green', 'portrait decoded', 200);
    await expectColor('red', 'portrait zoom uses canvas coordinates, shared=' + shared, 130);
  }
  console.log('Shared decoder track order, non-zero fade and zoom continuity passed', { native });
}

export async function verifyPreviewClockAndPicture(browser, bundle, sample) {
  const video = sample('color=c=green:s=320x180:r=30:d=16', '-c:v', 'libx264',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-g', '15', '-f', 'mp4');
  const portrait = sample('color=c=green:s=180x320:r=30:d=6', '-c:v', 'libx264',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-g', '15', '-f', 'mp4');
  const audio = sample('anullsrc=r=16000:cl=mono', '-t', '60', '-f', 'wav');
  const mp3 = sample('sine=frequency=440:duration=8', '-f', 'mp3');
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
        if (url.pathname.endsWith('portrait.mp4')) return serveMedia(route, portrait, 'video/mp4');
        if (url.pathname.endsWith('.mp4')) return serveMedia(route, video, 'video/mp4');
        if (url.pathname.endsWith('.wav')) return serveMedia(route, audio, 'audio/wav');
        if (url.pathname.endsWith('.mp3')) return serveMedia(route, mp3, 'audio/mpeg');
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
      // Pause alone changes playback state without necessarily changing the
      // frame. The temporary picture must still move off the cut's in-point.
      const held = await page.evaluate(() => {
        window.playerRef.current.pause();
        return window.snapshot().frame;
      });
      const heldTime = (held - 1410 + 30) / 30;
      await page.waitForFunction(time => {
        const img = document.querySelector('[data-preview-still]');
        return img?.naturalWidth && Number(new URL(img.src).searchParams.get('time')) === time;
      }, heldTime, { timeout: 2500 });
      await page.evaluate(() => window.playerRef.current.seekTo(1500));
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
      await page.waitForFunction(() => {
        const img = document.querySelector('[data-preview-still]');
        return img?.naturalWidth && new URL(img.src).searchParams.get('time') === '4.1';
      }, null, { timeout: 2500 });
      assert.deepEqual(frames.filter(([src]) => src.endsWith('next.mp4')).map(([, time]) => time),
        native ? [1, heldTime, 4, 4, 4.1] : [1, heldTime, 4, 4.1]);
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
      await verifySharedLayers(page, bundle, native);
      if (native) await verifyAudibleClock(page, bundle);
      assert.deepEqual(errors, []);
    } finally {
      release();
      await page.close();
    }
  }
}
