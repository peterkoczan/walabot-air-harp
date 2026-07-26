import type { SiteConfig } from '../src/config/sites.js';
import { TokenManager } from '../src/enode/auth.js';
import { EnodeClient, type EnodeClientOptions } from '../src/enode/client.js';
import { silentLogger } from '../src/util/logger.js';
import type { Clock, Sleep } from '../src/util/clock.js';
import type { ProviderContext } from '../src/providers/types.js';

export function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });
}

export function problemResponse(status: number, problem: Record<string, unknown>): Response {
  return new Response(JSON.stringify(problem), {
    status,
    headers: { 'content-type': 'application/problem+json' },
  });
}

/** Deterministic test site (UTC timezone, 5.4 kWp / 5.0 kW inverter / PR 0.85). */
export function makeSite(overrides: Partial<SiteConfig> = {}): SiteConfig {
  const base: SiteConfig = {
    name: 'home',
    lat: 52.2734,
    lon: 5.1606,
    timezone: 'UTC',
    tiltDeg: 35,
    azimuth: 'south',
    kwp: 5.4,
    inverterAcLimitKw: 5.0,
    performanceRatio: 0.85,
    baselineLoadKw: new Array(24).fill(0.3) as number[],
    enode: { userId: 'peter', vehicleId: null },
    ev: {
      targetSocPct: 80,
      minSocFloorPct: 30,
      readyBy: '07:00',
      maxChargeKw: 3.7,
      chargeEfficiency: 0.9,
      assumedBatteryCapacityKwh: 45,
    },
    forecastLocation: { lat: 52.2734, lon: 5.1606 },
    azimuthDegFromNorth: 180,
    inverterAcLimitKwEffective: 5.0,
  };
  return { ...base, ...overrides };
}

export function providerCtx(fetchImpl: typeof fetch, clock: Clock): ProviderContext {
  return { fetchImpl, log: silentLogger, clock };
}

export interface TestClientOpts {
  fetchImpl: typeof fetch;
  clock?: Clock;
  sleep?: Sleep;
  dryRun?: boolean;
  isDeviceBlocked?: (deviceId: string) => boolean;
  recordIntent?: EnodeClientOptions['recordIntent'];
  delayFor?: (attempt: number, baseMs: number, maxMs: number) => number;
  commandIntervalMs?: number;
  vendorRetries?: number;
  tokenFetchImpl?: typeof fetch;
}

/** EnodeClient against a fake fetch, with an always-fresh stub token. */
export function makeClient(opts: TestClientOpts): EnodeClient {
  const tokenManager = new TokenManager({
    tokenUrl: 'https://oauth.test.local/oauth2/token',
    clientId: 'test-id',
    clientSecret: 'test-secret',
    fetchImpl:
      opts.tokenFetchImpl ??
      ((async () => jsonResponse({ access_token: 'test-token', expires_in: 3599 })) as typeof fetch),
    clock: opts.clock,
  });
  return new EnodeClient({
    baseUrl: 'https://enode-api.test.local',
    tokenManager,
    log: silentLogger,
    fetchImpl: opts.fetchImpl,
    clock: opts.clock,
    sleep: opts.sleep,
    dryRun: opts.dryRun,
    isDeviceBlocked: opts.isDeviceBlocked,
    recordIntent: opts.recordIntent,
    delayFor: opts.delayFor ?? (() => 0),
    commandIntervalMs: opts.commandIntervalMs ?? 0,
    vendorRetries: opts.vendorRetries,
  });
}
