import { appFontForFamily } from './appFontCatalog';

/** Offline OGraf hosts do not run the editor's local or Google font loaders. */
export function graphicFontDependency(family: string): string | undefined {
  const face = appFontForFamily(family);
  if (face) return (face.source === 'google' ? 'Google 字体 ' : '内置字体 ') + face.family;
}

const FONT_PROP_KEYS = new Set([
  'fontFamily', 'fontfamily', 'font_family', 'font', 'headingFont', 'bodyFont', 'titleFont',
]);

export function pushFamily(into: Set<string>, raw: unknown): void {
  if (typeof raw !== 'string') return;
  for (const part of raw.split(',')) {
    const face = part.trim().replace(/^["']|["']$/g, '');
    if (face) into.add(face);
  }
}

export function scanObjectForFonts(obj: unknown, into: Set<string>, depth = 0): void {
  if (!obj || depth > 6 || typeof obj === 'string') return;
  if (Array.isArray(obj)) {
    for (const value of obj) scanObjectForFonts(value, into, depth + 1);
    return;
  }
  if (typeof obj !== 'object') return;
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    if (isFontProp(key)) pushFamily(into, value);
    else if (value && typeof value === 'object') scanObjectForFonts(value, into, depth + 1);
  }
}

// CSS font shorthand places the family list after the size and optional line height.
export function shorthandFamilies(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const size = /(?:^|\s)(?:\d*\.?\d+(?:[a-z]+|%)|(?:xx?-)?(?:small|large)|medium|smaller|larger)(?:\s*\/\s*\S+)?\s+/i;
  const match = size.exec(value);
  if (match) return value.slice(match.index + match[0].length);
}

export function isFontProp(key: string): boolean {
  return FONT_PROP_KEYS.has(key) || /fontfamily/i.test(key);
}
