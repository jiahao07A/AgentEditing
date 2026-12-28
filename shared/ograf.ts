export interface OGrafDesign {
  key: string;
  code: string;
  props: Record<string, unknown>;
  width: number;
  height: number;
  canvasWidth: number;
  canvasHeight: number;
  fit: 'cover' | 'contain';
  duration: number;
  rate: { numerator: number; denominator: number };
}

export function ografFrameRate(fps: number): OGrafDesign['rate'] {
  const ntsc = [24000, 30000, 60000, 120000].find(numerator => {
    const exact = numerator / 1001;
    return Math.abs(exact - fps) < 0.0001 || Number(exact.toFixed(2)) === fps;
  });
  if (ntsc) return { numerator: ntsc, denominator: 1001 };
  const denominator = Number.isInteger(fps) ? 1 : 1_000_000;
  return { numerator: Math.round(fps * denominator), denominator };
}

// Resolve accepts project setting labels (such as 29.97), not JS float expansions.
export function resolveFrameRate(fps: number): string | undefined {
  const { numerator, denominator } = ografFrameRate(fps);
  if (denominator === 1001) return numerator === 24000 ? '23.976' : (numerator / denominator).toFixed(2);
  return [16, 18, 24, 25, 30, 48, 50, 60, 72, 90, 96, 100, 120].includes(fps) ? String(fps) : undefined;
}

export type OGrafResult =
  | { kind: 'native'; bytes: Uint8Array; guardedAccess: boolean }
  | { kind: 'blocked' | 'fallback'; reason: string };

export function designFrame(milliseconds: number, { rate, duration }: Pick<OGrafDesign, 'rate' | 'duration'>): number {
  // Resolve already supplies source time, including the trim. Never add the timeline in-point again.
  const frame = Math.round(milliseconds * rate.numerator / (1000 * rate.denominator));
  return Math.min(duration - 1, Math.max(0, frame));
}
