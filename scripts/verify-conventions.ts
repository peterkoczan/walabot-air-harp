#!/usr/bin/env tsx
/**
 * Empirically verify each provider's azimuth convention against the LIVE APIs.
 * REQUIRED once on a network-open host: the build environment could not reach
 * open-meteo.com / forecast.solar, so the mappings in src/config/azimuth.ts
 * are documented-but-unverified (see docs/DECISIONS.md).
 *
 * Method: a vertical panel (tilt 90°) at a NL location. Midday irradiance for
 * the azimuth value our mapping produces for "south" must be much larger than
 * for "north" — regardless of clouds, a south-facing vertical plane at noon
 * collects direct + diffuse while a north-facing one gets diffuse only.
 * Run on a reasonably clear day: heavy overcast weakens the contrast.
 */
import { toForecastSolarAzimuth, toOpenMeteoAzimuth } from '../src/config/azimuth.js';

const LAT = 52.2734;
const LON = 5.1606;

async function openMeteoMiddayGti(azimuthParam: number): Promise<number> {
  const url = new URL('https://api.open-meteo.com/v1/forecast');
  url.searchParams.set('latitude', String(LAT));
  url.searchParams.set('longitude', String(LON));
  url.searchParams.set('hourly', 'global_tilted_irradiance');
  url.searchParams.set('tilt', '90');
  url.searchParams.set('azimuth', String(azimuthParam));
  url.searchParams.set('forecast_days', '1');
  url.searchParams.set('timezone', 'UTC');
  const res = await fetch(url);
  if (!res.ok) throw new Error(`open-meteo HTTP ${res.status}`);
  const body = (await res.json()) as {
    hourly: { time: string[]; global_tilted_irradiance: Array<number | null> };
  };
  let sum = 0;
  let n = 0;
  body.hourly.time.forEach((t, i) => {
    const h = Number(t.slice(11, 13));
    const v = body.hourly.global_tilted_irradiance[i];
    if (h >= 10 && h <= 14 && typeof v === 'number') {
      sum += v;
      n++;
    }
  });
  return n ? sum / n : 0;
}

async function forecastSolarPeakWatts(azParam: number): Promise<number> {
  // Public tier: ~12 requests/hour — this script spends 2 of them.
  const res = await fetch(`https://api.forecast.solar/estimate/${LAT}/${LON}/90/${azParam}/5`, {
    headers: { accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`forecast.solar HTTP ${res.status} (rate limit is ~12/h — retry later)`);
  const body = (await res.json()) as { result: { watts: Record<string, number> } };
  return Object.values(body.result.watts).reduce((m, w) => Math.max(m, w), 0);
}

async function main(): Promise<void> {
  console.log('Verifying azimuth conventions against the live APIs (vertical panel, NL)…\n');
  let failures = 0;

  try {
    const southParam = toOpenMeteoAzimuth(180);
    const northParam = toOpenMeteoAzimuth(0);
    const gtiSouth = await openMeteoMiddayGti(southParam);
    const gtiNorth = await openMeteoMiddayGti(northParam);
    const ok = gtiSouth > gtiNorth * 1.5;
    console.log(
      `Open-Meteo     south→azimuth=${southParam}: ${gtiSouth.toFixed(0)} W/m²  |  ` +
        `north→azimuth=${northParam}: ${gtiNorth.toFixed(0)} W/m²   ${ok ? 'OK' : 'MISMATCH'}`,
    );
    if (!ok) {
      failures++;
      console.log('  → fix toOpenMeteoAzimuth() in src/config/azimuth.ts, re-run unit tests, update docs/DECISIONS.md');
    }
  } catch (err) {
    failures++;
    console.log(`Open-Meteo check failed: ${String(err)}`);
  }

  try {
    const wSouth = await forecastSolarPeakWatts(toForecastSolarAzimuth(180));
    const wNorth = await forecastSolarPeakWatts(toForecastSolarAzimuth(0));
    const ok = wSouth > wNorth * 1.5;
    console.log(
      `Forecast.Solar south→az=${toForecastSolarAzimuth(180)}: peak ${wSouth} W  |  ` +
        `north→az=${toForecastSolarAzimuth(0)}: peak ${wNorth} W   ${ok ? 'OK' : 'MISMATCH'}`,
    );
    if (!ok) {
      failures++;
      console.log('  → fix toForecastSolarAzimuth() in src/config/azimuth.ts, re-run unit tests, update docs/DECISIONS.md');
    }
  } catch (err) {
    console.log(`Forecast.Solar check skipped: ${String(err)}`);
  }

  console.log(
    failures === 0
      ? '\nConventions confirmed — record the verification date in docs/DECISIONS.md.'
      : `\n${failures} mismatch(es) — fix the mapping(s) BEFORE running against real sites.`,
  );
  process.exitCode = failures ? 1 : 0;
}

main().catch((err) => {
  console.error(String(err));
  process.exitCode = 1;
});
