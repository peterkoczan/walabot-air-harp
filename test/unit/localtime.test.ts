import { describe, expect, it } from 'vitest';
import { localHourOfDay, nextLocalTime, tzOffsetMs, zonedTimeToEpoch } from '../../src/util/localTime.js';
import { resampleToGrid } from '../../src/providers/resample.js';

describe('timezone helpers', () => {
  it('resolves the next local HH:MM (UTC)', () => {
    const from = Date.UTC(2026, 6, 21, 8, 0);
    expect(nextLocalTime('UTC', '07:00', from)).toBe(Date.UTC(2026, 6, 22, 7, 0));
    // Already past today's 07:00 by one minute → tomorrow.
    expect(nextLocalTime('UTC', '07:00', Date.UTC(2026, 6, 21, 7, 0))).toBe(Date.UTC(2026, 6, 22, 7, 0));
  });

  it('resolves the next local HH:MM in Europe/Amsterdam (CEST, UTC+2)', () => {
    const from = Date.UTC(2026, 6, 21, 6, 30); // 08:30 local
    expect(nextLocalTime('Europe/Amsterdam', '07:00', from)).toBe(Date.UTC(2026, 6, 22, 5, 0));
  });

  it('converts wall-clock times to epochs across offsets', () => {
    const epoch = zonedTimeToEpoch('Europe/Amsterdam', {
      year: 2026, month: 7, day: 21, hour: 12, minute: 0, second: 0,
    });
    expect(epoch).toBe(Date.UTC(2026, 6, 21, 10, 0));
    expect(tzOffsetMs('Europe/Amsterdam', epoch)).toBe(2 * 3_600_000);
    expect(localHourOfDay('Europe/Amsterdam', epoch)).toBe(12);
  });
});

describe('resampling', () => {
  it('interpolates interior gaps and nulls outside the sampled range', () => {
    const H = 3_600_000;
    const points = [
      { timeMs: 0 * H, value: 2 },
      { timeMs: 2 * H, value: 4 }, // gap at 1 h
    ];
    const grid = Array.from({ length: 12 }, (_, i) => ({
      start: i * (H / 4),
      end: (i + 1) * (H / 4),
    }));
    const values = resampleToGrid(points, grid);
    // Slot covering 1 h (index 4 → mid 1.125 h) is interpolated, not dropped.
    expect(values[4]).toBeCloseTo(2 + (1.125 / 2) * 2, 6);
    // First slot mid (0.125 h) lies inside the sampled range → interpolated too.
    expect(values[0]).toBeCloseTo(2.125, 6);
    // Last slot mid (2.875 h) is past the final sample → null.
    expect(values[11]).toBeNull();
  });

  it('returns null for slots with no surrounding samples', () => {
    const H = 3_600_000;
    const points = [{ timeMs: 6 * H, value: 5 }];
    const grid = [
      { start: 0, end: H },
      { start: 6 * H, end: 7 * H },
    ];
    const values = resampleToGrid(points, grid);
    expect(values[0]).toBeNull();
  });
});
