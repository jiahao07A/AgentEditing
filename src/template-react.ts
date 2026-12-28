import * as React from 'react';

// One compiled template may be mounted on several tracks. Read the mute flag
// at the media element, without changing the cached template or its props.
export const TemplateTrackMuted = React.createContext(false);

export function withTemplateMute<T extends React.ElementType>(Media: T) {
  return function TemplateMedia(props: React.ComponentProps<T>) {
    const muted = React.useContext(TemplateTrackMuted);
    return React.createElement(Media, muted ? { ...props, muted: true } : props);
  };
}

const NativeAudio = withTemplateMute('audio');
const NativeVideo = withTemplateMute('video');

// MG codegen (including imported MG) sometimes treats pure CSS camel case properties as JSX properties and writes them directly in
// On a host/SVG element, for example `<rect mixBlendMode="overlay" />`. React 19 will report both warning and
// Just discard it - blended mode silently fails. `mix-blend-mode` is CSS-only (never legal DOM/SVG
// attribute), so it is always right to move it into style when creatingElement: both to eliminate the warning and to make the mix really effective.
// Only move this attribute with zero ambiguity (filter/mask/clipPath, etc. are legal SVG attributes and must not be touched).
const CSS_ONLY_PROPS = ['mixBlendMode'] as const;

const createElementSafe = ((type: unknown, props: unknown, ...children: unknown[]) => {
  if (typeof type === 'string' && props && typeof props === 'object') {
    const p = props as Record<string, unknown>;
    let moved: Record<string, unknown> | null = null;
    for (const key of CSS_ONLY_PROPS) {
      if (key in p) (moved ??= {})[key] = p[key];
    }
    if (moved) {
      const { style, ...rest } = p;
      // Key: Delete the moved attribute from rest, otherwise it will still remain as a DOM attribute → React will still report a warning.
      for (const key of CSS_ONLY_PROPS) delete (rest as Record<string, unknown>)[key];
      // Explicit style overwrites the moved value (if the author also writes style.mixBlendMode, it shall prevail).
      props = { ...rest, style: { ...moved, ...(style as object | undefined) } };
    }
  }
  if (type === 'audio') type = NativeAudio;
  if (type === 'video') type = NativeVideo;
  return React.createElement(type as never, props as never, ...(children as React.ReactNode[]));
}) as typeof React.createElement;

// Handle native template media and CSS-only props at the classic JSX boundary.
// Use Proxy to forward all other members (Fragment/hooks/…), not affected by enumerability.
export const HostReact = new Proxy(React, {
  get: (target, prop, recv) => (prop === 'createElement' ? createElementSafe : Reflect.get(target, prop, recv)),
});
