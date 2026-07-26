/**
 * Azimuth conventions.
 *
 * Internal canonical convention: degrees CLOCKWISE FROM NORTH
 * (0 = north, 90 = east, 180 = south, 270 = west).
 *
 * Every external provider translation lives in THIS file — nowhere else —
 * with unit tests pinning each mapping so a convention flip fails loudly
 * (test/unit/azimuth.test.ts). Verification status per provider is recorded
 * in docs/DECISIONS.md; `npm run verify:conventions` checks the live APIs.
 */

const COMPASS: Record<string, number> = {
  n: 0,
  north: 0,
  ne: 45,
  northeast: 45,
  e: 90,
  east: 90,
  se: 135,
  southeast: 135,
  s: 180,
  south: 180,
  sw: 225,
  southwest: 225,
  w: 270,
  west: 270,
  nw: 315,
  northwest: 315,
};

export function toDegreesFromNorth(input: number | string): number {
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) throw new Error(`invalid azimuth: ${input}`);
    return ((input % 360) + 360) % 360;
  }
  const key = input.trim().toLowerCase();
  const deg = COMPASS[key];
  if (deg !== undefined) return deg;
  const n = Number(key);
  if (Number.isFinite(n)) return toDegreesFromNorth(n);
  throw new Error(`invalid azimuth: "${input}"`);
}

/** South-zero signed convention: 0 = south, −90 = east, +90 = west, 180 = north. */
export function toSouthZeroSigned(degFromNorth: number): number {
  let a = (((degFromNorth - 180) % 360) + 360) % 360; // 0..360 with 0 = south
  if (a > 180) a -= 360; // (−180, 180]
  return a === -180 ? 180 : a;
}

/**
 * Open-Meteo `azimuth` query parameter for `global_tilted_irradiance`.
 *
 * ASSUMED-UNVERIFIED: the build environment could not reach open-meteo.com.
 * Current Open-Meteo docs state 0 = south, −90 = east, +90 = west, but the
 * convention has differed between endpoints/eras (0 = north variants exist).
 * Run `npm run verify:conventions` once against the live API; if it reports a
 * mismatch, fix THIS function only and re-run the azimuth unit tests.
 */
export function toOpenMeteoAzimuth(degFromNorth: number): number {
  return toSouthZeroSigned(degFromNorth);
}

/**
 * Forecast.Solar `az` path segment.
 * Documented convention (https://doc.forecast.solar): 0 = south, −90 = east,
 * +90 = west, 180 = north. ASSUMED-UNVERIFIED in this build environment —
 * the same verification script applies.
 */
export function toForecastSolarAzimuth(degFromNorth: number): number {
  return toSouthZeroSigned(degFromNorth);
}
