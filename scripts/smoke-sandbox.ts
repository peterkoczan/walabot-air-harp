#!/usr/bin/env tsx
/**
 * Live Enode SANDBOX smoke test (required test 16).
 * Auto-skips (exit 0) unless ENODE_CLIENT_ID / ENODE_CLIENT_SECRET are set.
 * Flow: auth → ensure a linked mock vehicle (prints the Link UI URL and
 * pauses for manual completion when needed) → list vehicles → dry-run plan →
 * create a Schedule → fetch its status → delete it → PASS/FAIL table.
 *
 * Sandbox credentials are self-service: https://developers.enode.com/dashboard
 */
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { loadEnv } from '../src/config/env.js';
import { loadSites } from '../src/config/sites.js';
import { TokenManager } from '../src/enode/auth.js';
import { EnodeClient } from '../src/enode/client.js';
import { buildSchedulePayload } from '../src/enode/schedulePayload.js';
import { Store } from '../src/store/db.js';
import { buildProviders } from '../src/providers/index.js';
import { FixedProfilePriceProvider } from '../src/prices/fixedProfile.js';
import { planOnce, vehicleStateFromEnode } from '../src/executor/planner.js';
import { renderPlanTable } from '../src/executor/printer.js';
import { createLogger } from '../src/util/logger.js';
import { systemClock } from '../src/util/clock.js';

interface StepResult {
  step: string;
  ok: boolean;
  detail: string;
}
const results: StepResult[] = [];

async function step<T>(name: string, fn: () => Promise<T>): Promise<T | null> {
  try {
    const v = await fn();
    results.push({ step: name, ok: true, detail: typeof v === 'string' ? v : 'ok' });
    return v;
  } catch (err) {
    results.push({ step: name, ok: false, detail: String(err) });
    return null;
  }
}

function printTable(): void {
  console.log('\n── sandbox smoke results ──────────────────────────────');
  for (const r of results) {
    const detail = r.detail && r.detail !== 'ok' ? ` — ${r.detail.slice(0, 90)}` : '';
    console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.step}${detail}`);
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`──────── ${results.length - failed}/${results.length} passed`);
  process.exitCode = failed > 0 ? 1 : 0;
}

async function main(): Promise<void> {
  const env = loadEnv();
  if (!env.ENODE_CLIENT_ID || !env.ENODE_CLIENT_SECRET) {
    console.log('SKIPPED: set ENODE_CLIENT_ID and ENODE_CLIENT_SECRET to run the sandbox smoke test.');
    return;
  }
  if (env.ENODE_ENVIRONMENT !== 'sandbox') {
    console.error('Refusing to run the smoke test outside ENODE_ENVIRONMENT=sandbox.');
    process.exitCode = 1;
    return;
  }
  const log = createLogger('warn');
  const sitesFile = existsSync(env.SITES_FILE) ? env.SITES_FILE : 'sites.example.yaml';
  const site = loadSites(sitesFile)[0]!;
  const userId = process.env['SMOKE_USER_ID'] ?? site.enode.userId;

  const tokenManager = new TokenManager({
    tokenUrl: env.enodeOauthTokenUrl,
    clientId: env.ENODE_CLIENT_ID,
    clientSecret: env.ENODE_CLIENT_SECRET,
  });
  // Schedule create/delete below are real sandbox mutations by design; the
  // plan itself never mutates anything.
  const client = new EnodeClient({
    baseUrl: env.enodeApiBaseUrl,
    tokenManager,
    apiVersion: env.ENODE_API_VERSION || undefined,
    log,
    dryRun: false,
  });

  await step('OAuth client_credentials token', async () => {
    await tokenManager.getToken();
  });

  let vehicles = (await step('list vehicles', () => client.listVehicles(userId))) ?? [];
  if (vehicles.length === 0) {
    const link = await step('create Link session', () =>
      client.createLinkSession(userId, { vendorType: 'vehicle', language: 'en-US' }),
    );
    const url = link?.linkUrl ?? link?.url;
    if (url) {
      console.log(`\nOpen the Link UI and connect a MOCK vehicle vendor:\n  ${url}\n`);
      if (process.stdin.isTTY) {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        await rl.question('Press Enter when linking is complete… ');
        rl.close();
      } else {
        console.log('(non-interactive session: waiting 60 s for linking to complete)');
        await new Promise((r) => setTimeout(r, 60_000));
      }
      vehicles = (await step('list vehicles after linking', () => client.listVehicles(userId))) ?? [];
    }
  }

  const vehicle = vehicles[0];
  if (!vehicle) {
    results.push({ step: 'vehicle available', ok: false, detail: 'no vehicle linked to the sandbox user' });
    printTable();
    return;
  }
  results.push({ step: 'vehicle available', ok: true, detail: vehicle.id });

  const store = new Store(':memory:');
  const planRes = await step('dry-run plan (live forecasts)', async () => {
    const res = await planOnce({
      env,
      site,
      providers: buildProviders(env),
      priceProvider: new FixedProfilePriceProvider(),
      store,
      log,
      clock: systemClock,
      fetchImpl: fetch,
      vehicle: vehicleStateFromEnode(vehicle, site.ev.assumedBatteryCapacityKwh),
    });
    console.log('\n' + renderPlanTable(res.plan, site.timezone) + '\n');
    return res;
  });

  let scheduleId: string | null = null;
  if (planRes && planRes.plan.slots.length > 0) {
    const payload = buildSchedulePayload(planRes.plan, site, vehicle.id);
    const created = await step('create Schedule from plan', () => client.createSchedule(payload));
    scheduleId = created?.id ?? null;
  } else {
    // Empty plan (e.g. mock vehicle already at target) — still exercise the API.
    const payload = {
      vehicleId: vehicle.id,
      isEnabled: false,
      timezone: site.timezone,
      defaultPolicy: { isCharging: false },
      rules: [{ hourMinute: { from: { hour: 3, minute: 0 }, to: { hour: 4, minute: 0 } }, policy: { isCharging: true } }],
    };
    const created = await step('create Schedule (minimal disabled)', () => client.createSchedule(payload));
    scheduleId = created?.id ?? null;
  }

  if (scheduleId) {
    await step('get Schedule status', async () => {
      const s = await client.getSchedule(scheduleId!);
      return `id=${s.id} isEnabled=${String(s.isEnabled)}`;
    });
    await step('delete Schedule', () => client.deleteSchedule(scheduleId!));
  }

  store.close();
  printTable();
}

main().catch((err) => {
  console.error(String(err));
  process.exitCode = 1;
});
