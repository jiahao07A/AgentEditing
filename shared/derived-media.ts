import { kindOfDescriptor } from './media-kind.js';

const SUFFIXES = ['.normalized.mp4', '.alpha.webm', '.preview.jpg', '.preview.png'] as const;

export function derivedMediaSuffix(name: string) {
  return SUFFIXES.find(suffix => name.length > suffix.length && name.toLowerCase().endsWith(suffix));
}

export function uploadFileStem(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

/** Upload queue namespace shared by a parent and its generated working copies. */
export function derivedFamilyMutationKey(name: string): string {
  const suffix = derivedMediaSuffix(name);
  return '\0derived:' + (suffix ? name.slice(0, -suffix.length) : uploadFileStem(name));
}

/** Generator input names that can produce the exact derived key. */
export function possibleMediaOriginal(derived: string, original: string): boolean {
  const suffix = derivedMediaSuffix(derived);
  if (!suffix || derivedMediaSuffix(original) || derived === original) return false;
  if (uploadFileStem(original) !== derived.slice(0, -suffix.length)) return false;
  if (suffix === '.alpha.webm') return original.toLowerCase().endsWith('.mov');
  if (suffix.startsWith('.preview.')) return kindOfDescriptor(original) === 'image';
  return kindOfDescriptor(original) === 'video' || /\.mxf$/i.test(original) || !original.includes('.');
}
