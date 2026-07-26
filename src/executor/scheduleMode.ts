import type { ChargePlan } from '../types.js';
import type { SiteConfig } from '../config/sites.js';
import type { Store } from '../store/db.js';
import type { Logger } from '../util/logger.js';
import type { Clock } from '../util/clock.js';
import type { EnodeClient } from '../enode/client.js';
import { buildSchedulePayload } from '../enode/schedulePayload.js';

export interface ScheduleSyncDeps {
  client: EnodeClient;
  store: Store;
  log: Logger;
  clock: Clock;
}

export interface ScheduleSyncResult {
  scheduleId: string | null;
  op: 'created' | 'updated' | 'deleted' | 'none';
  dryRun: boolean;
}

/**
 * Keep exactly one Enode Schedule in sync with the current plan for a device.
 * Re-plans UPDATE the existing schedule (tracked in the store) instead of
 * creating duplicates; an empty plan deletes it.
 */
export async function syncSchedule(
  plan: ChargePlan,
  site: SiteConfig,
  vehicleId: string,
  deps: ScheduleSyncDeps,
): Promise<ScheduleSyncResult> {
  const existing = deps.store.getScheduleId(site.name, vehicleId);

  if (plan.slots.length === 0) {
    if (existing) {
      await deps.client.deleteSchedule(existing);
      if (!deps.client.dryRun) deps.store.clearSchedule(site.name, vehicleId);
      deps.log.info({ site: site.name, scheduleId: existing }, 'empty plan; schedule deleted');
      return { scheduleId: existing, op: 'deleted', dryRun: deps.client.dryRun };
    }
    return { scheduleId: null, op: 'none', dryRun: deps.client.dryRun };
  }

  const payload = buildSchedulePayload(plan, site, vehicleId);
  if (existing) {
    const res = await deps.client.updateSchedule(existing, payload);
    if (!res.dryRun) deps.store.upsertSchedule(site.name, vehicleId, existing, payload, deps.clock());
    deps.log.info({ site: site.name, scheduleId: existing }, 'schedule updated from re-plan');
    return { scheduleId: existing, op: 'updated', dryRun: Boolean(res.dryRun) };
  }
  const created = await deps.client.createSchedule(payload);
  if (!created.dryRun) deps.store.upsertSchedule(site.name, vehicleId, created.id, payload, deps.clock());
  deps.log.info({ site: site.name, scheduleId: created.id }, 'schedule created');
  return { scheduleId: created.id, op: 'created', dryRun: Boolean(created.dryRun) };
}
