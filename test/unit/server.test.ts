import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../../src/server/app.js';
import { loadEnv } from '../../src/config/env.js';
import { Store } from '../../src/store/db.js';
import type { SiteConfig } from '../../src/config/sites.js';
import type { ForecastPayload } from '../../src/executor/planner.js';
import { makeSite } from '../helpers.js';

/** HTTP contract of the prediction integration surface (fastify inject, no sockets). */
describe('forecast API surface', () => {
  let app: FastifyInstance;
  let store: Store;
  const forecastCalls: Array<{ site: string; hours?: number }> = [];
  const adhocCalls: SiteConfig[] = [];

  const payloadFor = (site: string): ForecastPayload => ({
    site,
    generatedAt: '2026-07-21T08:00:00.000Z',
    horizonHours: 36,
    location: { lat: 52.28, lon: 5.162 },
    panel: { tiltDeg: 35, azimuthDegFromNorth: 180, kwp: 5.4, inverterAcLimitKw: 5, performanceRatio: 0.85 },
    slots: [
      {
        start: '2026-07-21T08:00:00.000Z',
        end: '2026-07-21T08:15:00.000Z',
        expectedPvKw: 1.234,
        confidence: 0.88,
        spreadKw: 0.1,
        sources: ['open-meteo:best_match', 'forecast-solar'],
      },
    ],
    warnings: [],
  });

  beforeAll(async () => {
    store = new Store(':memory:');
    app = buildServer({
      env: loadEnv({} as NodeJS.ProcessEnv),
      store,
      sites: [makeSite()],
      getStatus: () => ({ ok: true }),
      replan: async () => {
        throw new Error('not under test');
      },
      forecast: async (site, hours) => {
        forecastCalls.push({ site, hours });
        return payloadFor(site);
      },
      forecastAdhoc: async (site) => {
        adhocCalls.push(site);
        return payloadFor(site.name);
      },
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    store.close();
  });

  it('GET /forecast returns the aggregated signal for a configured site', async () => {
    const res = await app.inject({ url: '/forecast?site=home&horizonHours=24' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as ForecastPayload;
    expect(body.site).toBe('home');
    expect(body.slots[0]!.expectedPvKw).toBe(1.234);
    expect(forecastCalls.at(-1)).toEqual({ site: 'home', hours: 24 });
  });

  it('GET /forecast defaults to the first site and 404s on unknown sites', async () => {
    const ok = await app.inject({ url: '/forecast' });
    expect(ok.statusCode).toBe(200);
    expect(forecastCalls.at(-1)).toEqual({ site: 'home', hours: undefined });

    const missing = await app.inject({ url: '/forecast?site=nope' });
    expect(missing.statusCode).toBe(404);
  });

  it('GET /forecast/adhoc builds a site from query params (panel geometry included)', async () => {
    const res = await app.inject({
      url: '/forecast/adhoc?lat=51.9&lon=4.4&tiltDeg=30&azimuth=southwest&kwp=8.2&horizonHours=12',
    });
    expect(res.statusCode).toBe(200);
    const site = adhocCalls.at(-1)!;
    expect(site.name).toBe('adhoc:51.9,4.4');
    expect(site.forecastLocation).toEqual({ lat: 51.9, lon: 4.4 });
    expect(site.azimuthDegFromNorth).toBe(225);
    expect(site.kwp).toBe(8.2);
  });

  it('GET /forecast/adhoc defaults kwp to 1 (normalised per-kWp signal)', async () => {
    const res = await app.inject({ url: '/forecast/adhoc?lat=51&lon=4' });
    expect(res.statusCode).toBe(200);
    expect(adhocCalls.at(-1)!.kwp).toBe(1);
  });

  it('GET /forecast/adhoc rejects invalid coordinates with 400', async () => {
    const res = await app.inject({ url: '/forecast/adhoc?lat=999&lon=4' });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { error: string }).error).toMatch(/invalid/);

    const missing = await app.inject({ url: '/forecast/adhoc' });
    expect(missing.statusCode).toBe(400);
  });
});
