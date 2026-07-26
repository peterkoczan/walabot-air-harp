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
import { round3, slotGrid, type ChargePlan, type Slot, type VehicleState } from '../types.js';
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

export interface ForecastDeps {
  env: AppEnv;
  site: SiteConfig;
  providers: ForecastProvider[];
  store: Store;
  log: Logger;
  clock: Clock;
  fetchImpl: typeof fetch;
  /** Overrides env.HORIZON_HOURS for this computation. */
  horizonHours?: number;
  /** false → skip persistence (ad-hoc lookups don't pollute skill/backtest data). */
  persist?: boolean;
}

/**
 * The core prediction-aggregation step and the primary integration surface:
 * fetch all providers (failures tolerated), optionally persist their series
 * for backtesting, build the weighted ensemble, and apply the nowcast
 * corrector. Consumers that only want the expected-PV signal (e.g. an
 * external prediction engine) call this — or GET /forecast — without any of
 * the EV/optimizer machinery.
 */
export async function computeForecast(deps: ForecastDeps): Promise<EnsembleResult> {
  const nowMs = deps.clock();
  const horizonHours = deps.horizonHours ?? deps.env.HORIZON_HOURS;
  const persist = deps.persist !== false;
  const grid = slotGrid(nowMs, horizonHours);
  const ctx: ProviderContext = { fetchImpl: deps.fetchImpl, log: deps.log, clock: deps.clock };

  const settled = await Promise.allSettled(
    deps.providers.map((p) => p.fetch(deps.site, horizonHours, ctx)),
  );
  const series: Slot[] = [];
  settled.forEach((r, i) => {
    const provider = deps.providers[i]!;
    if (r.status === 'fulfilled') {
      series.push(...r.value);
      if (persist) {
        deps.store.recordProviderHealth(deps.site.name, provider.name, nowMs, null);
        if (r.value.length > 0) deps.store.saveForecastSeries(deps.site.name, r.value, nowMs);
      }
    } else {
      deps.log.warn(
        { site: deps.site.name, provider: provider.name, err: String(r.reason) },
        'forecast provider failed; continuing with the rest',
      );
      if (persist) deps.store.recordProviderHealth(deps.site.name, provider.name, nowMs, String(r.reason));
    }
  });

  const weights = deps.store.getSkillWeights(deps.site.name);
  const ensemble = buildEnsemble(series, grid, {
    weights,
    disagreementRatio: deps.env.ENSEMBLE_DISAGREEMENT_RATIO,
  });
  for (const w of ensemble.warnings) deps.log.warn({ site: deps.site.name }, w);

  if (deps.env.NOWCAST_ENABLED) {
    const nowcast = await applySatelliteNowcast(ensemble.slots, deps.site, {
      baseUrl: deps.env.OPEN_METEO_SATELLITE_BASE_URL,
      fetchImpl: deps.fetchImpl,
      log: deps.log,
      clock: deps.clock,
      store: deps.store,
    });
    ensemble.slots = nowcast.slots;
    if (nowcast.applied) {
      ensemble.warnings.push(`satellite nowcast corrector applied (ratio ${nowcast.ratio?.toFixed(2)})`);
    }
  }
  return ensemble;
}

/** Serialized forecast payload for HTTP/CLI consumers (ISO 8601 times). */
export interface ForecastPayload {
  site: string;
  generatedAt: string;
  horizonHours: number;
  location: { lat: number; lon: number };
  panel: {
    tiltDeg: number;
    azimuthDegFromNorth: number;
    kwp: number;
    inverterAcLimitKw: number;
    performanceRatio: number;
  };
  slots: Array<{
    start: string;
    end: string;
    expectedPvKw: number;
    confidence: number;
    spreadKw: number;
    sources: string[];
  }>;
  warnings: string[];
}

export function serializeForecast(
  site: SiteConfig,
  horizonHours: number,
  generatedAtMs: number,
  result: EnsembleResult,
): ForecastPayload {
  return {
    site: site.name,
    generatedAt: new Date(generatedAtMs).toISOString(),
    horizonHours,
    location: site.forecastLocation,
    panel: {
      tiltDeg: site.tiltDeg,
      azimuthDegFromNorth: site.azimuthDegFromNorth,
      kwp: site.kwp,
      inverterAcLimitKw: site.inverterAcLimitKwEffective,
      performanceRatio: site.performanceRatio,
    },
    slots: result.slots.map((s) => ({
      start: new Date(s.start).toISOString(),
      end: new Date(s.end).toISOString(),
      expectedPvKw: round3(s.expectedPvKw),
      confidence: round3(s.confidence),
      spreadKw: round3(s.spreadKw),
      sources: s.sources,
    })),
    warnings: result.warnings,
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
 * One full planning cycle: the aggregated forecast (computeForecast) plus
 * prices, EV state and the charge-plan optimizer.
 */
export async function planOnce(deps: PlanOnceDeps): Promise<PlanOnceResult> {
  const nowMs = deps.clock();
  const ensemble = await computeForecast(deps);
  const forecastSlots = ensemble.slots;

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
