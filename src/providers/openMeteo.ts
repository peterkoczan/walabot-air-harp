import { z } from 'zod';
import type { ForecastProvider, ProviderContext } from './types.js';
import type { SiteConfig } from '../config/sites.js';
import { type Slot, slotGrid } from '../types.js';
import { toOpenMeteoAzimuth } from '../config/azimuth.js';
import { irradianceToAcKw } from '../pv/convert.js';
import { resampleToGrid, type TimePoint } from './resample.js';

/**
 * Open-Meteo forecast API (free, no key): hourly global_tilted_irradiance for
 * the panel plane, plus shortwave_radiation / cloud_cover / temperature_2m.
 * Requests run against the panel location (site.forecastLocation, i.e. the
 * optional panelLocation when configured). Multiple models are requested in
 * one call and emitted as separate ensemble series.
 */
const responseSchema = z.object({
  hourly: z
    .object({ time: z.array(z.string()) })
    .catchall(z.array(z.number().nullable())),
});

export class OpenMeteoProvider implements ForecastProvider {
  readonly name = 'open-meteo';

  constructor(private readonly opts: { baseUrl: string; models: string[] }) {}

  async fetch(site: SiteConfig, horizonHours: number, ctx: ProviderContext): Promise<Slot[]> {
    const { lat, lon } = site.forecastLocation;
    const url = new URL('/v1/forecast', this.opts.baseUrl);
    url.searchParams.set('latitude', String(lat));
    url.searchParams.set('longitude', String(lon));
    url.searchParams.set('hourly', 'global_tilted_irradiance,shortwave_radiation,cloud_cover,temperature_2m');
    url.searchParams.set('tilt', String(site.tiltDeg));
    url.searchParams.set('azimuth', String(toOpenMeteoAzimuth(site.azimuthDegFromNorth)));
    url.searchParams.set('models', this.opts.models.join(','));
    url.searchParams.set('forecast_days', String(Math.min(Math.ceil(horizonHours / 24) + 1, 7)));
    url.searchParams.set('timezone', 'UTC');

    const res = await ctx.fetchImpl(url);
    if (!res.ok) throw new Error(`open-meteo HTTP ${res.status}`);
    const body = responseSchema.parse(await res.json());
    const times = body.hourly.time.map(parseUtcHour);
    const grid = slotGrid(ctx.clock(), horizonHours);
    const slots: Slot[] = [];

    for (const model of this.opts.models) {
      const gti = pickSeries(body.hourly, 'global_tilted_irradiance', model);
      if (!gti) {
        ctx.log.warn({ provider: this.name, model }, 'no GTI series in response for model');
        continue;
      }
      // Open-Meteo hourly radiation values are means over the PRECEDING hour
      // (see docs/DECISIONS.md), so each sample is centred 30 min earlier.
      const points: TimePoint[] = [];
      for (let i = 0; i < times.length; i++) {
        const t = times[i];
        const v = gti[i];
        if (t !== undefined && Number.isFinite(t) && v !== null && v !== undefined) {
          points.push({ timeMs: t - 30 * 60_000, value: v });
        }
      }
      const values = resampleToGrid(points, grid);
      // KNMI harmonie supplies only global radiation; Open-Meteo derives
      // direct/diffuse via a separation model → slightly less certain GTI.
      const confidence = model.includes('knmi') ? 0.8 : 0.9;
      for (let i = 0; i < grid.length; i++) {
        const v = values[i];
        slots.push({
          start: grid[i]!.start,
          end: grid[i]!.end,
          expectedPvKw: v === null || v === undefined ? 0 : irradianceToAcKw(v, site),
          source: `open-meteo:${model}`,
          confidence: v === null || v === undefined ? 0 : confidence,
        });
      }
    }
    return slots;
  }
}

function parseUtcHour(s: string): number {
  // With timezone=UTC the API returns "2026-07-26T00:00" (no zone designator).
  return Date.parse(s.length === 16 ? `${s}:00Z` : s);
}

function pickSeries(
  hourly: { time: string[] } & Record<string, unknown>,
  variable: string,
  model: string,
): Array<number | null> | undefined {
  // Multi-model responses suffix each variable with the model name; a
  // single-model response uses the plain variable name.
  const suffixed = hourly[`${variable}_${model}`];
  if (Array.isArray(suffixed)) return suffixed as Array<number | null>;
  const plain = hourly[variable];
  if (Array.isArray(plain)) return plain as Array<number | null>;
  return undefined;
}
