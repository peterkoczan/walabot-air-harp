import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { setupServer } from 'msw/node';
import { http, HttpResponse } from 'msw';
import { loadEnv } from '../../src/config/env.js';
import { loadSites } from '../../src/config/sites.js';
import { Store } from '../../src/store/db.js';
import { loadScenario, runSimulation } from '../../src/executor/simulate.js';
import { renderPlanTable } from '../../src/executor/printer.js';
import { silentLogger } from '../../src/util/logger.js';
import type { ChargePlan } from '../../src/types.js';

const openMeteoFixture = JSON.parse(
  readFileSync(new URL('../fixtures/open-meteo-sunny.json', import.meta.url), 'utf8'),
) as Record<string, unknown>;
const forecastSolarFixture = JSON.parse(
  readFileSync(new URL('../fixtures/forecast-solar-sunny.json', import.meta.url), 'utf8'),
) as Record<string, unknown>;

let openMeteoRequests: URL[] = [];
let forecastSolarPaths: string[] = [];

const server = setupServer(
  http.get('https://api.open-meteo.com/v1/forecast', ({ request }) => {
    openMeteoRequests.push(new URL(request.url));
    return HttpResponse.json(openMeteoFixture);
  }),
  http.get('https://api.forecast.solar/estimate/*', ({ request }) => {
    forecastSolarPaths.push(new URL(request.url).pathname);
    return HttpResponse.json(forecastSolarFixture);
  }),
);

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => {
  server.resetHandlers();
  openMeteoRequests = [];
  forecastSolarPaths = [];
});
afterAll(() => server.close());

function isoPlan(p: ChargePlan) {
  return {
    ...p,
    createdAt: new Date(p.createdAt).toISOString(),
    readyBy: new Date(p.readyBy).toISOString(),
    slots: p.slots.map((s) => ({
      ...s,
      start: new Date(s.start).toISOString(),
      end: new Date(s.end).toISOString(),
    })),
  };
}

describe('full cycle in simulate mode (required test 13)', () => {
  it('recorded fixtures in → deterministic plan out (snapshot)', async () => {
    const env = loadEnv({
      REPLAN_INTERVAL_MINUTES: '720',
      HORIZON_HOURS: '36',
      LOG_LEVEL: 'silent',
    } as unknown as NodeJS.ProcessEnv);
    const sites = loadSites(fileURLToPath(new URL('../fixtures/sites-integration.yaml', import.meta.url)));
    const scenario = loadScenario(
      fileURLToPath(new URL('../fixtures/scenario-sunny.yaml', import.meta.url)),
    );
    const store = new Store(':memory:');
    try {
      const result = await runSimulation({
        scenario,
        site: sites[0]!,
        env,
        store,
        log: silentLogger,
      });

      // The optional panelLocation was used for every forecast request.
      expect(openMeteoRequests.length).toBeGreaterThan(0);
      for (const u of openMeteoRequests) {
        expect(u.searchParams.get('latitude')).toBe('52.28');
        expect(u.searchParams.get('longitude')).toBe('5.162');
        expect(u.searchParams.get('azimuth')).toBe('0'); // due south
      }
      expect(forecastSolarPaths[0]).toBe('/estimate/52.28/5.162/35/0/5.4');

      // Deterministic outcome: 42 → 80 % of 45 kWh at η 0.9 ≈ 19 kWh, met in time.
      expect(result.plan.needKwh).toBeCloseTo(19, 1);
      expect(result.plan.deferred).toBe(false);
      expect(result.plan.meetsDeadline).toBe(true);
      expect(result.finalSocPct).toBeGreaterThanOrEqual(79.9);
      expect(result.plan.slots.length).toBeGreaterThan(0);
      // Sunny fixtures → the bulk of charging is solar-sourced.
      const solarSlots = result.plan.slots.filter((s) => s.source === 'solar');
      expect(solarSlots.length).toBeGreaterThan(0);

      expect(isoPlan(result.plan)).toMatchSnapshot('sunny-day-plan');
      expect(renderPlanTable(result.plan, 'Europe/Amsterdam')).toMatchSnapshot('sunny-day-plan-table');
    } finally {
      store.close();
    }
  });
});
