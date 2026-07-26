import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { setupServer } from 'msw/node';
import { http, HttpResponse } from 'msw';
import { loadSites } from '../../src/config/sites.js';
import { Store } from '../../src/store/db.js';
import { TokenManager } from '../../src/enode/auth.js';
import { EnodeClient, type EnodeVehicle } from '../../src/enode/client.js';
import { reconcileOnce } from '../../src/executor/direct.js';
import { vehicleStateFromEnode } from '../../src/executor/planner.js';
import { silentLogger } from '../../src/util/logger.js';
import { sleep } from '../../src/util/clock.js';
import type { ChargePlan } from '../../src/types.js';

const ENODE = 'https://enode-api.sandbox.enode.io';
const tokenFixture = JSON.parse(
  readFileSync(new URL('../fixtures/enode/token.json', import.meta.url), 'utf8'),
) as Record<string, unknown>;
const vehicleStopped = JSON.parse(
  readFileSync(new URL('../fixtures/enode/vehicle-stopped.json', import.meta.url), 'utf8'),
) as EnodeVehicle;
const vehicleCharging = JSON.parse(
  readFileSync(new URL('../fixtures/enode/vehicle-charging.json', import.meta.url), 'utf8'),
) as EnodeVehicle;

interface MockState {
  vehicle: 'stopped' | 'charging';
  failActions: boolean;
  actionPolls: number;
  chargingPosts: Array<{ action: string }>;
  actionCounter: number;
}
let mock: MockState;

const server = setupServer(
  http.post('https://oauth.sandbox.enode.io/oauth2/token', () => HttpResponse.json(tokenFixture)),
  http.get(`${ENODE}/vehicles/vehicle-1`, () =>
    HttpResponse.json(mock.vehicle === 'stopped' ? vehicleStopped : vehicleCharging),
  ),
  http.post(`${ENODE}/vehicles/vehicle-1/charging`, async ({ request }) => {
    mock.chargingPosts.push((await request.json()) as { action: string });
    mock.actionCounter++;
    return HttpResponse.json({
      id: `action-${mock.actionCounter}`,
      userId: 'peter',
      targetId: 'vehicle-1',
      targetType: 'vehicle',
      kind: 'charging',
      state: 'PENDING',
      createdAt: '2026-07-21T06:00:05.000Z',
    });
  }),
  http.get(`${ENODE}/vehicles/actions/:actionId`, ({ params }) => {
    mock.actionPolls++;
    if (mock.failActions) {
      return HttpResponse.json({
        id: params['actionId'],
        state: 'FAILED',
        failureReason: { type: 'vendorFailure', detail: 'mocked vendor rejection' },
      });
    }
    // First poll: still PENDING (confirmations take 20 s – 5 min); then CONFIRMED.
    const state = mock.actionPolls >= 2 ? 'CONFIRMED' : 'PENDING';
    if (state === 'CONFIRMED') mock.vehicle = 'charging';
    return HttpResponse.json({ id: params['actionId'], state });
  }),
);

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

/** Plan whose single slot is active around the real test-run time, since the
 * reconcile loop and action-poll timeout run on the live clock. */
function activePlan(now: number): ChargePlan {
  return {
    site: 'home',
    createdAt: now - 60_000,
    needKwh: 19,
    targetSocPct: 80,
    currentSocPct: 42,
    readyBy: now + 23 * 3_600_000,
    slots: [
      {
        start: now - 15 * 60_000,
        end: now + 4 * 3_600_000,
        kw: 3.7,
        source: 'solar',
        cumulativeKwh: 15.7,
        confidence: 0.9,
      },
    ],
    deferred: false,
    meetsDeadline: true,
    warnings: [],
  };
}

function makeDeps(store: Store) {
  const client = new EnodeClient({
    baseUrl: ENODE,
    tokenManager: new TokenManager({
      tokenUrl: 'https://oauth.sandbox.enode.io/oauth2/token',
      clientId: 'id',
      clientSecret: 'secret',
    }),
    log: silentLogger,
    dryRun: false,
    delayFor: () => 0,
    isDeviceBlocked: (id) => store.isDeviceFlagged(id),
  });
  const sites = loadSites(fileURLToPath(new URL('../fixtures/sites-integration.yaml', import.meta.url)));
  return {
    client,
    store,
    log: silentLogger,
    clock: () => Date.now(),
    sleep,
    site: sites[0]!,
    pollIntervalMs: 2,
    confirmTimeoutMs: 2_000,
  };
}

describe('direct mode reconcile against mocked Enode (required test 15)', () => {
  it('STOPPED → START sent → action polled PENDING→CONFIRMED → vehicle CHARGING', async () => {
    mock = { vehicle: 'stopped', failActions: false, actionPolls: 0, chargingPosts: [], actionCounter: 0 };
    const store = new Store(':memory:');
    const deps = makeDeps(store);
    const plan = activePlan(Date.now());
    const planId = store.savePlan(plan);

    const vehicle = vehicleStateFromEnode(await deps.client.getVehicle('vehicle-1'), 45);
    expect(vehicle.powerDeliveryState).toBe('PLUGGED_IN:STOPPED');

    const result = await reconcileOnce(planId, plan, vehicle, deps);
    expect(result.action).toBe('START');
    expect(result.verified).toBe(true);
    expect(mock.chargingPosts).toEqual([{ action: 'START' }]);
    expect(mock.actionPolls).toBeGreaterThanOrEqual(2); // PENDING first, then CONFIRMED

    // The mocked vehicle transitioned; a second reconcile is a no-op (idempotent).
    const after = vehicleStateFromEnode(await deps.client.getVehicle('vehicle-1'), 45);
    expect(after.powerDeliveryState).toBe('PLUGGED_IN:CHARGING');
    const second = await reconcileOnce(planId, plan, after, deps);
    expect(second.action).toBe('none');
    expect(mock.chargingPosts).toHaveLength(1);

    store.close();
  });

  it('a FAILED action triggers exactly one retry, then parks the plan', async () => {
    mock = { vehicle: 'stopped', failActions: true, actionPolls: 0, chargingPosts: [], actionCounter: 0 };
    const store = new Store(':memory:');
    const deps = makeDeps(store);
    const plan = activePlan(Date.now());
    const planId = store.savePlan(plan);

    const vehicle = vehicleStateFromEnode(await deps.client.getVehicle('vehicle-1'), 45);
    const result = await reconcileOnce(planId, plan, vehicle, deps);

    expect(result.parked).toBe(true);
    expect(mock.chargingPosts).toHaveLength(2); // initial + exactly one retry
    expect(store.latestPlan('home')!.status).toBe('parked');

    store.close();
  });
});
