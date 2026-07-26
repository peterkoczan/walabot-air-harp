import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { setupServer } from 'msw/node';
import { http, HttpResponse } from 'msw';
import { loadSites } from '../../src/config/sites.js';
import { Store } from '../../src/store/db.js';
import { TokenManager } from '../../src/enode/auth.js';
import { EnodeClient } from '../../src/enode/client.js';
import { scheduleCreateSchema } from '../../src/enode/schedulePayload.js';
import { syncSchedule } from '../../src/executor/scheduleMode.js';
import { silentLogger } from '../../src/util/logger.js';
import { validateAgainstVendoredSpec } from './helpers/openapi.js';
import type { ChargePlan } from '../../src/types.js';

const ENODE = 'https://enode-api.sandbox.enode.io';
const tokenFixture = JSON.parse(
  readFileSync(new URL('../fixtures/enode/token.json', import.meta.url), 'utf8'),
) as Record<string, unknown>;

let postCount = 0;
let putCount = 0;
let deleteCount = 0;
let lastPostBody: unknown = null;
let lastPutBody: unknown = null;

const server = setupServer(
  http.post('https://oauth.sandbox.enode.io/oauth2/token', () => HttpResponse.json(tokenFixture)),
  http.post(`${ENODE}/schedules`, async ({ request }) => {
    postCount++;
    lastPostBody = await request.json();
    return HttpResponse.json({ id: 'schedule-1', ...(lastPostBody as object) });
  }),
  http.put(`${ENODE}/schedules/schedule-1`, async ({ request }) => {
    putCount++;
    lastPutBody = await request.json();
    return HttpResponse.json({ id: 'schedule-1', ...(lastPutBody as object) });
  }),
  http.delete(`${ENODE}/schedules/schedule-1`, () => new HttpResponse(null, { status: 204 })),
);

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => {
  server.resetHandlers();
  postCount = putCount = deleteCount = 0;
  lastPostBody = lastPutBody = null;
});
afterAll(() => server.close());

const NOW = Date.UTC(2026, 6, 21, 8, 0);

function planWithSlots(slots: Array<[number, number, number]>): ChargePlan {
  let cum = 0;
  return {
    site: 'home',
    createdAt: NOW,
    needKwh: 10,
    targetSocPct: 80,
    currentSocPct: 50,
    readyBy: Date.UTC(2026, 6, 22, 5, 0),
    slots: slots.map(([start, end, kw]) => {
      cum += (kw * (end - start)) / 3_600_000;
      return { start, end, kw, source: 'solar' as const, cumulativeKwh: cum, confidence: 0.9 };
    }),
    deferred: false,
    meetsDeadline: true,
    warnings: [],
  };
}

function makeDeps() {
  const store = new Store(':memory:');
  const client = new EnodeClient({
    baseUrl: ENODE,
    tokenManager: new TokenManager({
      tokenUrl: 'https://oauth.sandbox.enode.io/oauth2/token',
      clientId: 'id',
      clientSecret: 'secret',
    }),
    apiVersion: '2024-10-01',
    log: silentLogger,
    dryRun: false,
    delayFor: () => 0,
  });
  return { store, client, log: silentLogger, clock: () => NOW };
}

describe('schedule mode against mocked Enode (required test 14)', () => {
  it('creates a schema-valid schedule, then updates (never duplicates) on re-plan', async () => {
    const sites = loadSites(fileURLToPath(new URL('../fixtures/sites-integration.yaml', import.meta.url)));
    const site = sites[0]!;
    const deps = makeDeps();

    // Initial plan → one POST /schedules.
    const plan1 = planWithSlots([
      [Date.UTC(2026, 6, 21, 10, 0), Date.UTC(2026, 6, 21, 14, 0), 3.7],
    ]);
    const r1 = await syncSchedule(plan1, site, 'vehicle-1', deps);
    expect(r1.op).toBe('created');
    expect(r1.scheduleId).toBe('schedule-1');
    expect(postCount).toBe(1);
    expect(putCount).toBe(0);

    // Payload validates against the schedule schema (zod mirror of the spec).
    const parsed = scheduleCreateSchema.parse(lastPostBody);
    expect(parsed.vehicleId).toBe('vehicle-1');
    expect(parsed.defaultPolicy.isCharging).toBe(false);
    expect(parsed.timezone).toBe('Europe/Amsterdam');
    // 10:00–14:00 UTC = 12:00–16:00 local (CEST) charging window.
    expect(parsed.rules[0]).toEqual({
      hourMinute: { from: { hour: 12, minute: 0 }, to: { hour: 16, minute: 0 } },
      policy: { isCharging: true },
    });

    // And against the real OpenAPI spec when it has been vendored.
    const specCheck = validateAgainstVendoredSpec(lastPostBody);
    if (specCheck.checked) {
      expect(specCheck.valid, `spec schema ${specCheck.schemaKey}: ${specCheck.errors}`).toBe(true);
    } else {
      // eslint-disable-next-line no-console
      console.info(
        '[schedule-mode test] vendor/enode-openapi.json absent — validated against the zod mirror only. ' +
          'Run `npm run generate:enode-types` on a network-open host to pin the real spec.',
      );
    }

    // Re-plan with shifted slots → PUT to the SAME schedule, no second POST.
    const plan2 = planWithSlots([
      [Date.UTC(2026, 6, 21, 11, 0), Date.UTC(2026, 6, 21, 15, 30), 3.7],
    ]);
    const r2 = await syncSchedule(plan2, site, 'vehicle-1', deps);
    expect(r2.op).toBe('updated');
    expect(r2.scheduleId).toBe('schedule-1');
    expect(postCount).toBe(1); // unchanged — no duplicate schedule
    expect(putCount).toBe(1);
    const updated = scheduleCreateSchema.parse(lastPutBody);
    expect(updated.rules[0]!.hourMinute.from).toEqual({ hour: 13, minute: 0 });

    // Empty plan → the schedule is deleted, not left stale.
    const r3 = await syncSchedule(planWithSlots([]), site, 'vehicle-1', deps);
    expect(r3.op).toBe('deleted');
    expect(deps.store.getScheduleId('home', 'vehicle-1')).toBeNull();

    deps.store.close();
  });
});
