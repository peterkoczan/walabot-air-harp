#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { loadEnv } from './config/env.js';
import { loadSites, type SiteConfig } from './config/sites.js';
import { createLogger } from './util/logger.js';
import { systemClock } from './util/clock.js';
import { Store } from './store/db.js';
import { buildProviders } from './providers/index.js';
import { FixedProfilePriceProvider } from './prices/fixedProfile.js';
import { TokenManager } from './enode/auth.js';
import { EnodeClient } from './enode/client.js';
import {
  computeForecast,
  planOnce,
  serializeForecast,
  vehicleStateFromEnode,
} from './executor/planner.js';
import { renderPlanTable } from './executor/printer.js';
import { Runtime } from './executor/runtime.js';
import { loadScenario, runSimulation } from './executor/simulate.js';
import { renderBacktestTable, runBacktest } from './backtest/backtest.js';
import type { VehicleState } from './types.js';

const USAGE = `solar-charge-relay

Usage:
  node dist/cli.js forecast [--site NAME] [--hours N] [--json]
                                                       aggregated expected-PV signal only
  node dist/cli.js plan     [--site NAME] [--json]     compute and print a charge plan
  node dist/cli.js run                                 start the service (HTTP + loops)
  node dist/cli.js simulate [--scenario FILE] [--json] offline run with a synthetic vehicle
  node dist/cli.js backtest [--site NAME] [--days N]   score providers vs. inverter actuals

Configuration comes from .env (see .env.example) and sites.yaml.`;

async function main(): Promise<void> {
  const [, , command, ...rest] = process.argv;
  switch (command) {
    case 'forecast':
      return cmdForecast(rest);
    case 'plan':
      return cmdPlan(rest);
    case 'run':
      return cmdRun();
    case 'simulate':
      return cmdSimulate(rest);
    case 'backtest':
      return cmdBacktest(rest);
    case undefined:
    case 'help':
    case '--help':
      console.log(USAGE);
      return;
    default:
      console.error(`unknown command: ${command}\n\n${USAGE}`);
      process.exitCode = 1;
  }
}

function pickSite(sites: SiteConfig[], name?: string): SiteConfig {
  if (!name) return sites[0]!;
  const site = sites.find((s) => s.name === name);
  if (!site) throw new Error(`unknown site "${name}" (known: ${sites.map((s) => s.name).join(', ')})`);
  return site;
}

async function cmdForecast(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      site: { type: 'string' },
      hours: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });
  const env = loadEnv();
  const log = createLogger(values.json ? 'error' : env.LOG_LEVEL);
  const sites = loadSites(env.SITES_FILE);
  const site = pickSite(sites, values.site);
  const hours = values.hours ? Math.min(Math.max(Number(values.hours) || env.HORIZON_HOURS, 1), 72) : env.HORIZON_HOURS;
  const store = new Store(env.DATABASE_PATH);
  try {
    const result = await computeForecast({
      env,
      site,
      providers: buildProviders(env),
      store,
      log,
      clock: systemClock,
      fetchImpl: fetch,
      horizonHours: hours,
    });
    const payload = serializeForecast(site, hours, Date.now(), result);
    if (values.json) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }
    console.log(`Expected PV output for site "${site.name}" (${hours} h, 15-min slots)`);
    console.log(`  panels at ${payload.location.lat},${payload.location.lon} — ${site.kwp} kWp, tilt ${site.tiltDeg}°`);
    for (const w of payload.warnings) console.log(`  ! ${w}`);
    const active = payload.slots.filter((s) => s.expectedPvKw > 0.05);
    console.log(`  ${payload.slots.length} slots total, ${active.length} with production > 0.05 kW:`);
    for (const s of active) {
      console.log(
        `  ${s.start}  ${s.expectedPvKw.toFixed(2).padStart(5)} kW  conf ${(s.confidence * 100).toFixed(0)}%  spread ${s.spreadKw.toFixed(2)} kW  [${s.sources.length} source(s)]`,
      );
    }
  } finally {
    store.close();
  }
}

async function cmdPlan(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: { site: { type: 'string' }, json: { type: 'boolean', default: false } },
  });
  const env = loadEnv();
  const log = createLogger(values.json ? 'error' : env.LOG_LEVEL);
  const sites = loadSites(env.SITES_FILE);
  const site = pickSite(sites, values.site);
  const store = new Store(env.DATABASE_PATH);

  let vehicle: VehicleState | null = null;
  if (env.ENODE_CLIENT_ID && env.ENODE_CLIENT_SECRET) {
    try {
      const client = new EnodeClient({
        baseUrl: env.enodeApiBaseUrl,
        tokenManager: new TokenManager({
          tokenUrl: env.enodeOauthTokenUrl,
          clientId: env.ENODE_CLIENT_ID,
          clientSecret: env.ENODE_CLIENT_SECRET,
        }),
        apiVersion: env.ENODE_API_VERSION || undefined,
        log,
        dryRun: true, // `plan` never mutates anything
      });
      const vehicleId =
        site.enode.vehicleId ?? (await client.listVehicles(site.enode.userId))[0]?.id ?? null;
      if (vehicleId) {
        vehicle = vehicleStateFromEnode(await client.getVehicle(vehicleId), site.ev.assumedBatteryCapacityKwh);
      } else {
        log.warn({ site: site.name }, 'no linked vehicle found; planning with assumptions');
      }
    } catch (err) {
      log.warn({ err: String(err) }, 'could not fetch vehicle state; planning with assumptions');
    }
  }

  try {
    const res = await planOnce({
      env,
      site,
      providers: buildProviders(env),
      priceProvider: new FixedProfilePriceProvider(),
      store,
      log,
      clock: systemClock,
      fetchImpl: fetch,
      vehicle,
    });
    console.log(values.json ? JSON.stringify(res.plan, null, 2) : renderPlanTable(res.plan, site.timezone));
  } finally {
    store.close();
  }
}

async function cmdRun(): Promise<void> {
  const env = loadEnv();
  const log = createLogger(env.LOG_LEVEL);
  const sites = loadSites(env.SITES_FILE);
  const runtime = new Runtime({ env, sites, log });
  await runtime.start();
  const shutdown = (signal: string) => {
    log.info({ signal }, 'shutting down');
    void runtime.stop().then(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

async function cmdSimulate(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      scenario: { type: 'string', default: './scenario.yaml' },
      json: { type: 'boolean', default: false },
    },
  });
  const env = loadEnv();
  const log = createLogger(values.json ? 'error' : env.LOG_LEVEL);
  const sites = loadSites(env.SITES_FILE);
  const scenario = loadScenario(values.scenario!);
  const site = pickSite(sites, scenario.site);
  const store = new Store(':memory:'); // simulation never touches the real DB

  try {
    const result = await runSimulation({ scenario, site, env, store, log });
    if (values.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(`Simulation "${result.scenario}" (site ${site.name})`);
    for (const item of result.timeline) {
      console.log(`  ${new Date(item.t).toISOString()}  ${item.event}`);
    }
    console.log('');
    console.log(renderPlanTable(result.plan, site.timezone));
    console.log('');
    console.log(
      `Result: final SoC ${result.finalSocPct}%, charged ${result.chargedKwh} kWh, ` +
        `approx. solar share ${(result.solarShareApprox * 100).toFixed(0)}%, ${result.replans} re-plan(s)`,
    );
  } finally {
    store.close();
  }
}

async function cmdBacktest(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: { site: { type: 'string' }, days: { type: 'string', default: '7' } },
  });
  const env = loadEnv();
  const sites = loadSites(env.SITES_FILE);
  const site = pickSite(sites, values.site);
  const store = new Store(env.DATABASE_PATH);
  try {
    const days = Number(values.days) || 7;
    const rows = runBacktest(store, site.name, Date.now() - days * 86_400_000, Date.now());
    console.log(renderBacktestTable(site.name, rows));
  } finally {
    store.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
