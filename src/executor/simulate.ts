import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import type { AppEnv } from '../config/env.js';
import type { SiteConfig } from '../config/sites.js';
import type { ForecastProvider, ProviderContext } from '../providers/types.js';
import { FixedProfilePriceProvider } from '../prices/fixedProfile.js';
import { buildProviders } from '../providers/index.js';
import type { Store } from '../store/db.js';
import type { Logger } from '../util/logger.js';
import type { Clock } from '../util/clock.js';
import { irradianceToAcKw } from '../pv/convert.js';
import { wallClockAt } from '../util/localTime.js';
import { SLOT_MS, round3, slotGrid, type ChargePlan, type Slot, type VehicleState } from '../types.js';
import { planOnce } from './planner.js';

/** Scenario file schema for fully-offline simulation (no Enode calls at all). */
export const scenarioSchema = z.object({
  name: z.string().default('scenario'),
  site: z.string(),
  startAt: z.string(),
  hours: z.number().positive().max(72).default(24),
  syntheticPv: z.boolean().default(true),
  cloudFactor: z.number().min(0).max(1).default(1),
  vehicle: z.object({
    batteryCapacityKwh: z.number().positive(),
    initialSocPct: z.number().min(0).max(100),
    maxChargeKw: z.number().positive().default(3.7),
    pluggedIn: z.boolean().default(true),
  }),
  events: z
    .array(
      z.object({
        atMinutes: z.number().min(0),
        pluggedIn: z.boolean().optional(),
        socPct: z.number().min(0).max(100).optional(),
      }),
    )
    .default([]),
});

export type SimScenario = z.infer<typeof scenarioSchema>;

export function loadScenario(path: string): SimScenario {
  return scenarioSchema.parse(parseYaml(readFileSync(path, 'utf8')));
}

/** Synthetic vehicle model: capacity, SoC and plug state driven by the scenario. */
export class SimulatedVehicle {
  socPct: number;
  pluggedIn: boolean;
  charging = false;

  constructor(private readonly cfg: SimScenario['vehicle']) {
    this.socPct = cfg.initialSocPct;
    this.pluggedIn = cfg.pluggedIn;
  }

  state(): VehicleState {
    return {
      id: 'sim-vehicle',
      batteryLevelPct: round3(this.socPct),
      batteryCapacityKwh: this.cfg.batteryCapacityKwh,
      isPluggedIn: this.pluggedIn,
      isCharging: this.charging,
      powerDeliveryState: this.pluggedIn
        ? this.charging
          ? 'PLUGGED_IN:CHARGING'
          : 'PLUGGED_IN:STOPPED'
        : 'UNPLUGGED',
      maxChargeKw: this.cfg.maxChargeKw,
    };
  }

  /** Apply charging power for dtMs; returns the kWh drawn from the wall. */
  applyCharge(kw: number, dtMs: number, efficiency: number): number {
    if (!this.pluggedIn || kw <= 0 || this.socPct >= 100) {
      this.charging = false;
      return 0;
    }
    const kwh = Math.min(kw, this.cfg.maxChargeKw) * (dtMs / 3_600_000);
    this.socPct = Math.min(100, this.socPct + ((kwh * efficiency) / this.cfg.batteryCapacityKwh) * 100);
    this.charging = true;
    return kwh;
  }

  stopCharging(): void {
    this.charging = false;
  }
}

/** Deterministic clear-sky bell curve (peak ≈ 13:00 local) scaled by cloudFactor. */
export function syntheticClearSkyKw(site: SiteConfig, tMs: number, cloudFactor: number): number {
  const w = wallClockAt(site.timezone, tMs);
  const hour = w.hour + w.minute / 60;
  const x = (hour - 13) / 4.5;
  const gti = 950 * Math.exp(-x * x) * cloudFactor;
  return irradianceToAcKw(gti, site);
}

export class SyntheticClearSkyProvider implements ForecastProvider {
  readonly name = 'synthetic-clear-sky';

  constructor(private readonly cloudFactor: number) {}

  async fetch(site: SiteConfig, horizonHours: number, ctx: ProviderContext): Promise<Slot[]> {
    return slotGrid(ctx.clock(), horizonHours).map((g) => ({
      start: g.start,
      end: g.end,
      expectedPvKw: round3(syntheticClearSkyKw(site, (g.start + g.end) / 2, this.cloudFactor)),
      source: this.name,
      confidence: 0.95,
    }));
  }
}

export interface SimulationResult {
  scenario: string;
  /** The first plan computed at scenario start. */
  plan: ChargePlan;
  finalSocPct: number;
  chargedKwh: number;
  solarShareApprox: number;
  replans: number;
  timeline: Array<{ t: number; event: string }>;
}

/**
 * Run the whole pipeline offline on a virtual clock: providers → ensemble →
 * optimizer → a local reconcile loop against the synthetic vehicle.
 */
export async function runSimulation(opts: {
  scenario: SimScenario;
  site: SiteConfig;
  env: AppEnv;
  store: Store;
  log: Logger;
  providers?: ForecastProvider[];
  fetchImpl?: typeof fetch;
}): Promise<SimulationResult> {
  const startMs = Date.parse(opts.scenario.startAt);
  if (!Number.isFinite(startMs)) throw new Error(`invalid scenario startAt: ${opts.scenario.startAt}`);
  let simNow = startMs;
  const clock: Clock = () => simNow;

  const vehicle = new SimulatedVehicle(opts.scenario.vehicle);
  const providers =
    opts.providers ??
    (opts.scenario.syntheticPv
      ? [new SyntheticClearSkyProvider(opts.scenario.cloudFactor)]
      : buildProviders(opts.env, clock));
  const priceProvider = new FixedProfilePriceProvider();

  const events = [...opts.scenario.events].sort((a, b) => a.atMinutes - b.atMinutes);
  const timeline: Array<{ t: number; event: string }> = [];
  const endMs = startMs + opts.scenario.hours * 3_600_000;
  const replanEveryMs = Math.max(1, opts.env.REPLAN_INTERVAL_MINUTES) * 60_000;

  let eventIdx = 0;
  let replans = 0;
  let chargedKwh = 0;
  let solarKwh = 0;
  let firstPlan: ChargePlan | null = null;
  let current: ChargePlan | null = null;
  let lastPlanAt = -Infinity;

  while (simNow < endMs) {
    while (eventIdx < events.length && startMs + events[eventIdx]!.atMinutes * 60_000 <= simNow) {
      const ev = events[eventIdx]!;
      if (ev.pluggedIn !== undefined && ev.pluggedIn !== vehicle.pluggedIn) {
        vehicle.pluggedIn = ev.pluggedIn;
        timeline.push({ t: simNow, event: ev.pluggedIn ? 'plug-in' : 'unplug' });
        lastPlanAt = -Infinity; // plug events trigger an immediate re-plan
      }
      if (ev.socPct !== undefined) vehicle.socPct = ev.socPct;
      eventIdx++;
    }

    if (simNow - lastPlanAt >= replanEveryMs) {
      const res = await planOnce({
        env: opts.env,
        site: opts.site,
        providers,
        priceProvider,
        store: opts.store,
        log: opts.log,
        clock,
        fetchImpl: opts.fetchImpl ?? fetch,
        vehicle: vehicle.state(),
      });
      current = res.plan;
      firstPlan ??= res.plan;
      replans++;
      lastPlanAt = simNow;
      timeline.push({
        t: simNow,
        event: `re-plan: ${res.plan.slots.length} slot(s), need ${res.plan.needKwh} kWh${res.plan.deferred ? ' (deferred)' : ''}`,
      });
    }

    const slot = current?.slots.find((s) => simNow >= s.start && simNow < s.end);
    if (
      slot &&
      current &&
      !current.deferred &&
      vehicle.pluggedIn &&
      vehicle.socPct < opts.site.ev.targetSocPct
    ) {
      const kwh = vehicle.applyCharge(slot.kw, SLOT_MS, opts.site.ev.chargeEfficiency);
      chargedKwh += kwh;
      if (slot.source === 'solar') solarKwh += kwh;
      else if (slot.source === 'mixed') solarKwh += kwh / 2;
    } else {
      vehicle.stopCharging();
    }
    simNow += SLOT_MS;
  }

  return {
    scenario: opts.scenario.name,
    plan: firstPlan ?? {
      site: opts.site.name,
      createdAt: startMs,
      needKwh: 0,
      targetSocPct: opts.site.ev.targetSocPct,
      currentSocPct: vehicle.socPct,
      readyBy: startMs,
      slots: [],
      deferred: !vehicle.pluggedIn,
      meetsDeadline: true,
      warnings: [],
    },
    finalSocPct: round3(vehicle.socPct),
    chargedKwh: round3(chargedKwh),
    solarShareApprox: chargedKwh > 0 ? round3(solarKwh / chargedKwh) : 0,
    replans,
    timeline,
  };
}
