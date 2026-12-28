import type { ReactNode } from 'react';
import { AbsoluteFill, useCurrentFrame, useVideoConfig } from 'remotion';
import type { TimelineItem } from './types';
import { zoomAt } from './zoom';
import { appearanceAt } from './clipFade';

export function ClipWrapper({ item, frameOffset = 0, hiddenByCaptions = false, keepZoomLayer = false, children }: {
  item: TimelineItem;
  frameOffset?: number;
  hiddenByCaptions?: boolean;
  /** Keep the same decoder mounted when only one side of a split has zoom. */
  keepZoomLayer?: boolean;
  children: (borderRadius: number) => ReactNode;
}) {
  const frame = useCurrentFrame() + frameOffset;
  const { width, height } = useVideoConfig();
  const appearance = appearanceAt(item, frame, hiddenByCaptions, { width, height });
  let foreground = children(appearance.borderRadius);
  if (item.zoom || keepZoomLayer) {
    const zoom = item.zoom && zoomAt(item.zoom, frame, item.durationInFrames);
    foreground = (
      <AbsoluteFill style={zoom ? {
        transform: `scale(${zoom.magnification})`,
        transformOrigin: `${zoom.focalX * 100}% ${zoom.focalY * 100}%`,
      } : undefined}>
        {foreground}
      </AbsoluteFill>
    );
  }
  const { clipPath, ...rest } = appearance.foregroundStyle;
  return (
    <AbsoluteFill
      style={{
        opacity: appearance.opacity,
        ...rest,
        clipPath,
      }}
    >
      {foreground}
    </AbsoluteFill>
  );
}
