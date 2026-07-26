import { describe, expect, it } from 'vitest';
import { buildEnsemble } from '../../src/ensemble/ensemble.js';
import { OpenMeteoProvider } from '../../src/providers/openMeteo.js';
import { slotGrid, type Slot } from '../../src/types.js';
import { jsonResponse, makeSite, providerCtx } from '../helpers.js';

const T0 = Date.UTC(2026, 6, 21, 12, 0);
const grid = slotGrid(T0, 1); // four 15-min slots

function series(source: string, kw: number, confidence = 0.9): Slot[] {
  return grid.map((g) => ({ start: g.start, end: g.end, expectedPvKw: kw, source, confidence }));
}

describe('ensemble (required test 3)', () => {
  it('two agreeing providers → weighted mean with high confidence, no warnings', () => {
    const res = buildEnsemble([...series('a', 2.0), ...series('b', 2.0)], grid, { disagreementRatio: 0.5 });
    expect(res.warnings).toEqual([]);
    for (const s of res.slots) {
      expect(s.expectedPvKw).toBeCloseTo(2.0, 9);
      expect(s.confidence).toBeCloseTo(0.9, 9);
      expect(s.sources.sort()).toEqual(['a', 'b']);
    }
  });

  it('3× disagreement → confidence halved and a warning recorded', () => {
    const res = buildEnsemble([...series('a', 3.0), ...series('b', 1.0)], grid, { disagreementRatio: 0.5 });
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toMatch(/disagreement/);
    for (const s of res.slots) {
      expect(s.expectedPvKw).toBeCloseTo(2.0, 9);
      expect(s.spreadKw).toBeCloseTo(2.0, 9);
      expect(s.confidence).toBeCloseTo(0.45, 9); // 0.9 × 0.5
    }
  });

  it('skill weights shift the mean towards the better provider', () => {
    const res = buildEnsemble([...series('good', 3.0), ...series('bad', 1.0)], grid, {
      weights: { good: 1.0, bad: 0.25 },
      disagreementRatio: 10, // ignore disagreement for this check
    });
    // (1·3 + 0.25·1) / 1.25 = 2.6
    expect(res.slots[0]!.expectedPvKw).toBeCloseTo(2.6, 9);
  });

  it('a provider returning gaps is interpolated, not crashed', async () => {
    // Open-Meteo response with a null GTI hour in the middle.
    const gappyFetch = (async () => {
      const time: string[] = [];
      const gti: Array<number | null> = [];
      for (let h = 0; h < 24; h++) {
        time.push(new Date(Date.UTC(2026, 6, 21, h)).toISOString().slice(0, 16));
        gti.push(h === 11 ? null : h >= 9 && h <= 15 ? 1000 : 0);
      }
      return jsonResponse({ hourly: { time, global_tilted_irradiance: gti } });
    }) as typeof fetch;
    const provider = new OpenMeteoProvider({ baseUrl: 'https://api.open-meteo.test', models: ['best_match'] });
    const slots = await provider.fetch(makeSite(), 6, providerCtx(gappyFetch, () => Date.UTC(2026, 6, 21, 9, 0)));
    const inGap = slots.find((s) => s.start === Date.UTC(2026, 6, 21, 11, 0));
    expect(inGap).toBeDefined();
    expect(inGap!.confidence).toBeGreaterThan(0);
    expect(inGap!.expectedPvKw).toBeGreaterThan(4); // interpolated between 10:00 and 12:00 peaks

    const ens = buildEnsemble(slots, slotGrid(Date.UTC(2026, 6, 21, 9, 0), 6), { disagreementRatio: 0.5 });
    expect(ens.slots).toHaveLength(24);
  });

  it('slots without any provider data get confidence 0', () => {
    const res = buildEnsemble([], grid, { disagreementRatio: 0.5 });
    for (const s of res.slots) {
      expect(s.confidence).toBe(0);
      expect(s.expectedPvKw).toBe(0);
    }
  });
});
