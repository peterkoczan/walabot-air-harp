import type { SiteConfig } from '../config/sites.js';

/**
 * Convert plane-of-array irradiance (GTI, W/m²) to expected AC power (kW):
 *   acKw = kWp · (GTI / 1000) · performanceRatio
 * clipped to the inverter AC limit and floored at 0 (night).
 */
export function irradianceToAcKw(gtiWm2: number, site: SiteConfig): number {
  if (!Number.isFinite(gtiWm2) || gtiWm2 <= 0) return 0;
  const kw = site.kwp * (gtiWm2 / 1000) * site.performanceRatio;
  return clipToInverter(kw, site);
}

export function clipToInverter(kw: number, site: SiteConfig): number {
  return Math.min(Math.max(kw, 0), site.inverterAcLimitKwEffective);
}
