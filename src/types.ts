/** Shared domain types for solar-charge-relay. */

/** Grid resolution: 15 minutes. */
export const SLOT_MS = 15 * 60_000;
export const DEFAULT_HORIZON_HOURS = 36;

/** One forecast slot on the 15-minute grid. */
export interface Slot {
  /** Slot start, epoch ms (UTC). */
  start: number;
  /** Slot end, epoch ms (UTC). */
  end: number;
  /** Expected AC output of the PV plant during the slot, kW. */
  expectedPvKw: number;
  /** Provider identifier, e.g. "open-meteo:best_match". */
  source: string;
  /** 0..1; 0 means "no data for this slot" and the ensemble ignores it. */
  confidence: number;
}

export interface EnsembleSlot {
  start: number;
  end: number;
  expectedPvKw: number;
  confidence: number;
  /** max−min across contributing providers, kW. */
  spreadKw: number;
  sources: string[];
}

export interface PriceSlot {
  start: number;
  end: number;
  eurPerKwh: number;
}

export type ChargeSource = 'solar' | 'grid' | 'mixed';

export interface PlanSlot {
  start: number;
  end: number;
  kw: number;
  source: ChargeSource;
  cumulativeKwh: number;
  confidence: number;
}

export interface ChargePlan {
  site: string;
  createdAt: number;
  needKwh: number;
  targetSocPct: number;
  currentSocPct: number;
  readyBy: number;
  slots: PlanSlot[];
  /** True when the vehicle is not plugged in: plan is computed but no commands are issued. */
  deferred: boolean;
  meetsDeadline: boolean;
  warnings: string[];
}

/** Normalised vehicle state (from Enode chargeState or the simulator). */
export interface VehicleState {
  id: string;
  batteryLevelPct: number;
  batteryCapacityKwh: number;
  isPluggedIn: boolean;
  isCharging: boolean;
  /** e.g. "PLUGGED_IN:CHARGING", "PLUGGED_IN:STOPPED", "UNPLUGGED". */
  powerDeliveryState: string;
  maxChargeKw?: number;
}

/** Build the aligned 15-minute grid covering `horizonHours` from `nowMs`. */
export function slotGrid(nowMs: number, horizonHours: number): Array<{ start: number; end: number }> {
  const first = Math.floor(nowMs / SLOT_MS) * SLOT_MS;
  const n = Math.ceil((horizonHours * 3_600_000) / SLOT_MS);
  const grid: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < n; i++) {
    grid.push({ start: first + i * SLOT_MS, end: first + (i + 1) * SLOT_MS });
  }
  return grid;
}

export function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
