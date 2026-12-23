import type { SharedBins } from '../../../shared/shared-bins';

async function request<T>(input: unknown): Promise<T> {
  const response = await fetch('/api/shared-bins', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const data = await response.json();
  if (!response.ok) throw Error(data.error || '无法读取共享媒体夹');
  return data;
}

export const identifySource = (src: string) => request<{stamp: string; hash: string}>({ action: 'identify', src });
export const readBins = () => request<SharedBins>({ action: 'read' });
export const saveBins = (bins: SharedBins) => request<SharedBins>({ action: 'save', bins });
export type Status = Record<string, { stamp: string; reference: boolean } | null>;
export const inspectSources = (srcs: string[]) => request<Status>({ action: 'inspect', srcs: [...new Set(srcs)] });
