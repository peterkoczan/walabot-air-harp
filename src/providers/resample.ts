export interface TimePoint {
  timeMs: number;
  value: number;
}

/**
 * Linear interpolation of irregular samples onto slot midpoints.
 * Interior gaps are interpolated; slots outside the sampled range yield null
 * (callers turn those into confidence-0 slots so the ensemble ignores them
 * instead of reading them as "zero production").
 */
export function resampleToGrid(
  points: TimePoint[],
  grid: Array<{ start: number; end: number }>,
): Array<number | null> {
  const pts = [...points].filter((p) => Number.isFinite(p.value)).sort((a, b) => a.timeMs - b.timeMs);
  const out: Array<number | null> = [];
  let i = 0;
  for (const slot of grid) {
    const mid = (slot.start + slot.end) / 2;
    if (pts.length === 0 || mid < pts[0]!.timeMs || mid > pts[pts.length - 1]!.timeMs) {
      out.push(null);
      continue;
    }
    while (i < pts.length - 1 && pts[i + 1]!.timeMs < mid) i++;
    const a = pts[i]!;
    const b = pts[Math.min(i + 1, pts.length - 1)]!;
    if (b.timeMs === a.timeMs) {
      out.push(a.value);
      continue;
    }
    const t = Math.min(Math.max((mid - a.timeMs) / (b.timeMs - a.timeMs), 0), 1);
    out.push(a.value + (b.value - a.value) * t);
  }
  return out;
}
