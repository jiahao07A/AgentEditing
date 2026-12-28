import { normalizeFontKey } from './localFonts';
import { appFontForFamily, FONT_CATALOG, type FontSource } from './appFontCatalog';
import { getAllDiscoveredFonts, isInstalledFont } from './systemFonts';

export { FONT_CATALOG, GOOGLE_FONT_CATALOG, type FontSource, type FontCatalogEntry, type GoogleFontCatalogEntry } from './appFontCatalog';

const GENERIC_FAMILIES: Record<string, true> = {
  serif: true, sansserif: true, monospace: true, cursive: true, fantasy: true,
  systemui: true, uisansserif: true, uiserif: true, uimonospace: true,
  uirounded: true, applesystem: true, blinkmacsystemfont: true, segoeui: true,
  helveticaneue: true, helvetica: true, arial: true, timesnewroman: true,
  couriernew: true, georgia: true,
};


export function isGenericFontFamily(family: string): boolean {
  const key = normalizeFontKey(family.split(',')[0]?.trim().replace(/^["']|["']$/g, '') ?? '');
  return !key || key in GENERIC_FAMILIES;
}

/** Quote individual native families, preserving explicit CSS stacks. */
export function fontFamilyCss(family: string, fallback: string): string {
  const raw = family.trim();
  if (!raw) return fallback;
  if (raw.includes(',')) return raw;
  const clean = raw.replace(/^["']|["']$/g, '');
  return `${isGenericFontFamily(clean) ? clean : JSON.stringify(clean)}, ${fallback}`;
}

export function resolveCanonicalFamily(name: string): string | null {
  const key = normalizeFontKey(name.split(',')[0]?.trim().replace(/^["']|["']$/g, '') ?? '');
  if (!key) return null;
  const appFont = appFontForFamily(name.split(',')[0] ?? '');
  if (appFont) return appFont.family;
  for (const sysFont of getAllDiscoveredFonts()) {
    if (normalizeFontKey(sysFont) === key) return sysFont;
  }
  return null;
}

export function isLoadableFontFamily(family: string): boolean {
  if (isGenericFontFamily(family)) return true;
  const canonical = resolveCanonicalFamily(family);
  return FONT_CATALOG.some((entry) => entry.family === canonical) || isInstalledFont(canonical ?? family);
}

export interface FontSearchHit {
  family: string;
  aliases: string[];
  loadable: boolean;
  source: FontSource;
}

export function searchFontCatalog(query: string, limit = 25): FontSearchHit[] {
  const normalized = normalizeFontKey(query);
  if (!normalized) return [];
  const hits: FontSearchHit[] = [];
  const seen = new Set<string>();
  for (const entry of FONT_CATALOG) {
    const haystack = [entry.family, ...entry.aliases].map(normalizeFontKey).join(' ');
    if (haystack.includes(normalized) || normalizeFontKey(entry.family).includes(normalized)) {
      hits.push({ ...entry });
      seen.add(normalizeFontKey(entry.family));
      if (hits.length >= limit) break;
    }
  }
  if (hits.length < limit) {
    for (const sysFont of getAllDiscoveredFonts()) {
      const norm = normalizeFontKey(sysFont);
      if (seen.has(norm)) continue;
      if (norm.includes(normalized)) {
        hits.push({
          family: sysFont,
          aliases: [],
          loadable: isInstalledFont(sysFont),
          source: isInstalledFont(sysFont) ? 'system' : 'custom',
        });
        seen.add(norm);
        if (hits.length >= limit) break;
      }
    }
  }
  hits.sort((a, b) => Number(b.loadable) - Number(a.loadable));
  return hits;
}
