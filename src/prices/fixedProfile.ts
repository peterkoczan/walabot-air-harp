import { slotGrid, type PriceSlot } from '../types.js';
import { localHourOfDay } from '../util/localTime.js';
import type { PriceProvider } from './types.js';
import type { SiteConfig } from '../config/sites.js';

/** Typical NL day-ahead shape: cheap night, morning/evening peaks. €/kWh. */
export const DEFAULT_PROFILE: readonly number[] = [
  0.22, 0.21, 0.2, 0.2, 0.2, 0.21, 0.24, 0.28, 0.3, 0.27, 0.24, 0.22, 0.2, 0.19, 0.19, 0.2, 0.23,
  0.28, 0.34, 0.36, 0.33, 0.29, 0.26, 0.24,
];

export class FixedProfilePriceProvider implements PriceProvider {
  readonly name = 'fixed-profile';

  async getPrices(nowMs: number, horizonHours: number, site: SiteConfig): Promise<PriceSlot[]> {
    const profile = site.priceProfileEurKwh ?? DEFAULT_PROFILE;
    return slotGrid(nowMs, horizonHours).map((g) => ({
      start: g.start,
      end: g.end,
      eurPerKwh: profile[localHourOfDay(site.timezone, g.start)] ?? 0.25,
    }));
  }
}
