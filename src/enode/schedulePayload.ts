/**
 * ⚠️ ASSUMED SCHEMA — REGENERATE FROM THE LIVE SPEC BEFORE PRODUCTION USE.
 *
 * The build environment could not reach developers.enode.com, so this payload
 * shape is written from documented knowledge and mirrored in
 * `scheduleCreateSchema` below (validated in the schedule-mode integration
 * test). On a network-open host run `npm run generate:enode-types`: it
 * downloads the OpenAPI 3.1 spec to vendor/enode-openapi.json and generates
 * src/enode/generated/enode.d.ts. The spec is the source of truth — reconcile
 * any difference HERE (single translation point) and record it in
 * docs/DECISIONS.md.
 */
import { z } from 'zod';
import type { ChargePlan } from '../types.js';
import type { SiteConfig } from '../config/sites.js';
import { wallClockAt } from '../util/localTime.js';

export const hourMinuteSchema = z.object({
  hour: z.number().int().min(0).max(23),
  minute: z.number().int().min(0).max(59),
});

export const scheduleRuleSchema = z.object({
  hourMinute: z.object({ from: hourMinuteSchema, to: hourMinuteSchema }),
  policy: z.object({ isCharging: z.boolean() }),
});

export const scheduleCreateSchema = z.object({
  vehicleId: z.string().min(1),
  isEnabled: z.boolean(),
  timezone: z.string().min(1),
  defaultPolicy: z.object({ isCharging: z.boolean() }),
  rules: z.array(scheduleRuleSchema).min(1),
});

export type ScheduleCreatePayload = z.infer<typeof scheduleCreateSchema>;

interface HM {
  hour: number;
  minute: number;
}

/** Translate a charge plan into an Enode Schedule payload (charging windows). */
export function buildSchedulePayload(
  plan: ChargePlan,
  site: SiteConfig,
  vehicleId: string,
): ScheduleCreatePayload {
  const rules = plan.slots
    .flatMap((s) => splitAtMidnight(s.start, s.end, site.timezone))
    .map((w) => ({ hourMinute: { from: w.from, to: w.to }, policy: { isCharging: true } }));
  return {
    vehicleId,
    isEnabled: true,
    timezone: site.timezone,
    defaultPolicy: { isCharging: false },
    rules,
  };
}

function splitAtMidnight(startMs: number, endMs: number, tz: string): Array<{ from: HM; to: HM }> {
  const fromW = wallClockAt(tz, startMs);
  const toW = wallClockAt(tz, endMs);
  const from: HM = { hour: fromW.hour, minute: fromW.minute };
  const to: HM = { hour: toW.hour, minute: toW.minute };
  const endsAtMidnight = to.hour === 0 && to.minute === 0;
  if (endsAtMidnight) return [{ from, to: { hour: 23, minute: 59 } }];
  const crosses = to.hour < from.hour || (to.hour === from.hour && to.minute <= from.minute);
  if (!crosses) return [{ from, to }];
  return [
    { from, to: { hour: 23, minute: 59 } },
    { from: { hour: 0, minute: 0 }, to },
  ];
}
