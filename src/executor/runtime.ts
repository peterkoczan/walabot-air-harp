import type { FastifyInstance } from 'fastify';
import type { AppEnv } from '../config/env.js';
import type { SiteConfig } from '../config/sites.js';
import type { Logger } from '../util/logger.js';
import { sleep, systemClock, type Clock } from '../util/clock.js';
import { Store } from '../store/db.js';
import { buildProviders } from '../providers/index.js';
import type { ForecastProvider } from '../providers/types.js';
import { FixedProfilePriceProvider } from '../prices/fixedProfile.js';
import { TokenManager } from '../enode/auth.js';
import { EnodeClient } from '../enode/client.js';
import { buildServer } from '../server/app.js';
import {
  computeForecast,
  planOnce,
  serializeForecast,
  vehicleStateFromEnode,
  type ForecastPayload,
} from './planner.js';
import { reconcileOnce } from './direct.js';
import { syncSchedule } from './scheduleMode.js';
import { SimulatedVehicle, SyntheticClearSkyProvider } from './simulate.js';
import type { ChargePlan, VehicleState } from '../types.js';

interface SiteRuntimeState {
  site: SiteConfig;
  vehicleId: string | null;
  lastPlan: ChargePlan | null;
  lastPlanId: number | null;
  lastPlanAt: number | null;
  lastReconcile: string | null;
  simVehicle: SimulatedVehicle | null;
}

/** Long-running service: HTTP surface + re-plan and reconcile loops. */
export class Runtime {
  private readonly log: Logger;
  private readonly env: AppEnv;
  private readonly store: Store;
  private readonly providers: ForecastProvider[];
  private readonly priceProvider = new FixedProfilePriceProvider();
  private readonly client: EnodeClient | null;
  private readonly states = new Map<string, SiteRuntimeState>();
  private readonly clock: Clock;
  private server: FastifyInstance | null = null;
  private timers: NodeJS.Timeout[] = [];

  constructor(opts: {
    env: AppEnv;
    sites: SiteConfig[];
    log: Logger;
    store?: Store;
    clock?: Clock;
    fetchImpl?: typeof fetch;
  }) {
    this.env = opts.env;
    this.log = opts.log;
    this.clock = opts.clock ?? systemClock;
    this.store = opts.store ?? new Store(opts.env.DATABASE_PATH);
    this.fetchImpl = opts.fetchImpl ?? fetch;

    this.providers =
      opts.env.EXECUTION_MODE === 'simulate'
        ? [new SyntheticClearSkyProvider(1)]
        : buildProviders(opts.env, this.clock);

    if (opts.env.ENODE_CLIENT_ID && opts.env.ENODE_CLIENT_SECRET && opts.env.EXECUTION_MODE !== 'simulate') {
      const tokenManager = new TokenManager({
        tokenUrl: opts.env.enodeOauthTokenUrl,
        clientId: opts.env.ENODE_CLIENT_ID,
        clientSecret: opts.env.ENODE_CLIENT_SECRET,
        fetchImpl: this.fetchImpl,
        clock: this.clock,
      });
      this.client = new EnodeClient({
        baseUrl: opts.env.enodeApiBaseUrl,
        tokenManager,
        apiVersion: opts.env.ENODE_API_VERSION || undefined,
        log: this.log,
        fetchImpl: this.fetchImpl,
        clock: this.clock,
        dryRun: opts.env.DRY_RUN,
        isDeviceBlocked: (deviceId) => this.store.isDeviceFlagged(deviceId),
        recordIntent: (intent, dryRun) => {
          this.store.recordAction(
            {
              planId: null,
              deviceId: intent.deviceId,
              enodeActionId: null,
              kind: `intent:${intent.method} ${intent.path}`,
              state: dryRun ? 'DRY_RUN' : 'SENT',
              dryRun,
              detail: intent.body,
            },
            this.clock(),
          );
        },
      });
    } else {
      this.client = null;
    }

    for (const site of opts.sites) {
      this.states.set(site.name, {
        site,
        vehicleId: site.enode.vehicleId,
        lastPlan: null,
        lastPlanId: null,
        lastPlanAt: null,
        lastReconcile: null,
        simVehicle:
          opts.env.EXECUTION_MODE === 'simulate'
            ? new SimulatedVehicle({
                batteryCapacityKwh: site.ev.assumedBatteryCapacityKwh,
                initialSocPct: 50,
                maxChargeKw: site.ev.maxChargeKw,
                pluggedIn: true,
              })
            : null,
      });
    }
  }

  private readonly fetchImpl: typeof fetch;

  // ── Vehicle resolution ─────────────────────────────────────────────────────

  private async vehicleForSite(state: SiteRuntimeState): Promise<VehicleState | null> {
    if (state.simVehicle) return state.simVehicle.state();
    if (!this.client) return null;
    try {
      if (!state.vehicleId) {
        const vehicles = await this.client.listVehicles(state.site.enode.userId);
        if (vehicles.length === 0) {
          this.log.warn({ site: state.site.name }, 'no vehicles linked for Enode user yet');
          return null;
        }
        state.vehicleId = vehicles[0]!.id;
        this.log.info({ site: state.site.name, vehicleId: state.vehicleId }, 'discovered vehicle');
      }
      const vehicle = await this.client.getVehicle(state.vehicleId);
      return vehicleStateFromEnode(vehicle, state.site.ev.assumedBatteryCapacityKwh);
    } catch (err) {
      this.log.warn({ site: state.site.name, err: String(err) }, 'failed to fetch vehicle state');
      return null;
    }
  }

  // ── Cycles ─────────────────────────────────────────────────────────────────

  async replanSite(siteName: string): Promise<ChargePlan> {
    const state = this.states.get(siteName);
    if (!state) throw new Error(`unknown site: ${siteName}`);
    const vehicle = await this.vehicleForSite(state);
    const res = await planOnce({
      env: this.env,
      site: state.site,
      providers: this.providers,
      priceProvider: this.priceProvider,
      store: this.store,
      log: this.log,
      clock: this.clock,
      fetchImpl: this.fetchImpl,
      vehicle,
    });
    state.lastPlan = res.plan;
    state.lastPlanId = res.planId;
    state.lastPlanAt = this.clock();

    if (this.env.EXECUTION_MODE === 'schedule' && this.client && state.vehicleId) {
      try {
        await syncSchedule(res.plan, state.site, state.vehicleId, {
          client: this.client,
          store: this.store,
          log: this.log,
          clock: this.clock,
        });
      } catch (err) {
        this.log.error({ site: siteName, err: String(err) }, 'schedule sync failed');
      }
    }
    return res.plan;
  }

  /** Aggregated expected-PV signal for a configured site (persisted for backtest). */
  async forecastSite(siteName: string, horizonHours?: number): Promise<ForecastPayload> {
    const state = this.states.get(siteName);
    if (!state) throw new Error(`unknown site: ${siteName}`);
    const hours = horizonHours ?? this.env.HORIZON_HOURS;
    const result = await computeForecast({
      env: this.env,
      site: state.site,
      providers: this.providers,
      store: this.store,
      log: this.log,
      clock: this.clock,
      fetchImpl: this.fetchImpl,
      horizonHours: hours,
    });
    return serializeForecast(state.site, hours, this.clock(), result);
  }

  /** Aggregated expected-PV signal for an arbitrary location (not persisted). */
  async forecastAdhoc(site: SiteConfig, horizonHours?: number): Promise<ForecastPayload> {
    const hours = horizonHours ?? this.env.HORIZON_HOURS;
    const result = await computeForecast({
      env: this.env,
      site,
      providers: this.providers,
      store: this.store,
      log: this.log,
      clock: this.clock,
      fetchImpl: this.fetchImpl,
      horizonHours: hours,
      persist: false,
    });
    return serializeForecast(site, hours, this.clock(), result);
  }

  async reconcileSite(siteName: string): Promise<void> {
    if (this.env.EXECUTION_MODE !== 'direct' || !this.client) return;
    const state = this.states.get(siteName);
    if (!state?.lastPlan || state.lastPlanId === null) return;
    const vehicle = await this.vehicleForSite(state);
    if (!vehicle) return;
    const result = await reconcileOnce(state.lastPlanId, state.lastPlan, vehicle, {
      client: this.client,
      store: this.store,
      log: this.log,
      clock: this.clock,
      sleep,
      site: state.site,
    });
    state.lastReconcile = `${result.action}: ${result.reason}`;
    this.log.info({ site: siteName, ...result }, 'reconcile cycle done');
  }

  /** Enode webhook events → immediate re-plan on plug-in state changes. */
  handleEnodeEvents(events: Array<Record<string, unknown>>): void {
    for (const ev of events) {
      const eventType = String(ev['event'] ?? '');
      if (eventType !== 'user:vehicle:updated') continue;
      const user = (ev['user'] as { id?: string } | undefined)?.id;
      for (const state of this.states.values()) {
        if (user && state.site.enode.userId !== user) continue;
        this.log.info({ site: state.site.name, eventType }, 'webhook: vehicle updated → re-plan');
        void this.replanSite(state.site.name).catch((err) =>
          this.log.error({ err: String(err) }, 'webhook-triggered re-plan failed'),
        );
      }
    }
  }

  // ── Status ─────────────────────────────────────────────────────────────────

  status(): unknown {
    const sites = [...this.states.values()].map((s) => {
      const stored = s.lastPlanId !== null ? this.store.latestPlan(s.site.name) : null;
      const now = this.clock();
      const nextSlot = s.lastPlan?.slots.find((sl) => sl.end > now) ?? null;
      return {
        name: s.site.name,
        forecastLocation: s.site.forecastLocation,
        panelLocationConfigured: Boolean(s.site.panelLocation),
        vehicleId: s.vehicleId,
        lastPlanAt: s.lastPlanAt,
        planStatus: stored?.status ?? null,
        needKwh: s.lastPlan?.needKwh ?? null,
        deferred: s.lastPlan?.deferred ?? null,
        meetsDeadline: s.lastPlan?.meetsDeadline ?? null,
        nextSlot,
        lastReconcile: s.lastReconcile,
        providerHealth: this.store.listProviderHealth(s.site.name),
        warnings: s.lastPlan?.warnings ?? [],
      };
    });
    return {
      mode: this.env.EXECUTION_MODE,
      dryRun: this.env.DRY_RUN,
      enodeEnvironment: this.env.ENODE_ENVIRONMENT,
      enodeConfigured: this.client !== null,
      deviceFlags: this.store.listDeviceFlags(),
      sites,
    };
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  async start(): Promise<void> {
    this.server = buildServer({
      env: this.env,
      store: this.store,
      sites: [...this.states.values()].map((s) => s.site),
      getStatus: () => this.status(),
      replan: (siteName) => this.replanSite(siteName),
      forecast: (siteName, horizonHours) => this.forecastSite(siteName, horizonHours),
      forecastAdhoc: (site, horizonHours) => this.forecastAdhoc(site, horizonHours),
      onEnodeEvents: (events) => this.handleEnodeEvents(events),
    });
    await this.server.listen({ host: this.env.HOST, port: this.env.PORT });
    this.log.info(
      { host: this.env.HOST, port: this.env.PORT, mode: this.env.EXECUTION_MODE, dryRun: this.env.DRY_RUN },
      'solar-charge-relay listening',
    );

    for (const name of this.states.keys()) {
      await this.replanSite(name).catch((err) =>
        this.log.error({ site: name, err: String(err) }, 'initial re-plan failed'),
      );
    }

    const replanMs = Math.max(1, this.env.REPLAN_INTERVAL_MINUTES) * 60_000;
    const reconcileMs = Math.max(1, this.env.RECONCILE_INTERVAL_MINUTES) * 60_000;
    this.timers.push(
      setInterval(() => {
        for (const name of this.states.keys()) {
          void this.replanSite(name).catch((err) =>
            this.log.error({ site: name, err: String(err) }, 're-plan failed'),
          );
        }
      }, replanMs),
    );
    this.timers.push(
      setInterval(() => {
        for (const name of this.states.keys()) {
          void this.reconcileSite(name).catch((err) =>
            this.log.error({ site: name, err: String(err) }, 'reconcile failed'),
          );
        }
      }, reconcileMs),
    );
    for (const t of this.timers) t.unref();
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.server) await this.server.close();
    this.store.close();
  }
}
