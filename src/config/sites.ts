import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';
import { toDegreesFromNorth } from './azimuth.js';

const latLon = z.object({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
});

const siteSchema = z.object({
  name: z.string().min(1),
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  /**
   * Optional location of the solar panels themselves, when they are not at
   * the site coordinates (e.g. panels on a barn or a nearby field). All
   * irradiance/PV forecasts are requested for this location when present;
   * baseline load, EV and tariffs stay tied to the site coordinates.
   */
  panelLocation: latLon.optional(),
  timezone: z.string().default('Europe/Amsterdam'),
  tiltDeg: z.number().min(0).max(90),
  azimuth: z.union([z.number(), z.string()]).default('south'),
  kwp: z.number().positive(),
  inverterAcLimitKw: z.number().positive().optional(),
  performanceRatio: z.number().min(0.3).max(1).default(0.85),
  baselineLoadKw: z
    .array(z.number().min(0))
    .length(24)
    .default(() => new Array(24).fill(0.3) as number[]),
  priceProfileEurKwh: z.array(z.number()).length(24).optional(),
  solcastResourceId: z.string().optional(),
  enode: z.object({
    userId: z.string().min(1),
    vehicleId: z.string().nullable().default(null),
  }),
  ev: z
    .object({
      targetSocPct: z.number().min(1).max(100).default(80),
      minSocFloorPct: z.number().min(0).max(100).default(30),
      readyBy: z
        .string()
        .regex(/^\d{1,2}:\d{2}$/)
        .default('07:00'),
      maxChargeKw: z.number().positive().default(3.7),
      minChargeKw: z.number().positive().optional(),
      chargeEfficiency: z.number().min(0.5).max(1).default(0.9),
      assumedBatteryCapacityKwh: z.number().positive().default(45),
    })
    .default({}),
});

const sitesFileSchema = z.object({ sites: z.array(siteSchema).min(1) });

type RawSite = z.infer<typeof siteSchema>;

export interface SiteConfig extends RawSite {
  /** Location used for all irradiance/PV forecasts: panelLocation ?? site coords. */
  forecastLocation: { lat: number; lon: number };
  azimuthDegFromNorth: number;
  inverterAcLimitKwEffective: number;
}

function materialize(raw: RawSite): SiteConfig {
  return {
    ...raw,
    forecastLocation: raw.panelLocation ?? { lat: raw.lat, lon: raw.lon },
    azimuthDegFromNorth: toDegreesFromNorth(raw.azimuth),
    inverterAcLimitKwEffective: raw.inverterAcLimitKw ?? raw.kwp,
  };
}

/**
 * Ad-hoc site for the /forecast/adhoc integration surface: lets a consumer
 * (e.g. Enode's prediction engine) request the aggregated PV signal for an
 * arbitrary location without configuring it in sites.yaml. Coercions accept
 * query-string values. With kwp omitted (default 1) the returned signal is
 * effectively normalised kW per kWp installed.
 */
const adhocSiteSchema = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lon: z.coerce.number().min(-180).max(180),
  tiltDeg: z.coerce.number().min(0).max(90).default(35),
  azimuth: z.union([z.coerce.number(), z.string()]).default('south'),
  kwp: z.coerce.number().positive().max(100_000).default(1),
  inverterAcLimitKw: z.coerce.number().positive().optional(),
  performanceRatio: z.coerce.number().min(0.3).max(1).default(0.85),
  timezone: z.string().default('Europe/Amsterdam'),
});

export function adhocSite(input: unknown): SiteConfig {
  const p = adhocSiteSchema.parse(input);
  return materialize({
    name: `adhoc:${p.lat},${p.lon}`,
    lat: p.lat,
    lon: p.lon,
    timezone: p.timezone,
    tiltDeg: p.tiltDeg,
    azimuth: p.azimuth,
    kwp: p.kwp,
    inverterAcLimitKw: p.inverterAcLimitKw,
    performanceRatio: p.performanceRatio,
    baselineLoadKw: new Array(24).fill(0) as number[],
    enode: { userId: 'adhoc', vehicleId: null },
    ev: {
      targetSocPct: 80,
      minSocFloorPct: 30,
      readyBy: '07:00',
      maxChargeKw: 3.7,
      chargeEfficiency: 0.9,
      assumedBatteryCapacityKwh: 45,
    },
  });
}

export function parseSites(yamlText: string): SiteConfig[] {
  const parsed = sitesFileSchema.parse(parse(yamlText));
  const names = new Set<string>();
  for (const s of parsed.sites) {
    if (names.has(s.name)) throw new Error(`duplicate site name: ${s.name}`);
    names.add(s.name);
  }
  return parsed.sites.map(materialize);
}

export function loadSites(path: string): SiteConfig[] {
  return parseSites(readFileSync(path, 'utf8'));
}
