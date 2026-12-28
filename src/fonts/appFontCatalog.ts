// Shared by the editor and the offline OGraf renderer. Keep this table free
// of browser storage, OS font discovery, and network font loaders.
import { LOCAL_CJK_FONTS, normalizeFontKey } from './localFonts';

export type FontSource = 'google' | 'bundled' | 'system' | 'custom';

export interface FontCatalogEntry {
  family: string;
  aliases: string[];
  loadable: boolean;
  source: FontSource;
}

export interface GoogleFontCatalogEntry extends FontCatalogEntry {
  source: 'google';
}

export const GOOGLE_FONT_CATALOG: readonly GoogleFontCatalogEntry[] = [
  { family: 'Anton', aliases: [], loadable: true, source: 'google' },
  { family: 'Archivo Black', aliases: [], loadable: true, source: 'google' },
  { family: 'Bangers', aliases: [], loadable: true, source: 'google' },
  { family: 'Barlow Condensed', aliases: [], loadable: true, source: 'google' },
  { family: 'Bowlby One', aliases: [], loadable: true, source: 'google' },
  { family: 'Caveat', aliases: [], loadable: true, source: 'google' },
  { family: 'Cormorant Garamond', aliases: [], loadable: true, source: 'google' },
  { family: 'DM Sans', aliases: [], loadable: true, source: 'google' },
  { family: 'Dancing Script', aliases: [], loadable: true, source: 'google' },
  { family: 'Fraunces', aliases: [], loadable: true, source: 'google' },
  { family: 'Fredoka', aliases: [], loadable: true, source: 'google' },
  { family: 'Inter', aliases: [], loadable: true, source: 'google' },
  { family: 'Inter Tight', aliases: [], loadable: true, source: 'google' },
  { family: 'LXGW WenKai TC', aliases: ['LXGW WenKai', '霞鹜文楷'], loadable: true, source: 'google' },
  { family: 'Libre Baskerville', aliases: [], loadable: true, source: 'google' },
  { family: 'Montserrat', aliases: [], loadable: true, source: 'google' },
  { family: 'Mulish', aliases: [], loadable: true, source: 'google' },
  { family: 'Newsreader', aliases: [], loadable: true, source: 'google' },
  { family: 'Noto Serif SC', aliases: [], loadable: true, source: 'google' },
  { family: 'Noto Serif TC', aliases: [], loadable: true, source: 'google' },
  { family: 'Nunito', aliases: [], loadable: true, source: 'google' },
  { family: 'Oswald', aliases: [], loadable: true, source: 'google' },
  { family: 'Pinyon Script', aliases: [], loadable: true, source: 'google' },
  { family: 'Playfair Display', aliases: [], loadable: true, source: 'google' },
  { family: 'Roboto', aliases: [], loadable: true, source: 'google' },
  { family: 'Sora', aliases: [], loadable: true, source: 'google' },
  { family: 'Space Mono', aliases: [], loadable: true, source: 'google' },
  { family: 'Special Elite', aliases: [], loadable: true, source: 'google' },
  { family: 'Unbounded', aliases: [], loadable: true, source: 'google' },
  { family: 'VT323', aliases: [], loadable: true, source: 'google' },
  { family: 'ZCOOL QingKe HuangYou', aliases: ['站酷庆科黄油体'], loadable: true, source: 'google' },
];

export const FONT_CATALOG: readonly FontCatalogEntry[] = [
  ...GOOGLE_FONT_CATALOG,
  ...LOCAL_CJK_FONTS.map((font) => ({
    family: font.family,
    aliases: [...font.aliasZh, font.importName],
    loadable: true as const,
    source: 'bundled' as const,
  })),
];

const byName = new Map<string, FontCatalogEntry>();
for (const entry of FONT_CATALOG) {
  for (const name of [entry.family, ...entry.aliases]) {
    const key = normalizeFontKey(name);
    if (!byName.has(key)) byName.set(key, entry);
  }
}

export function appFontForFamily(family: string): FontCatalogEntry | undefined {
  return byName.get(normalizeFontKey(family));
}
