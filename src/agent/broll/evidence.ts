import type { Placement } from '../../editor/sharedPlacement';
import { projectServerRunToolResult } from '../serverRunToolResult';
import type { Evidence } from './task';

export function sourcePoints(start: number, length: number) {
  return [...new Set([start, start + Math.floor((length - 1) / 2), start + length - 1])];
}

export function cutDependencies(plan: Placement, plans: Placement[]) {
  return plans.filter((other) => other.to === plan.from || other.from === plan.to)
    .map((p) => JSON.stringify([p.itemId, p.source.stamp, p.select.id, p.sourceIn, p.from, p.to]));
}

// Fit the exact provider result before issuing a receipt or recording a source sample.
export async function fitEvidence<T extends Evidence>(payload: T): Promise<T> {
  if (projectServerRunToolResult(payload) === payload) return payload;
  if (typeof document !== 'undefined') {
    const images = await Promise.all(payload.__images.map(async ({ base64 }) => {
      const image = new Image();
      image.src = 'data:image/jpeg;base64,' + base64;
      await image.decode();
      return image;
    }));
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (context) for (const scale of [1, 0.75, 0.5]) {
      const compact = images.map((image, i) => {
        canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        return { frame: payload.__images[i]!.frame, base64: canvas.toDataURL('image/jpeg', 0.78).split(',')[1] };
      });
      const result = { ...payload, __images: compact };
      if (compact.every((i) => i.base64) && projectServerRunToolResult(result) === result) return result;
    }
  }
  throw Error('画面超过传输上限，未发放复核凭据，请缩小范围后重试');
}
