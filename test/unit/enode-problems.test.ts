import { describe, expect, it } from 'vitest';
import { Store } from '../../src/store/db.js';
import { reconcileOnce } from '../../src/executor/direct.js';
import {
  ControlledEntityError,
  isControlledEntityProblem,
  parseRetryAfterMs,
} from '../../src/enode/problems.js';
import { silentLogger } from '../../src/util/logger.js';
import { sleep } from '../../src/util/clock.js';
import { makeClient, makeSite, problemResponse } from '../helpers.js';
import type { ChargePlan, VehicleState } from '../../src/types.js';

const NOW = Date.UTC(2026, 6, 21, 12, 0);

function activePlan(): ChargePlan {
  return {
    site: 'home',
    createdAt: NOW - 60_000,
    needKwh: 10,
    targetSocPct: 80,
    currentSocPct: 50,
    readyBy: NOW + 12 * 3_600_000,
    slots: [
      {
        start: NOW - 15 * 60_000,
        end: NOW + 45 * 60_000,
        kw: 3.7,
        source: 'solar',
        cumulativeKwh: 3.7,
        confidence: 0.9,
      },
    ],
    deferred: false,
    meetsDeadline: true,
    warnings: [],
  };
}

function pluggedStopped(): VehicleState {
  return {
    id: 'vehicle-1',
    batteryLevelPct: 50,
    batteryCapacityKwh: 45,
    isPluggedIn: true,
    isCharging: false,
    powerDeliveryState: 'PLUGGED_IN:STOPPED',
  };
}

describe('RFC7807 parsing and Enode Controlled Entity (required test 11)', () => {
  it('recognises the Enode Controlled Entity problem in title or type', () => {
    expect(isControlledEntityProblem({ title: 'Enode Controlled Entity' })).toBe(true);
    expect(
      isControlledEntityProblem({ type: 'https://docs.enode.io/problems/enode-controlled-entity' }),
    ).toBe(true);
    expect(isControlledEntityProblem({ title: 'Not Found' })).toBe(false);
    expect(parseRetryAfterMs('7', 0)).toBe(7000);
  });

  it('flags the device, blocks further direct mutations, and never retry-storms', async () => {
    const store = new Store(':memory:');
    const plan = activePlan();
    const planId = store.savePlan(plan);

    let apiCalls = 0;
    const fetchImpl = (async () => {
      apiCalls++;
      return problemResponse(400, {
        type: 'https://docs.enode.io/problems/enode-controlled-entity',
        title: 'Enode Controlled Entity',
        detail: 'This device is controlled by Enode Smart Charging.',
      });
    }) as typeof fetch;

    const client = makeClient({
      fetchImpl,
      clock: () => NOW,
      isDeviceBlocked: (id) => store.isDeviceFlagged(id),
      vendorRetries: 3,
    });
    const deps = {
      client,
      store,
      log: silentLogger,
      clock: () => NOW,
      sleep,
      site: makeSite(),
      pollIntervalMs: 1,
      confirmTimeoutMs: 50,
    };

    // First reconcile: the START hits the problem exactly once (no retries),
    // and the device gets flagged.
    const r1 = await reconcileOnce(planId, plan, pluggedStopped(), deps);
    expect(apiCalls).toBe(1);
    expect(r1.action).toBe('none');
    expect(r1.reason).toMatch(/Controlled Entity/i);
    expect(store.isDeviceFlagged('vehicle-1')).toBe(true);

    // Second reconcile: blocked locally — zero additional HTTP calls.
    const r2 = await reconcileOnce(planId, plan, pluggedStopped(), deps);
    expect(apiCalls).toBe(1);
    expect(r2.action).toBe('none');
    expect(r2.reason).toMatch(/flagged|disabled/i);

    // The client itself also refuses before HTTP when asked directly.
    await expect(client.chargingAction('vehicle-1', 'START')).rejects.toMatchObject({
      name: 'DeviceBlockedError',
    });
    expect(apiCalls).toBe(1);
    store.close();
  });

  it('throws ControlledEntityError without consuming vendor retries', async () => {
    let apiCalls = 0;
    const fetchImpl = (async () => {
      apiCalls++;
      return problemResponse(400, { title: 'Enode Controlled Entity' });
    }) as typeof fetch;
    const client = makeClient({ fetchImpl, vendorRetries: 5, delayFor: () => 0 });
    await expect(client.request('POST', '/vehicles/v1/charging')).rejects.toBeInstanceOf(
      ControlledEntityError,
    );
    expect(apiCalls).toBe(1);
  });
});
