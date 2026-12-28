const hostTags = new Set((
  'div span p h1 h2 h3 h4 h5 h6 section article header footer main aside br hr b strong i em small s u sub sup ol ul li ' +
  'svg g defs symbol use title desc path rect circle ellipse line polyline polygon text tspan textPath marker pattern ' +
  'linearGradient radialGradient stop clipPath mask filter feBlend feColorMatrix feComponentTransfer feComposite ' +
  'feConvolveMatrix feDiffuseLighting feDisplacementMap feDistantLight feDropShadow feFlood feFuncA feFuncB feFuncG ' +
  'feFuncR feGaussianBlur feMerge feMergeNode feMorphology feOffset fePointLight feSpecularLighting feSpotLight feTile feTurbulence'
).split(' '));

export const fallbackTags = new Set(['audio', 'video', 'img', 'image', 'canvas', 'source']);

export function checkHostTag(tag: string): void {
  if (!hostTags.has(tag)) throw new Error('禁止嵌入宿主标签 ' + tag);
}

const deniedKeys = new Set([
  'constructor', '__proto__', 'prototype', 'caller', 'callee', 'arguments', 'dangerouslySetInnerHTML',
  '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__',
  'getPrototypeOf', 'setPrototypeOf', 'getOwnPropertyDescriptor', 'getOwnPropertyDescriptors',
  'defineProperty', 'defineProperties', 'toLocaleString', 'toLocaleLowerCase', 'toLocaleUpperCase', 'localeCompare',
]);

export function checkTemplateKey(key: unknown): string | number {
  if ((typeof key !== 'string' && typeof key !== 'number') || deniedKeys.has(String(key))) {
    throw new Error('不允许访问模板属性 ' + (typeof key === 'string' ? key : '非字符串或数字属性'));
  }
  return key;
}

export function checkHostProp(key: string): void {
  checkTemplateKey(key);
  if (/^(?:on|src)|^(?:ref|is|innerhtml|outerhtml)$/i.test(key)) throw new Error('禁止宿主属性 ' + key);
}

const fragment = /^#[\w:.-]+$/;
const fragmentUrl = /url\(\s*(?:'#[\w:.-]+'|"#[\w:.-]+"|#[\w:.-]+)\s*\)/gi;

function checkResourceValue(value: string): void {
  if (/(?:url\s*\(|image-set\s*\(|@import|\\|\/\*)/i.test(value.replace(fragmentUrl, ''))) {
    throw new Error('禁止加载外部图形资源');
  }
}

export function checkHostProps(props: Record<string, unknown> | null): void {
  for (const [key, value] of Object.entries(props ?? {})) {
    checkHostProp(key);
    if (key === 'style' && value && typeof value === 'object') {
      for (const [name, css] of Object.entries(value)) {
        checkTemplateKey(name);
        if (typeof css === 'string') checkResourceValue(css);
        else if (css != null && typeof css !== 'number' && typeof css !== 'boolean') throw new Error('不支持的样式属性值');
      }
    } else if (/^(?:href|xlink:?href)$/i.test(key) && value != null) {
      if (typeof value !== 'string' || !fragment.test(value)) throw new Error('图形引用只允许文档内片段');
    } else if (typeof value === 'string' && /^(?:fill|stroke|filter|mask|clip-?path|cursor|marker)/i.test(key)) {
      checkResourceValue(value);
    }
  }
}
