import { z } from 'zod';
import type { ForecastProvider, ProviderContext } from './types.js';
import type { SiteConfig } from '../config/sites.js';
import { type Slot, slotGrid } from '../types.js';
import { toForecastSolarAzimuth } from '../config/azimuth.js';
import { clipToInverter } from '../pv/convert.js';
import { resampleToGrid, type TimePoint } from './resample.js';
import { HourlyTokenBucket } from '../util/rateLimiter.js';
import { zonedTimeToEpoch } from '../util/localTime.js';
import type { Clock } from '../util/clock.js';

/**
 * Forecast.Solar public estimate API:
 *   GET {base}[/apikey]/estimate/{lat}/{lon}/{dec}/{az}/{kwp}
 * Watt values are used AS-IS (no performance-ratio scaling), only clipped to
 * the inverter AC limit. The public tier allows ~12 requests/hour, enforced
 * here with a token bucket; when the bucket is empty the last good series is
 * served with lowered confidence instead of hitting the API.
 */
const responseSchema = z.object({
  result: z.object({ watts: z.record(z.number()) }).passthrough(),
  message: z
    .object({
      info: z.object({ timezone: z.string().optional() }).passthrough().optional(),
      ratelimit: z.object({ remaining: z.number().optional() }).passthrough().optional(),
    })
    .passthrough(),
});

export class ForecastSolarProvider implements ForecastProvider {
  readonly name = 'forecast-solar';
  private readonly bucket: HourlyTokenBucket;
  private readonly cache = new Map<string, { fetchedAt: number; points: TimePoint[] }>();

  constructor(
    private readonly opts: { baseUrl: string; ratePerHour: number; apiKey?: string },
    clock?: Clock,
  ) {
    this.bucket = new HourlyTokenBucket(opts.ratePerHour, clock);
  }

  async fetch(site: SiteConfig, horizonHours: number, ctx: ProviderContext): Promise<Slot[]> {
    const grid = slotGrid(ctx.clock(), horizonHours);
    let points: TimePoint[] | null = null;
    let stale = false;

    if (this.bucket.tryTake()) {
      try {
        points = await this.fetchPoints(site, ctx);
        this.cache.set(site.name, { fetchedAt: ctx.clock(), points });
      } catch (err) {
        ctx.log.warn({ provider: this.name, err: String(err) }, 'forecast.solar fetch failed');
      }
    } else {
      ctx.log.debug({ provider: this.name }, 'rate limit budget spent; using cached series');
    }
    if (!points) {
      const cached = this.cache.get(site.name);
      if (!cached) return [];
      points = cached.points;
      stale = true;
    }

    const values = resampleToGrid(points, grid);
    const confidence = stale ? 0.6 : 0.85;
    return grid.map((g, i) => {
      const v = values[i];
      return {
        start: g.start,
        end: g.end,
        expectedPvKw: v === null || v === undefined ? 0 : clipToInverter(v, site),
        source: 'forecast-solar',
        confidence: v === null || v === undefined ? 0 : confidence,
      };
    });
  }

  private async fetchPoints(site: SiteConfig, ctx: ProviderContext): Promise<TimePoint[]> {
    const { lat, lon } = site.forecastLocation;
    const az = toForecastSolarAzimuth(site.azimuthDegFromNorth);
    const prefix = this.opts.apiKey ? `/${this.opts.apiKey}` : '';
    const url = `${this.opts.baseUrl}${prefix}/estimate/${lat}/${lon}/${site.tiltDeg}/${az}/${site.kwp}`;
    const res = await ctx.fetchImpl(url, { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`forecast.solar HTTP ${res.status}`);
    const body = responseSchema.parse(await res.json());
    // Timestamps are wall-clock strings in the location's timezone, reported
    // by the API itself in message.info.timezone.
    const tz = body.message.info?.timezone ?? site.timezone;
    const points: TimePoint[] = [];
    for (const [key, watts] of Object.entries(body.result.watts)) {
      const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(key);
      if (!m) continue;
      const timeMs = zonedTimeToEpoch(tz, {
        year: Number(m[1]),
        month: Number(m[2]),
        day: Number(m[3]),
        hour: Number(m[4]),
        minute: Number(m[5]),
        second: Number(m[6]),
      });
      points.push({ timeMs, value: watts / 1000 });
    }
    const remaining = body.message.ratelimit?.remaining;
    if (remaining !== undefined) {
      ctx.log.debug({ provider: this.name, remaining }, 'forecast.solar rate limit remaining');
    }
    return points.sort((a, b) => a.timeMs - b.timeMs);
  }
}
