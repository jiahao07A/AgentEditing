import type { TimelineItem, TimelineState } from '../../editor/types';
import { motionGraphicDesignKey } from '../motionGraphicRefs';
import { ografFrameRate, type OGrafDesign } from '../../../shared/ograf';

export function buildOGrafDesign(item: TimelineItem, state: TimelineState): OGrafDesign {
  if (item.kind !== 'motion-graphic' || !item.code) throw new Error('动画缺少 JSX 源码');
  const duration = item.designDurationInFrames ?? item.durationInFrames;
  const start = item.designDurationInFrames ? item.srcInFrame ?? 0 : 0;
  if (start < 0 || start + item.durationInFrames > duration) throw new Error('动画区间超出设计时长');
  return {
    key: motionGraphicDesignKey(item, state), code: item.code, props: item.props ?? {},
    width: item.width ?? 1920, height: item.height ?? 1080,
    canvasWidth: state.width, canvasHeight: state.height, fit: state.fit ?? 'contain',
    rate: ografFrameRate(state.fps), duration,
  };
}
