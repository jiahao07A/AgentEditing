import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Video, type VideoProps } from '@remotion/media';
import { Internals, getRemotionEnvironment, useCurrentFrame, useVideoConfig } from 'remotion';
import { isPreviewable } from './clipPreview';
import { sourceFrameAt } from '../editor/sourceLimit';

// Never stall the voice for a video decode. A newly mounted decoder doesn't
// have a last frame to hold, so cover slow starts with a frame from this cut.
const NEVER_BLOCK = () => ({ unblock: () => {} });

type PreviewVideoProps = VideoProps & { sourceRevision?: string };

function stillUrl(src: string, seconds: number, sourceRevision?: string): string | null {
  const params = src.startsWith('/api/preview-proxy-file?')
    ? new URL(src, document.baseURI).searchParams
    : new URLSearchParams({ src });
  const original = params.get('src') ?? undefined;
  // The frame endpoint emits JPEG. Never cover a transparent overlay with it.
  if (!isPreviewable(original) || /\.webm(?:[?#]|$)/i.test(original)) return null;
  if (sourceRevision) params.set('sourceRevision', sourceRevision);
  // Previous immutable previews sampled the frame after the requested cut.
  params.set('frameMode', 'hold');
  params.set('time', String(seconds));
  return `/api/media-frame?${params}`;
}

function FirstPicture({ src, trimBefore = 0, playbackRate = 1, style, objectFit, sourceRevision }: PreviewVideoProps) {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const playing = Internals.usePlaying();
  const previous = useRef(frame);
  const [target, setTarget] = useState(frame);
  // Sample the premounted in-point once. Re-target a pending still after a
  // seek, without spawning an FFmpeg extraction for each playback frame.
  useEffect(() => {
    const delta = frame - previous.current;
    previous.current = frame;
    if (!playing || delta < 0 || delta > fps / 4) setTarget(frame);
  }, [frame, fps, playing]);
  const start = sourceFrameAt({ srcInFrame: trimBefore, playbackRate }, target) / fps;
  const url = useMemo(() => stillUrl(src, start, sourceRevision), [src, start, sourceRevision]);
  return url ? <PendingStill key={url} url={url} style={style} objectFit={objectFit} /> : null;
}

function PendingStill({ url, style, objectFit }: Pick<VideoProps, 'style' | 'objectFit'> & { url: string }) {
  const [attempt, setAttempt] = useState(0);
  const [requested, setRequested] = useState(false);
  useEffect(() => {
    // The player premounts clips 1s before a cut. Skip warm decoders and
    // allow one retry if the local frame worker was temporarily unavailable.
    if (attempt > 1) return;
    const timer = setTimeout(() => setRequested(true), attempt === 0 ? 150 : 300);
    return () => clearTimeout(timer);
  }, [attempt]);
  if (!requested) return null;
  return <img data-preview-still="" alt="" src={url}
    onError={() => { setRequested(false); setAttempt(n => n + 1); }}
    style={{ ...style, position: 'absolute', inset: 0, objectFit, pointerEvents: 'none' }} />;
}

function LiveVideo({ sourceRevision, ...props }: PreviewVideoProps) {
  const [ready, setReady] = useState(false);
  const { onVideoFrame } = props;
  const firstFrame = useCallback((image: CanvasImageSource) => {
    setReady(true);
    onVideoFrame?.(image);
  }, [onVideoFrame]);
  // The native HTML fallback doesn't forward the WebCodecs frame callback.
  const onData = (event: React.SyntheticEvent<HTMLElement>) => {
    const video = event.currentTarget;
    if (video instanceof HTMLVideoElement && !video.seeking && video.readyState >= 2) setReady(true);
  };
  return <>
    <Video {...props} onVideoFrame={ready ? onVideoFrame : firstFrame}
      onLoadedData={onData} onSeeked={onData} />
    {!ready && <FirstPicture {...props} sourceRevision={sourceRevision} />}
  </>;
}

export function NonBlockingVideo({ sourceRevision, ...props }: PreviewVideoProps) {
  const buffer = useContext(Internals.BufferingContextReact);
  const value = useMemo(() => (buffer ? { ...buffer, addBlock: NEVER_BLOCK } : null), [buffer]);
  const env = getRemotionEnvironment();
  if (!value || !env.isPlayer || env.isRendering) return <Video {...props} />;
  return <Internals.BufferingContextReact.Provider value={value}>
    <LiveVideo key={JSON.stringify([props.src, sourceRevision])} {...props} sourceRevision={sourceRevision} />
  </Internals.BufferingContextReact.Provider>;
}
