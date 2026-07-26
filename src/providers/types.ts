import type { Logger } from '../util/logger.js';
import type { Clock } from '../util/clock.js';
import type { SiteConfig } from '../config/sites.js';
import type { Slot } from '../types.js';

export interface ProviderContext {
  fetchImpl: typeof fetch;
  log: Logger;
  clock: Clock;
}

/**
 * A forecast source. Implementations return slots on the 15-minute grid
 * covering `horizonHours` from ctx.clock(). One provider may emit several
 * series distinguished by Slot.source (e.g. one per weather model); slots the
 * provider has no data for carry confidence 0.
 */
export interface ForecastProvider {
  readonly name: string;
  fetch(site: SiteConfig, horizonHours: number, ctx: ProviderContext): Promise<Slot[]>;
}
