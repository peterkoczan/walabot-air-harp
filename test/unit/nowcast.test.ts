import { describe, expect, it } from 'vitest';
import { scaleSlotsWithRatio } from '../../src/ensemble/nowcast.js';
import { slotGrid, type EnsembleSlot } from '../../src/types.js';

describe('satellite nowcast scaling (experimental, flag-gated)', () => {
  const now = Date.UTC(2026, 6, 21, 12, 0);
  const slots: EnsembleSlot[] = slotGrid(now, 6).map((g) => ({
    start: g.start,
    end: g.end,
    expectedPvKw: 4,
    confidence: 0.9,
    spreadKw: 0,
    sources: ['test'],
  }));

  it('scales the immediate slot fully and decays to 1.0 at +3 h', () => {
    const scaled = scaleSlotsWithRatio(slots, now, 0.5);
    expect(scaled[0]!.expectedPvKw).toBeCloseTo(2.0, 6); // full ratio at t=0
    const at90min = scaled.find((s) => s.start === now + 90 * 60_000)!;
    expect(at90min.expectedPvKw).toBeCloseTo(4 * (1 - 0.5 * 0.5), 6); // half decay
    const at3h = scaled.find((s) => s.start === now + 3 * 3_600_000)!;
    expect(at3h.expectedPvKw).toBe(4); // untouched beyond the window
  });

  it('leaves slots before now untouched', () => {
    const past: EnsembleSlot[] = [
      { start: now - 3_600_000, end: now - 3_600_000 + 900_000, expectedPvKw: 4, confidence: 0.9, spreadKw: 0, sources: [] },
    ];
    expect(scaleSlotsWithRatio(past, now, 1.5)[0]!.expectedPvKw).toBe(4);
  });
});
