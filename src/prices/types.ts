import type { PriceSlot } from '../types.js';
import type { SiteConfig } from '../config/sites.js';

/**
 * Pluggable day-ahead price source. v1 ships a fixed-profile stub; an
 * ENTSO-E implementation can be added later behind this interface.
 */
export interface PriceProvider {
  readonly name: string;
  getPrices(nowMs: number, horizonHours: number, site: SiteConfig): Promise<PriceSlot[]>;
}
