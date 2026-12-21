import type { DirectoryImportMediaKind as MediaKind } from './directory-import.ts';

// Dropped camera files on Windows often have no MIME type.
const VIDEO_EXTENSIONS = [
  '.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi', '.mpeg', '.mpg',
  '.mts', '.m2ts', '.ts', '.3gp', '.3g2', '.wmv',
];
const IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp', '.avif', '.heic', '.heif'];
const AUDIO_EXTENSIONS = ['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.opus', '.flac'];

export function kindOfDescriptor(rawName: string, rawType = ''): MediaKind | null {
  const name = rawName.toLowerCase();
  const type = rawType.toLowerCase();
  const dot = name.lastIndexOf('.');
  const hasExtension = dot >= 0 && dot < name.length - 1;
  if (type === 'image/gif' || name.endsWith('.gif')) return 'gif';
  if (type === 'image/svg+xml' || name.endsWith('.svg')) return 'svg';
  if (VIDEO_EXTENSIONS.some((extension) => name.endsWith(extension))) return 'video';
  if (IMAGE_EXTENSIONS.some((extension) => name.endsWith(extension))) return 'image';
  if (AUDIO_EXTENSIONS.some((extension) => name.endsWith(extension))) return 'audio';
  if (hasExtension) return null;
  if (type.startsWith('video/')) return 'video';
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('audio/')) return 'audio';
  return null;
}
