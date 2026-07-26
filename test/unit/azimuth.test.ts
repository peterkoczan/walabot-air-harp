import { describe, expect, it } from 'vitest';
import {
  toDegreesFromNorth,
  toForecastSolarAzimuth,
  toOpenMeteoAzimuth,
  toSouthZeroSigned,
} from '../../src/config/azimuth.js';
import { OpenMeteoProvider } from '../../src/providers/openMeteo.js';
import { ForecastSolarProvider } from '../../src/providers/forecastSolar.js';
import { jsonResponse, makeSite, providerCtx } from '../helpers.js';

describe('azimuth canonical convention (degrees clockwise from north)', () => {
  it('parses compass words and numbers', () => {
    expect(toDegreesFromNorth('south')).toBe(180);
    expect(toDegreesFromNorth('e')).toBe(90);
    expect(toDegreesFromNorth('NorthWest')).toBe(315);
    expect(toDegreesFromNorth(540)).toBe(180);
    expect(toDegreesFromNorth(-90)).toBe(270);
    expect(toDegreesFromNorth('135')).toBe(135);
    expect(() => toDegreesFromNorth('up')).toThrow();
  });

  it('maps to the south-zero signed convention used by both providers', () => {
    expect(toSouthZeroSigned(180)).toBe(0); // south
    expect(toSouthZeroSigned(90)).toBe(-90); // east
    expect(toSouthZeroSigned(270)).toBe(90); // west
    expect(toSouthZeroSigned(0)).toBe(180); // north
    expect(toOpenMeteoAzimuth(180)).toBe(0);
    expect(toForecastSolarAzimuth(180)).toBe(0);
  });
});

describe('azimuth convention guard (required test 2)', () => {
  // Synthetic clear-sky upstream: peak GTI is returned ONLY when the request
  // encodes due-south as azimuth=0 (the documented convention). If the
  // mapping in src/config/azimuth.ts ever flips (e.g. to 0=north), the
  // request would carry ±180 and this test fails loudly.
  const clearSkyFetch = (async (url: Parameters<typeof fetch>[0]) => {
    const u = new URL(String(url));
    const az = Number(u.searchParams.get('azimuth'));
    const peak = az === 0 ? 1000 : 100;
    const time: string[] = [];
    const gti: number[] = [];
    for (let h = 0; h < 48; h++) {
      const d = new Date(Date.UTC(2026, 6, 21, h));
      time.push(d.toISOString().slice(0, 16));
      const hh = h % 24;
      gti.push(hh >= 10 && hh <= 14 ? peak : 0);
    }
    return jsonResponse({ hourly: { time, global_tilted_irradiance: gti } });
  }) as typeof fetch;

  const now = Date.UTC(2026, 6, 21, 6, 0);

  it('a due-south panel at clear-sky noon gets the maximum GTI', async () => {
    const provider = new OpenMeteoProvider({ baseUrl: 'https://api.open-meteo.test', models: ['best_match'] });
    const slots = await provider.fetch(makeSite(), 12, providerCtx(clearSkyFetch, () => now));
    const noon = slots.find((s) => s.start === Date.UTC(2026, 6, 21, 12, 0));
    expect(noon).toBeDefined();
    // 1000 W/m² × 5.4 kWp × 0.85 = 4.59 kW — only reachable via azimuth=0.
    expect(noon!.expectedPvKw).toBeGreaterThan(4);
  });

  it('a north-facing panel does NOT get the peak (sanity inverse)', async () => {
    const provider = new OpenMeteoProvider({ baseUrl: 'https://api.open-meteo.test', models: ['best_match'] });
    const site = makeSite({ azimuth: 'north', azimuthDegFromNorth: 0 });
    const slots = await provider.fetch(site, 12, providerCtx(clearSkyFetch, () => now));
    const noon = slots.find((s) => s.start === Date.UTC(2026, 6, 21, 12, 0));
    expect(noon!.expectedPvKw).toBeLessThan(1);
  });

  it('forecast.solar path encodes south as 0 and east as −90', async () => {
    let requested = '';
    const capture = (async (url: Parameters<typeof fetch>[0]) => {
      requested = String(url);
      return jsonResponse({ result: { watts: {} }, message: {} });
    }) as typeof fetch;

    const south = new ForecastSolarProvider({ baseUrl: 'https://api.forecast.test', ratePerHour: 100 });
    await south.fetch(makeSite(), 12, providerCtx(capture, () => now));
    expect(requested).toContain('/estimate/52.2734/5.1606/35/0/5.4');

    const east = new ForecastSolarProvider({ baseUrl: 'https://api.forecast.test', ratePerHour: 100 });
    await east.fetch(makeSite({ azimuth: 'east', azimuthDegFromNorth: 90 }), 12, providerCtx(capture, () => now));
    expect(requested).toContain('/estimate/52.2734/5.1606/35/-90/5.4');
  });

  it('forecast queries use the optional panelLocation when configured', async () => {
    const site = makeSite({
      panelLocation: { lat: 51.5, lon: 4.25 },
      forecastLocation: { lat: 51.5, lon: 4.25 },
    });
    let openMeteoUrl = '';
    const omCapture = (async (url: Parameters<typeof fetch>[0]) => {
      openMeteoUrl = String(url);
      return jsonResponse({ hourly: { time: [], global_tilted_irradiance: [] } });
    }) as typeof fetch;
    const om = new OpenMeteoProvider({ baseUrl: 'https://api.open-meteo.test', models: ['best_match'] });
    await om.fetch(site, 12, providerCtx(omCapture, () => now));
    expect(openMeteoUrl).toContain('latitude=51.5');
    expect(openMeteoUrl).toContain('longitude=4.25');

    let fsUrl = '';
    const fsCapture = (async (url: Parameters<typeof fetch>[0]) => {
      fsUrl = String(url);
      return jsonResponse({ result: { watts: {} }, message: {} });
    }) as typeof fetch;
    const fs = new ForecastSolarProvider({ baseUrl: 'https://api.forecast.test', ratePerHour: 100 });
    await fs.fetch(site, 12, providerCtx(fsCapture, () => now));
    expect(fsUrl).toContain('/estimate/51.5/4.25/35/0/5.4');
  });
});
