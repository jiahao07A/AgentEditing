// Single source of truth for user-facing file naming, shared by both hosts on
// purpose: the browser decides the name the user sees in the export dialog and
// the server writes that name to disk. Two copies of this rule would drift the
// moment either side gained a character class the other lacked.
const FORBIDDEN_FILE_NAME_CHARS = /[/\\:*?"<>|]+/g;
export const MAX_EXPORT_FILENAME_BYTES = 240;

const utf8 = new TextEncoder();
const graphemes = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : undefined;

/** Fit a sanitized stem while preserving the extension and any collision suffix. */
export function fitExportFilename(stem: string, suffix: string): string {
  const budget = MAX_EXPORT_FILENAME_BYTES - utf8.encode(suffix).byteLength;
  if (utf8.encode(stem).byteLength <= budget) return stem + suffix;
  let remaining = budget;
  let end = 0;
  const segments = graphemes?.segment(stem);
  for (const part of segments ?? stem) {
    const segment = typeof part === 'string' ? part : part.segment;
    remaining -= utf8.encode(segment).byteLength;
    if (remaining < 0) break;
    end += segment.length;
  }
  return (stem.slice(0, end).trimEnd() || 'clip') + suffix;
}

function replaceControlCharacters(value: string): string {
  return Array.from(value, (character) => {
    const codePoint = character.codePointAt(0);
    return codePoint !== undefined && codePoint < 32 ? '_' : character;
  }).join('');
}

/** Preserve Unicode while replacing characters forbidden by common filesystems. */
export function sanitizeFileName(value: string, fallback: string): string {
  return replaceControlCharacters(value)
    .replace(FORBIDDEN_FILE_NAME_CHARS, '_')
    .trim() || fallback;
}
