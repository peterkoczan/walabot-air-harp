import { describe, expect, it } from 'vitest';
import { computePlan, type OptimizerEvInput } from '../../src/optimizer/optimizer.js';
import { slotGrid, type EnsembleSlot, type PriceSlot } from '../../src/types.js';

const HORIZON = 36;

function pvSlots(t0: number, pvAtUtcHour: (h: number) => number): EnsembleSlot[] {
  return slotGrid(t0, HORIZON).map((g) => {
    const d = new Date(g.start);
    const h = d.getUTCHours() + d.getUTCMinutes() / 60;
    return {
      start: g.start,
      end: g.end,
      expectedPvKw: pvAtUtcHour(h),
      confidence: 0.9,
      spreadKw: 0,
      sources: ['test'],
    };
  });
}

function prices(t0: number, priceAtUtcHour: (h: number) => number): PriceSlot[] {
  return slotGrid(t0, HORIZON).map((g) => ({
    start: g.start,
    end: g.end,
    eurPerKwh: priceAtUtcHour(new Date(g.start).getUTCHours()),
  }));
}

function ev(overrides: Partial<OptimizerEvInput> = {}): OptimizerEvInput {
  return {
    batteryCapacityKwh: 45,
    currentSocPct: 50,
    targetSocPct: 80,
    chargeEfficiency: 0.9,
    maxChargeKw: 3.7,
    minChargeKw: 1.4,
    isPluggedIn: true,
    ...overrides,
  };
}

const baseline = new Array(24).fill(0.3) as number[];

describe('optimizer (required tests 4–8)', () => {
  it('sunny day: all charging lands inside the 10:00–16:00 surplus window (test 4)', () => {
    const t0 = Date.UTC(2026, 6, 21, 8, 0); // 08:00; readyBy 07:00 next day
    const plan = computePlan({
      siteName: 'home',
      nowMs: t0,
      readyByMs: Date.UTC(2026, 6, 22, 7, 0),
      slots: pvSlots(t0, (h) => (h >= 10 && h < 16 ? 5.0 : 0)),
      prices: prices(t0, () => 0.25),
      baselineLoadKw: baseline,
      timezone: 'UTC',
      ev: ev(), // need = 45·30%/0.9 = 15 kWh
    });
    expect(plan.needKwh).toBeCloseTo(15, 3);
    expect(plan.slots.length).toBeGreaterThan(0);
    expect(plan.meetsDeadline).toBe(true);
    const windowStart = Date.UTC(2026, 6, 21, 10, 0);
    const windowEnd = Date.UTC(2026, 6, 21, 16, 0);
    for (const s of plan.slots) {
      expect(s.start).toBeGreaterThanOrEqual(windowStart);
      expect(s.end).toBeLessThanOrEqual(windowEnd);
      expect(s.source).toBe('solar');
    }
    const total = plan.slots[plan.slots.length - 1]!.cumulativeKwh;
    expect(total).toBeGreaterThanOrEqual(15);
    expect(total).toBeLessThanOrEqual(15.5); // trimmed, no gross overshoot
  });

  it('cloudy day: charging placed in the cheapest pre-deadline slots (test 5)', () => {
    const t0 = Date.UTC(2026, 6, 21, 8, 0);
    const cheap = (h: number) => h >= 23 || h < 6;
    const plan = computePlan({
      siteName: 'home',
      nowMs: t0,
      readyByMs: Date.UTC(2026, 6, 22, 7, 0),
      slots: pvSlots(t0, () => 0.2), // surplus −0.1 kW everywhere
      prices: prices(t0, (h) => (cheap(h) ? 0.1 : 0.3)),
      baselineLoadKw: baseline,
      timezone: 'UTC',
      ev: ev(),
    });
    expect(plan.meetsDeadline).toBe(true);
    expect(plan.slots.length).toBeGreaterThan(0);
    for (const s of plan.slots) {
      expect(cheap(new Date(s.start).getUTCHours())).toBe(true);
      expect(s.source).toBe('grid');
    }
    expect(plan.slots[plan.slots.length - 1]!.cumulativeKwh).toBeGreaterThanOrEqual(15);
  });

  it('tight deadline before any solar: pure price-based plan, deadline met (test 6)', () => {
    const t0 = Date.UTC(2026, 6, 21, 20, 0);
    const plan = computePlan({
      siteName: 'home',
      nowMs: t0,
      readyByMs: Date.UTC(2026, 6, 21, 23, 0), // 3 h away, all dark
      slots: pvSlots(t0, () => 0),
      prices: prices(t0, (h) => (h === 20 ? 0.3 : h === 21 ? 0.2 : h === 22 ? 0.1 : 0.25)),
      baselineLoadKw: baseline,
      timezone: 'UTC',
      ev: ev({ currentSocPct: 70 }), // need = 5 kWh → fits in 3 h at 3.7 kW
    });
    expect(plan.meetsDeadline).toBe(true);
    expect(plan.slots.length).toBeGreaterThan(0);
    for (const s of plan.slots) {
      expect(s.end).toBeLessThanOrEqual(Date.UTC(2026, 6, 21, 23, 0));
      expect(s.source).toBe('grid');
      // Cheapest-first: the expensive 20:00 hour must not be used (5 kWh fits in 21:00–23:00).
      expect(new Date(s.start).getUTCHours()).not.toBe(20);
    }
    expect(plan.slots[plan.slots.length - 1]!.cumulativeKwh).toBeGreaterThanOrEqual(5);
  });

  it('already at target → empty plan (test 7)', () => {
    const t0 = Date.UTC(2026, 6, 21, 8, 0);
    const plan = computePlan({
      siteName: 'home',
      nowMs: t0,
      readyByMs: Date.UTC(2026, 6, 22, 7, 0),
      slots: pvSlots(t0, () => 5),
      prices: prices(t0, () => 0.25),
      baselineLoadKw: baseline,
      timezone: 'UTC',
      ev: ev({ currentSocPct: 80 }),
    });
    expect(plan.needKwh).toBe(0);
    expect(plan.slots).toEqual([]);
    expect(plan.meetsDeadline).toBe(true);
  });

  it('unplugged vehicle: plan computed but marked deferred (test 8)', () => {
    const t0 = Date.UTC(2026, 6, 21, 8, 0);
    const plan = computePlan({
      siteName: 'home',
      nowMs: t0,
      readyByMs: Date.UTC(2026, 6, 22, 7, 0),
      slots: pvSlots(t0, (h) => (h >= 10 && h < 16 ? 5.0 : 0)),
      prices: prices(t0, () => 0.25),
      baselineLoadKw: baseline,
      timezone: 'UTC',
      ev: ev({ isPluggedIn: false }),
    });
    expect(plan.deferred).toBe(true);
    expect(plan.slots.length).toBeGreaterThan(0); // still planned, ready for plug-in
  });

  it('readyBy is guaranteed: solar shortfall is topped up from the grid', () => {
    const t0 = Date.UTC(2026, 6, 21, 8, 0);
    const plan = computePlan({
      siteName: 'home',
      nowMs: t0,
      readyByMs: Date.UTC(2026, 6, 22, 7, 0),
      // Only 2 h of small surplus (2.0 kW) — nowhere near 15 kWh from solar.
      slots: pvSlots(t0, (h) => (h >= 12 && h < 14 ? 2.3 : 0)),
      prices: prices(t0, () => 0.25),
      baselineLoadKw: baseline,
      timezone: 'UTC',
      ev: ev(),
    });
    expect(plan.meetsDeadline).toBe(true);
    const total = plan.slots[plan.slots.length - 1]!.cumulativeKwh;
    expect(total).toBeGreaterThanOrEqual(15);
    expect(plan.slots.some((s) => s.source === 'grid')).toBe(true);
    expect(plan.slots.some((s) => s.source === 'solar')).toBe(true);
  });

  it('never schedules below minChargeKw and merges adjacent equal slots', () => {
    const t0 = Date.UTC(2026, 6, 21, 8, 0);
    const plan = computePlan({
      siteName: 'home',
      nowMs: t0,
      readyByMs: Date.UTC(2026, 6, 22, 7, 0),
      slots: pvSlots(t0, (h) => (h >= 10 && h < 16 ? 5.0 : 0)),
      prices: prices(t0, () => 0.25),
      baselineLoadKw: baseline,
      timezone: 'UTC',
      ev: ev(),
    });
    for (const s of plan.slots) expect(s.kw).toBeGreaterThanOrEqual(1.4);
    // 4 full hours at 3.7 kW merge into one long slot plus a trimmed tail.
    expect(plan.slots.length).toBeLessThanOrEqual(3);
    for (let i = 1; i < plan.slots.length; i++) {
      expect(plan.slots[i]!.start).toBeGreaterThanOrEqual(plan.slots[i - 1]!.end);
    }
  });
});
