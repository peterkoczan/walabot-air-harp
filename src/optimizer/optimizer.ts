import {
  SLOT_MS,
  round3,
  type ChargePlan,
  type ChargeSource,
  type EnsembleSlot,
  type PlanSlot,
  type PriceSlot,
} from '../types.js';
import { localHourOfDay } from '../util/localTime.js';

const SLOT_H = SLOT_MS / 3_600_000;
const EPS = 1e-9;

export interface OptimizerEvInput {
  batteryCapacityKwh: number;
  currentSocPct: number;
  targetSocPct: number;
  chargeEfficiency: number;
  maxChargeKw: number;
  minChargeKw: number;
  isPluggedIn: boolean;
}

export interface OptimizerInput {
  siteName: string;
  nowMs: number;
  readyByMs: number;
  slots: EnsembleSlot[];
  prices: PriceSlot[];
  baselineLoadKw: readonly number[];
  timezone: string;
  ev: OptimizerEvInput;
}

interface Candidate {
  start: number;
  end: number;
  surplus: number;
  price: number;
  confidence: number;
}

/**
 * v1 greedy plan (simple and testable):
 *  1. per-slot solar surplus = expectedPvKw − household baseline;
 *  2. slots with surplus ≥ minChargeKw are filled best-surplus-first at
 *     min(maxChargeKw, surplus);
 *  3. if the energy need is not met before readyBy, top up from the cheapest
 *     remaining pre-deadline slots at maxChargeKw (price asc, time asc);
 *  4. the last-selected slot is trimmed so the plan does not overshoot the
 *     need, but never below minChargeKw (avoids flapping);
 *  5. adjacent equal-power slots are merged.
 * readyBy is always honoured: when solar cannot cover the need the plan tops
 * up from the grid, and when even max-rate charging everywhere is not enough,
 * every slot is used and the plan is flagged meetsDeadline=false.
 */
export function computePlan(input: OptimizerInput): ChargePlan {
  const { ev } = input;
  const warnings: string[] = [];
  const needKwh = Math.max(
    0,
    (ev.batteryCapacityKwh * (ev.targetSocPct - ev.currentSocPct)) / 100 / ev.chargeEfficiency,
  );

  const plan: ChargePlan = {
    site: input.siteName,
    createdAt: input.nowMs,
    needKwh: round3(needKwh),
    targetSocPct: ev.targetSocPct,
    currentSocPct: ev.currentSocPct,
    readyBy: input.readyByMs,
    slots: [],
    deferred: !ev.isPluggedIn,
    meetsDeadline: true,
    warnings,
  };
  if (needKwh <= 0.01) return plan; // already at (or above) target → empty plan

  const priceBySlot = new Map(input.prices.map((p) => [p.start, p.eurPerKwh]));
  const horizonEnd = input.slots.length > 0 ? input.slots[input.slots.length - 1]!.end : input.nowMs;
  if (input.readyByMs > horizonEnd) {
    warnings.push('readyBy lies beyond the forecast horizon; planning up to horizon end');
  }
  const deadline = Math.min(input.readyByMs, horizonEnd);

  const candidates: Candidate[] = [];
  for (const s of input.slots) {
    if (s.start < input.nowMs - EPS) continue; // past
    if (s.end > deadline + EPS) continue; // after the readyBy deadline
    const baseline = input.baselineLoadKw[localHourOfDay(input.timezone, s.start)] ?? 0;
    candidates.push({
      start: s.start,
      end: s.end,
      surplus: s.expectedPvKw - baseline,
      price: priceBySlot.get(s.start) ?? 0.25,
      confidence: s.confidence,
    });
  }
  if (candidates.length === 0) {
    warnings.push('no slots available before readyBy');
    plan.meetsDeadline = false;
    return plan;
  }

  const chosen = new Map<number, { cand: Candidate; kw: number }>();
  const selectionOrder: number[] = [];
  let energy = 0;

  // Phase 1 — solar surplus slots, best surplus first.
  const solar = candidates
    .filter((c) => c.surplus >= ev.minChargeKw)
    .sort((a, b) => b.surplus - a.surplus || a.price - b.price || a.start - b.start);
  for (const c of solar) {
    if (energy >= needKwh - EPS) break;
    const kw = Math.min(ev.maxChargeKw, c.surplus);
    chosen.set(c.start, { cand: c, kw });
    selectionOrder.push(c.start);
    energy += kw * SLOT_H;
  }

  // Phase 2 — grid top-up from the cheapest remaining pre-deadline slots.
  if (energy < needKwh - EPS) {
    const rest = candidates
      .filter((c) => !chosen.has(c.start))
      .sort((a, b) => a.price - b.price || a.start - b.start);
    for (const c of rest) {
      if (energy >= needKwh - EPS) break;
      chosen.set(c.start, { cand: c, kw: ev.maxChargeKw });
      selectionOrder.push(c.start);
      energy += ev.maxChargeKw * SLOT_H;
    }
  }

  if (energy < needKwh - EPS) {
    plan.meetsDeadline = false;
    warnings.push(
      `cannot reach target before readyBy even at ${ev.maxChargeKw} kW in every remaining slot; charging in all of them`,
    );
  }

  // Trim the last-selected slot so we do not overshoot, respecting minChargeKw.
  const excessKwh = energy - needKwh;
  if (excessKwh > EPS && selectionOrder.length > 0) {
    const lastKey = selectionOrder[selectionOrder.length - 1]!;
    const sel = chosen.get(lastKey)!;
    const trimmed = Math.max(ev.minChargeKw, sel.kw - excessKwh / SLOT_H);
    energy += (trimmed - sel.kw) * SLOT_H;
    sel.kw = trimmed;
  }

  const items = [...chosen.values()].sort((a, b) => a.cand.start - b.cand.start);
  let cum = 0;
  const planSlots: PlanSlot[] = items.map(({ cand, kw }) => {
    cum += kw * SLOT_H;
    const solarShare = kw > 0 ? Math.max(0, Math.min(cand.surplus, kw)) / kw : 0;
    const source: ChargeSource = solarShare >= 0.9 ? 'solar' : solarShare <= 0.1 ? 'grid' : 'mixed';
    return {
      start: cand.start,
      end: cand.end,
      kw: round3(kw),
      source,
      cumulativeKwh: round3(cum),
      confidence: round3(cand.confidence),
    };
  });

  plan.slots = mergeAdjacent(planSlots);
  return plan;
}

/** Merge chronologically adjacent slots with equal power and source. */
function mergeAdjacent(slots: PlanSlot[]): PlanSlot[] {
  const out: PlanSlot[] = [];
  for (const s of slots) {
    const prev = out[out.length - 1];
    if (prev && prev.end === s.start && prev.kw === s.kw && prev.source === s.source) {
      prev.end = s.end;
      prev.cumulativeKwh = s.cumulativeKwh;
      prev.confidence = Math.min(prev.confidence, s.confidence);
    } else {
      out.push({ ...s });
    }
  }
  return out;
}
