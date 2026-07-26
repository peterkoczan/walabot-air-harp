import { describe, expect, it } from 'vitest';
import { Store } from '../../src/store/db.js';
import { reconcileOnce } from '../../src/executor/direct.js';
import { silentLogger } from '../../src/util/logger.js';
import { sleep } from '../../src/util/clock.js';
import { jsonResponse, makeClient, makeSite } from '../helpers.js';
import type { MutationIntent } from '../../src/enode/client.js';
import type { ChargePlan, VehicleState } from '../../src/types.js';

const NOW = Date.UTC(2026, 6, 21, 12, 0);

function planWith(slots: ChargePlan['slots'], deferred = false): ChargePlan {
  return {
    site: 'home',
    createdAt: NOW - 60_000,
    needKwh: 10,
    targetSocPct: 80,
    currentSocPct: 50,
    readyBy: NOW + 12 * 3_600_000,
    slots,
    deferred,
    meetsDeadline: true,
    warnings: [],
  };
}

const inSlot = [
  { start: NOW - 15 * 60_000, end: NOW + 45 * 60_000, kw: 3.7, source: 'solar' as const, cumulativeKwh: 3.7, confidence: 0.9 },
];

function vehicle(overrides: Partial<VehicleState> = {}): VehicleState {
  return {
    id: 'vehicle-1',
    batteryLevelPct: 50,
    batteryCapacityKwh: 45,
    isPluggedIn: true,
    isCharging: false,
    powerDeliveryState: 'PLUGGED_IN:STOPPED',
    ...overrides,
  };
}

describe('safety rails (required test 12)', () => {
  it('suppresses STOP below minSocFloor even outside charge slots', async () => {
    const store = new Store(':memory:');
    let apiCalls = 0;
    const client = makeClient({
      fetchImpl: (async () => {
        apiCalls++;
        return jsonResponse({});
      }) as typeof fetch,
      clock: () => NOW,
    });
    const result = await reconcileOnce(
      null,
      planWith([]), // no slots → outside all slots → STOP candidate
      vehicle({ batteryLevelPct: 25, isCharging: true, powerDeliveryState: 'PLUGGED_IN:CHARGING' }),
      { client, store, log: silentLogger, clock: () => NOW, sleep, site: makeSite() },
    );
    expect(result.action).toBe('none');
    expect(result.reason).toMatch(/STOP suppressed/);
    expect(apiCalls).toBe(0); // no mutation was even attempted
    store.close();
  });

  it('DRY_RUN suppresses all mutations but records the intended call', async () => {
    const store = new Store(':memory:');
    const intents: MutationIntent[] = [];
    let apiCalls = 0;
    const client = makeClient({
      fetchImpl: (async () => {
        apiCalls++;
        return jsonResponse({});
      }) as typeof fetch,
      clock: () => NOW,
      dryRun: true,
      recordIntent: (intent) => intents.push(intent),
    });
    const plan = planWith(inSlot);
    const planId = store.savePlan(plan);
    const result = await reconcileOnce(planId, plan, vehicle(), {
      client,
      store,
      log: silentLogger,
      clock: () => NOW,
      sleep,
      site: makeSite(),
    });
    expect(result.action).toBe('START');
    expect(result.verified).toBe(true);
    expect(result.reason).toMatch(/DRY_RUN/);
    expect(apiCalls).toBe(0); // nothing sent — not even a token fetch is needed
    expect(intents).toHaveLength(1);
    expect(intents[0]).toMatchObject({
      deviceId: 'vehicle-1',
      method: 'POST',
      path: '/vehicles/vehicle-1/charging',
      body: { action: 'START' },
    });
    // The synthetic action is persisted as a dry-run action record.
    const actions = store.listActions();
    expect(actions.some((a) => a['dry_run'] === 1)).toBe(true);
    store.close();
  });

  it('issues no commands for a deferred (unplugged) plan', async () => {
    const store = new Store(':memory:');
    let apiCalls = 0;
    const client = makeClient({
      fetchImpl: (async () => {
        apiCalls++;
        return jsonResponse({});
      }) as typeof fetch,
      clock: () => NOW,
    });
    const result = await reconcileOnce(
      null,
      planWith(inSlot, true),
      vehicle({ isPluggedIn: false, powerDeliveryState: 'UNPLUGGED' }),
      { client, store, log: silentLogger, clock: () => NOW, sleep, site: makeSite() },
    );
    expect(result.action).toBe('none');
    expect(apiCalls).toBe(0);
    store.close();
  });

  it('DRY_RUN also suppresses schedule mutations', async () => {
    const store = new Store(':memory:');
    let apiCalls = 0;
    const client = makeClient({
      fetchImpl: (async () => {
        apiCalls++;
        return jsonResponse({ id: 'real-schedule' });
      }) as typeof fetch,
      clock: () => NOW,
      dryRun: true,
    });
    const created = await client.createSchedule({ vehicleId: 'vehicle-1' });
    expect(created.dryRun).toBe(true);
    expect(apiCalls).toBe(0);
    store.close();
  });
});
