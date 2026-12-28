import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { Easing, interpolate, interpolateColors, random, spring } from 'remotion';
import { HostReact as React } from '../../template-react';
import { designFrame, type OGrafDesign } from '../../../shared/ograf';
import type { MgComponent } from '../../template-host';
import { graphicFontDependency, pushFamily, shorthandFamilies } from '../../fonts/graphicFonts';
import { checkHostProps, checkHostTag, checkTemplateKey } from './template-policy';

function seededRandom(seed: unknown) {
  if (typeof seed !== 'string' && !(typeof seed === 'number' && Number.isFinite(seed))) {
    throw new Error('OGraf 随机数需要固定的数字或字符串种子');
  }
  return random(seed);
}

const success = { statusCode: 200 };
const maxSteps = 50_000;
const maxArrayLength = 10_000;
function checkArrayLength(length: number) {
  if (!Number.isSafeInteger(length) || length < 0 || length > maxArrayLength) {
    throw new Error('OGraf 数组超过渲染限制');
  }
}

function boundedArray(...args: unknown[]) {
  checkArrayLength(args.length === 1 && typeof args[0] === 'number' ? args[0] : args.length);
  return Array(...args);
}
boundedArray.from = (value: ArrayLike<unknown>, map?: (value: unknown, index: number) => unknown) => {
  checkArrayLength(Number(value.length));
  return map ? Array.from(value, map) : Array.from(value);
};
boundedArray.of = (...values: unknown[]) => { checkArrayLength(values.length); return values; };
boundedArray.isArray = Array.isArray;

// The offline package has no app FontFaces. Check final, computed values too,
// including helper functions and fonts that first appear on later frames.
function checkRenderedFonts(props: Record<string, unknown> | null) {
  if (!props) return;
  const style = props.style as Record<string, unknown> | undefined;
  if (!style?.fontFamily && !style?.font && !style?.['font-family'] && !props.fontFamily && !props['font-family']) return;
  const families = new Set<string>();
  for (const value of [props.fontFamily, props['font-family'], style?.fontFamily, style?.['font-family'], shorthandFamilies(style?.font)]) {
    pushFamily(families, value);
  }
  for (const family of families) {
    const dependency = graphicFontDependency(family);
    if (dependency) throw new Error('OGraf 无法加载' + dependency + '，请使用应用渲染此动画。');
  }
}

const createElement = ((type: unknown, props: unknown, ...children: unknown[]) => {
  if (typeof type === 'string') {
    checkHostTag(type);
    checkHostProps(props as Record<string, unknown> | null);
    checkRenderedFonts(props as Record<string, unknown> | null);
  } else if (type !== React.Fragment && typeof type !== 'function') {
    throw new Error('不支持的 OGraf 组件类型');
  }
  return React.createElement(type as never, props as never, ...(children as React.ReactNode[]));
}) as typeof React.createElement;
const templateReact = Object.freeze({ createElement, Fragment: React.Fragment });
const AbsoluteFill = ({ style, ...props }: React.ComponentProps<'div'>) =>
  createElement('div', { ...props, style: {
    position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'flex', flexDirection: 'column', ...style,
  } });

export function createGraphic(design: Omit<OGrafDesign, 'code'>, factory: (bindings: object) => MgComponent) {
  const { width, height, canvasWidth, canvasHeight, rate, duration, props } = design;
  const config = { width: canvasWidth, height: canvasHeight, durationInFrames: duration, fps: rate.numerator / rate.denominator };
  const scale = (design.fit === 'cover' ? Math.max : Math.min)(canvasWidth / width, canvasHeight / height);
  return class extends HTMLElement {
    private readonly layer = document.createElement('div');
    private renderError: unknown;
    private readonly root = createRoot(this.layer, { onUncaughtError: error => { this.renderError = error; } });
    private frame = 0;
    private steps = 0;

    constructor() {
      super();
      const canvas = document.createElement('div');
      Object.assign(canvas.style, {
        position: 'absolute', inset: '0', width: canvasWidth + 'px', height: canvasHeight + 'px',
        overflow: 'hidden', display: 'flex', alignItems: 'center', justifyContent: 'center',
      });
      Object.assign(this.layer.style, {
        position: 'relative', flexShrink: '0', width: width + 'px', height: height + 'px', transform: 'scale(' + scale + ')',
      });
      canvas.append(this.layer);
      this.attachShadow({ mode: 'open' }).append(canvas);
    }

    async load() { return this.goToTime({ timestamp: 0 }); }
    async goToTime({ timestamp }: { timestamp: number }) {
      this.frame = designFrame(timestamp, design);
      this.steps = 0;
      this.renderError = undefined;
      // A seek starts with new template bindings and props, including local
      // module variables. Repeated/backwards seeks must not accumulate state.
      const Component = factory({
        React: templateReact, AbsoluteFill, spring, Easing, interpolate, interpolateColors, random: seededRandom,
        Array: boundedArray,
        __ografStep: () => { if (++this.steps > maxSteps) throw new Error('OGraf 超过单帧计算限制'); },
        __ografKey: checkTemplateKey,
        useCurrentFrame: () => this.frame, useVideoConfig: () => ({ ...config }),
      });
      flushSync(() => this.root.render(React.createElement(Component, { item: { props: structuredClone(props), width, height } })));
      if (this.renderError) throw this.renderError;
      return success;
    }
    // Static single-step graphics have no trigger-relative or editable data state.
    async setActionsSchedule() { return success; }
    async playAction() { return { ...success, currentStep: 1 }; }
    async stopAction() { return { ...success, currentStep: 0 }; }
    async updateAction() { return success; }
    async customAction() { return success; }
    async dispose() { this.root.unmount(); return success; }
  };
}
