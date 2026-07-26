import type { EnsembleSlot } from '../types.js';
import type { SiteConfig } from '../config/sites.js';
import type { Store } from '../store/db.js';
import type { Logger } from '../util/logger.js';
import type { Clock } from '../util/clock.js';
import { irradianceToAcKw } from '../pv/convert.js';

/**
 * EXPERIMENTAL nowcast corrector (NOWCAST_ENABLED, default off).
 *
 * Uses Open-Meteo's Satellite Radiation API as a 0–3 h corrector: fetch the
 * satellite-observed shortwave radiation for the last 3 h, compare it with the
 * persisted ensemble forecast over the same window, and scale the next 0–3 h
 * of the forecast by the clamped ratio, decaying linearly to 1.0 at +3 h.
 *
 * Endpoint and response shape ASSUMED-UNVERIFIED in the build environment
 * (see docs/DECISIONS.md); GHI is used as a proxy for plane-of-array
 * irradiance, which is crude but partially cancels in the ratio.
 */
const WINDOW_MS = 3 * 3_600_000;

export interface NowcastResult {
  slots: EnsembleSlot[];
  applied: boolean;
  ratio?: number;
}

/** Pure scaling step, unit-tested separately from the satellite fetch. */
export function scaleSlotsWithRatio(
  slots: EnsembleSlot[],
  nowMs: number,
  ratio: number,
): EnsembleSlot[] {
  return slots.map((s) => {
    if (s.start < nowMs || s.start >= nowMs + WINDOW_MS) return s;
    const decay = 1 - (s.start - nowMs) / WINDOW_MS; // 1 → 0 across the window
    const factor = 1 + (ratio - 1) * decay;
    return { ...s, expectedPvKw: s.expectedPvKw * factor };
  });
}

export async function applySatelliteNowcast(
  slots: EnsembleSlot[],
  site: SiteConfig,
  deps: {
    baseUrl: string;
    fetchImpl: typeof fetch;
    log: Logger;
    clock: Clock;
    store: Store;
  },
): Promise<NowcastResult> {
  const now = deps.clock();
  try {
    const { lat, lon } = site.forecastLocation;
    const url = new URL('/v1/archive', deps.baseUrl);
    url.searchParams.set('latitude', String(lat));
    url.searchParams.set('longitude', String(lon));
    url.searchParams.set('hourly', 'shortwave_radiation');
    url.searchParams.set('past_days', '1');
    url.searchParams.set('forecast_days', '1');
    url.searchParams.set('timezone', 'UTC');
    const res = await deps.fetchImpl(url);
    if (!res.ok) throw new Error(`satellite API HTTP ${res.status}`);
    const body = (await res.json()) as {
      hourly?: { time?: string[]; shortwave_radiation?: Array<number | null> };
    };
    const times = body.hourly?.time ?? [];
    const ghi = body.hourly?.shortwave_radiation ?? [];

    let sum = 0;
    let n = 0;
    for (let i = 0; i < times.length; i++) {
      const t = Date.parse(times[i]!.length === 16 ? `${times[i]}:00Z` : times[i]!);
      const v = ghi[i];
      if (t >= now - WINDOW_MS && t < now && typeof v === 'number') {
        sum += v;
        n++;
      }
    }
    if (n === 0 || sum / n < 5) {
      // Night or no recent satellite data — nothing to correct.
      return { slots, applied: false };
    }
    const satPvKw = irradianceToAcKw(sum / n, site);
    const forecastMean = deps.store.forecastMeanForWindow(site.name, now - WINDOW_MS, now);
    if (forecastMean === null || forecastMean < 0.05) return { slots, applied: false };

    const ratio = Math.min(1.5, Math.max(0.5, satPvKw / forecastMean));
    deps.log.info(
      { site: site.name, ratio: Math.round(ratio * 100) / 100, satPvKw, forecastMean },
      'satellite nowcast corrector applied to the next 3 h',
    );
    return { slots: scaleSlotsWithRatio(slots, now, ratio), applied: true, ratio };
  } catch (err) {
    deps.log.warn({ err: String(err) }, 'satellite nowcast failed; forecast left unchanged');
    return { slots, applied: false };
  }
}
