import type { ChargePlan, VehicleState } from '../types.js';
import type { SiteConfig } from '../config/sites.js';
import type { Store } from '../store/db.js';
import type { Logger } from '../util/logger.js';
import type { Clock, Sleep } from '../util/clock.js';
import type { EnodeAction, EnodeClient } from '../enode/client.js';
import {
  ControlledEntityError,
  DeviceBlockedError,
  PacingDeferredError,
  ParkedError,
} from '../enode/problems.js';

export interface DirectModeDeps {
  client: EnodeClient;
  store: Store;
  log: Logger;
  clock: Clock;
  sleep: Sleep;
  site: SiteConfig;
  /** Action poll interval (default 15 s). */
  pollIntervalMs?: number;
  /** Give up waiting for confirmation after this long (default 5 min). */
  confirmTimeoutMs?: number;
}

export interface ReconcileResult {
  action: 'none' | 'START' | 'STOP';
  reason: string;
  verified?: boolean;
  parked?: boolean;
}

/**
 * Direct-mode reconciliation (runs every RECONCILE_INTERVAL_MINUTES):
 *   inside a charge slot  + PLUGGED_IN:STOPPED  → START
 *   outside all slots     + PLUGGED_IN:CHARGING → STOP (unless SoC ≤ floor)
 * Commands are verified via the Enode Action state (PENDING → CONFIRMED /
 * FAILED / CANCELLED); success is never assumed. A FAILED action gets exactly
 * one retry, then the plan is parked. "Enode Controlled Entity" flags the
 * device and permanently disables direct commands for it (never fought).
 */
export async function reconcileOnce(
  planId: number | null,
  plan: ChargePlan,
  vehicle: VehicleState,
  deps: DirectModeDeps,
): Promise<ReconcileResult> {
  const now = deps.clock();
  if (plan.deferred || !vehicle.isPluggedIn) {
    return { action: 'none', reason: 'vehicle not plugged in; plan deferred' };
  }
  if (deps.store.isDeviceFlagged(vehicle.id)) {
    return { action: 'none', reason: 'device flagged as Enode-controlled; direct mode disabled for it' };
  }
  const inSlot = plan.slots.some((s) => now >= s.start && now < s.end);
  const state = vehicle.powerDeliveryState;

  if (inSlot && state === 'PLUGGED_IN:STOPPED') {
    return sendAndVerify('START', planId, plan, vehicle, deps);
  }
  if (!inSlot && state === 'PLUGGED_IN:CHARGING') {
    if (vehicle.batteryLevelPct <= deps.site.ev.minSocFloorPct) {
      return {
        action: 'none',
        reason: `SoC ${vehicle.batteryLevelPct}% ≤ minSocFloor ${deps.site.ev.minSocFloorPct}%; STOP suppressed`,
      };
    }
    return sendAndVerify('STOP', planId, plan, vehicle, deps);
  }
  return { action: 'none', reason: 'vehicle state already matches plan' };
}

async function sendAndVerify(
  kind: 'START' | 'STOP',
  planId: number | null,
  plan: ChargePlan,
  vehicle: VehicleState,
  deps: DirectModeDeps,
  retriesLeft = 1,
  bypassPacing = false,
): Promise<ReconcileResult> {
  let action: EnodeAction;
  try {
    action = await deps.client.chargingAction(vehicle.id, kind, { bypassPacing });
  } catch (err) {
    if (err instanceof ControlledEntityError) {
      deps.store.flagDevice(vehicle.id, 'enode-controlled', err.message, deps.clock());
      deps.log.warn(
        { vehicleId: vehicle.id },
        'Enode Controlled Entity: device flagged; direct commands disabled for it',
      );
      return { action: 'none', reason: 'Enode Controlled Entity: device flagged, command not retried' };
    }
    if (err instanceof DeviceBlockedError || err instanceof PacingDeferredError) {
      return { action: 'none', reason: err.message };
    }
    if (err instanceof ParkedError) {
      if (planId !== null) deps.store.updatePlanStatus(planId, 'parked');
      deps.log.error({ err: err.message }, 'vendor failure persisted; plan parked');
      return { action: kind, reason: `vendor failure persisted; plan parked: ${err.message}`, parked: true };
    }
    throw err;
  }

  deps.store.recordAction(
    {
      planId,
      deviceId: vehicle.id,
      enodeActionId: action.id,
      kind: `charging:${kind}`,
      state: action.state,
      dryRun: Boolean(action.dryRun),
    },
    deps.clock(),
  );
  if (action.dryRun) {
    return { action: kind, reason: 'DRY_RUN: command logged, not sent', verified: true };
  }

  const finalState = await pollActionState(action.id, deps);
  if (finalState === 'CONFIRMED') {
    return { action: kind, reason: 'action confirmed', verified: true };
  }
  if (finalState === 'FAILED' && retriesLeft > 0) {
    deps.log.warn({ kind, vehicleId: vehicle.id }, 'action FAILED; retrying once');
    return sendAndVerify(kind, planId, plan, vehicle, deps, retriesLeft - 1, true);
  }
  if (planId !== null) deps.store.updatePlanStatus(planId, 'parked');
  return { action: kind, reason: `action ended ${finalState}; plan parked`, parked: true };
}

async function pollActionState(actionId: string, deps: DirectModeDeps): Promise<string> {
  const interval = deps.pollIntervalMs ?? 15_000;
  const timeout = deps.confirmTimeoutMs ?? 5 * 60_000;
  const deadline = deps.clock() + timeout;
  for (;;) {
    let state = 'PENDING';
    try {
      const a = await deps.client.getVehicleAction(actionId);
      state = a.state;
      deps.store.updateActionState(actionId, state, deps.clock());
    } catch (err) {
      deps.log.warn({ actionId, err: String(err) }, 'action poll failed; treating as still pending');
    }
    if (state !== 'PENDING') return state;
    if (deps.clock() >= deadline) return 'TIMEOUT';
    await deps.sleep(interval);
  }
}
