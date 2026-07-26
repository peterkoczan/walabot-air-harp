import type { AppEnv } from '../config/env.js';
import type { SiteConfig } from '../config/sites.js';
import type { ForecastProvider, ProviderContext } from '../providers/types.js';
import type { PriceProvider } from '../prices/types.js';
import type { Store } from '../store/db.js';
import type { Logger } from '../util/logger.js';
import type { Clock } from '../util/clock.js';
import { buildEnsemble, type EnsembleResult } from '../ensemble/ensemble.js';
import { applySatelliteNowcast } from '../ensemble/nowcast.js';
import { computePlan } from '../optimizer/optimizer.js';
import { nextLocalTime } from '../util/localTime.js';
import { slotGrid, type ChargePlan, type Slot, type VehicleState } from '../types.js';
import type { EnodeVehicle } from '../enode/client.js';

/** Normalise an Enode vehicle payload into the relay's VehicleState. */
export function vehicleStateFromEnode(v: EnodeVehicle, fallbackCapacityKwh: number): VehicleState {
  const cs = v.chargeState ?? {};
  return {
    id: v.id,
    batteryLevelPct: cs.batteryLevel ?? 50,
    batteryCapacityKwh: cs.batteryCapacity ?? fallbackCapacityKwh,
    isPluggedIn: cs.isPluggedIn ?? false,
    isCharging: cs.isCharging ?? false,
    powerDeliveryState: cs.powerDeliveryState ?? 'UNKNOWN',
  };
}

export interface PlanOnceDeps {
  env: AppEnv;
  site: SiteConfig;
  providers: ForecastProvider[];
  priceProvider: PriceProvider;
  store: Store;
  log: Logger;
  clock: Clock;
  fetchImpl: typeof fetch;
  /** null → vehicle state unknown (no Enode credentials); plan uses assumptions. */
  vehicle: VehicleState | null;
}

export interface PlanOnceResult {
  plan: ChargePlan;
  planId: number;
  ensemble: EnsembleResult;
}

/**
 * One full planning cycle: fetch all providers (failures tolerated), persist
 * their series for later backtesting, build the ensemble, price the horizon,
 * and compute the charge plan.
 */
export async function planOnce(deps: PlanOnceDeps): Promise<PlanOnceResult> {
  const nowMs = deps.clock();
  const grid = slotGrid(nowMs, deps.env.HORIZON_HOURS);
  const ctx: ProviderContext = { fetchImpl: deps.fetchImpl, log: deps.log, clock: deps.clock };

  const settled = await Promise.allSettled(
    deps.providers.map((p) => p.fetch(deps.site, deps.env.HORIZON_HOURS, ctx)),
  );
  const series: Slot[] = [];
  settled.forEach((r, i) => {
    const provider = deps.providers[i]!;
    if (r.status === 'fulfilled') {
      series.push(...r.value);
      deps.store.recordProviderHealth(deps.site.name, provider.name, nowMs, null);
      if (r.value.length > 0) deps.store.saveForecastSeries(deps.site.name, r.value, nowMs);
    } else {
      deps.log.warn(
        { site: deps.site.name, provider: provider.name, err: String(r.reason) },
        'forecast provider failed; continuing with the rest',
      );
      deps.store.recordProviderHealth(deps.site.name, provider.name, nowMs, String(r.reason));
    }
  });

  const weights = deps.store.getSkillWeights(deps.site.name);
  const ensemble = buildEnsemble(series, grid, {
    weights,
    disagreementRatio: deps.env.ENSEMBLE_DISAGREEMENT_RATIO,
  });
  for (const w of ensemble.warnings) deps.log.warn({ site: deps.site.name }, w);

  let forecastSlots = ensemble.slots;
  if (deps.env.NOWCAST_ENABLED) {
    const nowcast = await applySatelliteNowcast(forecastSlots, deps.site, {
      baseUrl: deps.env.OPEN_METEO_SATELLITE_BASE_URL,
      fetchImpl: deps.fetchImpl,
      log: deps.log,
      clock: deps.clock,
      store: deps.store,
    });
    forecastSlots = nowcast.slots;
    if (nowcast.applied) {
      ensemble.warnings.push(`satellite nowcast corrector applied (ratio ${nowcast.ratio?.toFixed(2)})`);
    }
  }

  const prices = await deps.priceProvider.getPrices(nowMs, deps.env.HORIZON_HOURS, deps.site);
  const readyByMs = nextLocalTime(deps.site.timezone, deps.site.ev.readyBy, nowMs);

  const v = deps.vehicle;
  const plan = computePlan({
    siteName: deps.site.name,
    nowMs,
    readyByMs,
    slots: forecastSlots,
    prices,
    baselineLoadKw: deps.site.baselineLoadKw,
    timezone: deps.site.timezone,
    ev: {
      batteryCapacityKwh: v?.batteryCapacityKwh ?? deps.site.ev.assumedBatteryCapacityKwh,
      currentSocPct: v?.batteryLevelPct ?? 50,
      targetSocPct: deps.site.ev.targetSocPct,
      chargeEfficiency: deps.site.ev.chargeEfficiency,
      maxChargeKw: Math.min(deps.site.ev.maxChargeKw, v?.maxChargeKw ?? Infinity),
      minChargeKw: deps.site.ev.minChargeKw ?? deps.env.MIN_CHARGE_KW,
      isPluggedIn: v?.isPluggedIn ?? false,
    },
  });
  if (v === null) {
    plan.warnings.push('vehicle state unknown (no Enode credentials); assumed 50% SoC and configured capacity');
  }
  plan.warnings.push(...ensemble.warnings);

  const planId = deps.store.savePlan(plan);
  return { plan, planId, ensemble };
}
