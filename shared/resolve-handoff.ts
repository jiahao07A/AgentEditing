import type { TimelineState } from '../src/editor/types';

export const ografPathIssue = 'unsupported_ograf_path';
export const ografPathWarning = '达芬奇可能无法加载此路径下的原生动画。请将完整交接包复制到仅含 ASCII 字符的路径，再打开副本。工程名和原片路径可以保留中文。';

export interface ResolveRequest {
  /** Editor that initiated the handoff, before any asynchronous picker. */
  projectId?: string;
  grantId: string;
  state: TimelineState;
  title: string;
  includeHiddenTracks?: boolean;
  fallback?: boolean;
  /** Pre-render the animation sources before editing, keeping independent Resolve clips. */
  direct?: boolean;
  openInResolve?: boolean;
}

export interface HandoffProgress {
  phase: 'preflight' | 'compile' | 'carrier' | 'fallback' | 'prepare' | 'package' | 'connect' | 'import' | 'mount' | 'composite' | 'verify';
  frames?: { done: number; total: number };
  /** Per-clip fallback and reusable direct sources both need render time. */
  mixed?: boolean;
  done: number;
  total: number;
}

export interface HandoffResult {
  folder: string;
  designs: number;
  native: number;
  rendered: number;
  warnings: string[];
  project?: string;
  assemblyIssue?: string;
}

export interface NativeClip {
  id: string;
  key: string;
  lane: number;
  start: number;
  length: number;
  sourceIn: number;
}

export interface HandoffManifest {
  version: 2;
  direct?: boolean;
  title: string;
  duration: number;
  width: number;
  height: number;
  fps: number;
  tracks: { id: string; lane: number; muted: boolean; locked: boolean }[];
  designs: { key: string; duration: number }[];
  clips: NativeClip[];
  fallback: { id: string; key: string; reason: string }[];
  links: { path: string; stamp: string }[];
  media: {
    id: string; name: string; start: number; length: number; sourceIn: number; revision?: string;
    kind: 'video' | 'audio'; track: number; enabled: boolean;
    sourceOut: number; playbackRate: number;
    source: { link: number } | { fallback: string } | { design: string; offset: number };
  }[];
  files: Record<string, string>;
}

export function animationSourceFile(source: { design: string; offset: number }) {
  return 'direct/' + source.design + '-' + source.offset + '.mov';
}

export type ResolveConnection = 'missing' | 'unavailable' | 'offline' | 'unsupported' | 'busy' | 'rendering' | 'ready';

export interface HandoffCheck {
  connection: ResolveConnection;
  sources: number;
  designs: number;
  fallback: number;
  issues: string[];
  issueCodes?: string[];
  warnings?: string[];
}

export const graphicAudioWarning = '动画内嵌的声音不会写入剪辑工程。请将需要保留的声音放到独立音轨。';

export interface ResolveDesktopApi {
  deliver?(id: string, listener: (event: HandoffProgress) => void): Promise<{ filename: string } | null>;
  importPackage(id: string, listener: (event: HandoffProgress) => void): Promise<{ project: string; drt: boolean; reviewRetimes?: boolean } | null>;
  check(request: ResolveRequest, id?: string): Promise<HandoffCheck>;
  run(id: string, request: ResolveRequest, listener: (event: HandoffProgress) => void): Promise<HandoffResult>;
  cancel(id: string): Promise<void>;
}
