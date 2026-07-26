import { z } from 'zod';
import type { ForecastProvider, ProviderContext } from './types.js';
import type { SiteConfig } from '../config/sites.js';
import { type Slot, slotGrid } from '../types.js';
import { clipToInverter } from '../pv/convert.js';
import { resampleToGrid, type TimePoint } from './resample.js';

/**
 * OPTIONAL provider (SOLCAST_ENABLED + SOLCAST_API_KEY): Solcast rooftop API.
 * The rooftop site (resource id) carries its own tilt/azimuth/kWp configured
 * in the Solcast dashboard, so no convention translation happens here.
 * pv_estimate is in kW for PT30M periods ending at period_end.
 * Response shape ASSUMED-UNVERIFIED in this build environment — see
 * docs/DECISIONS.md before enabling in production.
 */
const responseSchema = z.object({
  forecasts: z.array(
    z
      .object({
        pv_estimate: z.number(),
        pv_estimate10: z.number().optional(),
        pv_estimate90: z.number().optional(),
        period_end: z.string(),
        period: z.string().optional(),
      })
      .passthrough(),
  ),
});

export class SolcastProvider implements ForecastProvider {
  readonly name = 'solcast';

  constructor(private readonly opts: { baseUrl: string; apiKey: string }) {}

  async fetch(site: SiteConfig, horizonHours: number, ctx: ProviderContext): Promise<Slot[]> {
    if (!site.solcastResourceId) return [];
    const url =
      `${this.opts.baseUrl}/rooftop_sites/${encodeURIComponent(site.solcastResourceId)}` +
      `/forecasts?format=json&hours=${Math.min(horizonHours, 168)}`;
    const res = await ctx.fetchImpl(url, {
      headers: { authorization: `Bearer ${this.opts.apiKey}` },
    });
    if (!res.ok) throw new Error(`solcast HTTP ${res.status}`);
    const body = responseSchema.parse(await res.json());

    const points: TimePoint[] = body.forecasts
      .map((f) => ({
        timeMs: Date.parse(f.period_end) - periodMs(f.period) / 2,
        value: f.pv_estimate,
      }))
      .filter((p) => Number.isFinite(p.timeMs));

    const grid = slotGrid(ctx.clock(), horizonHours);
    const values = resampleToGrid(points, grid);
    return grid.map((g, i) => {
      const v = values[i];
      return {
        start: g.start,
        end: g.end,
        expectedPvKw: v === null || v === undefined ? 0 : clipToInverter(v, site),
        source: 'solcast',
        confidence: v === null || v === undefined ? 0 : 0.85,
      };
    });
  }
}

function periodMs(period?: string): number {
  if (!period) return 30 * 60_000;
  const m = /^PT(\d+)M$/.exec(period);
  return m ? Number(m[1]) * 60_000 : 30 * 60_000;
}
