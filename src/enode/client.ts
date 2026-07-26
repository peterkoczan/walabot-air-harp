import { withRetries } from '../util/backoff.js';
import { MinIntervalLimiter } from '../util/rateLimiter.js';
import { sleep as defaultSleep, systemClock, type Clock, type Sleep } from '../util/clock.js';
import type { Logger } from '../util/logger.js';
import type { TokenManager } from './auth.js';
import {
  ControlledEntityError,
  DeviceBlockedError,
  EnodeApiError,
  PacingDeferredError,
  ParkedError,
  isControlledEntityProblem,
  parseProblemBody,
  parseRetryAfterMs,
} from './problems.js';

/**
 * Thin typed client over the Enode REST API.
 *
 * NOTE ON TYPES: the interfaces below cover only the fields this relay uses
 * and deliberately keep an index signature. Regenerate the full types from
 * the live OpenAPI 3.1 spec with `npm run generate:enode-types` (writes
 * src/enode/generated/enode.d.ts) and treat that spec as the source of truth
 * — see docs/DECISIONS.md.
 */
export interface EnodeVehicleChargeState {
  batteryLevel?: number | null;
  batteryCapacity?: number | null;
  isPluggedIn?: boolean | null;
  isCharging?: boolean | null;
  powerDeliveryState?: string | null;
  chargeRate?: number | null;
  [k: string]: unknown;
}

export interface EnodeVehicle {
  id: string;
  userId?: string;
  chargeState?: EnodeVehicleChargeState;
  capabilities?: Record<string, unknown>;
  information?: Record<string, unknown>;
  [k: string]: unknown;
}

export type ActionState = 'PENDING' | 'CONFIRMED' | 'FAILED' | 'CANCELLED';

export interface EnodeAction {
  id: string;
  state: ActionState | string;
  targetId?: string;
  kind?: string;
  /** Set on synthetic actions produced under DRY_RUN. */
  dryRun?: boolean;
  [k: string]: unknown;
}

export interface EnodeSchedule {
  id: string;
  isEnabled?: boolean;
  dryRun?: boolean;
  [k: string]: unknown;
}

export interface EnodeInverter {
  id: string;
  productionState?: Record<string, unknown>;
  [k: string]: unknown;
}

export interface LinkSession {
  linkUrl?: string;
  url?: string;
  linkToken?: string;
  [k: string]: unknown;
}

export interface MutationIntent {
  deviceId: string | null;
  method: string;
  path: string;
  body?: unknown;
}

export interface EnodeClientOptions {
  baseUrl: string;
  tokenManager: TokenManager;
  /** Pinned version sent as `Enode-Version` when non-empty. */
  apiVersion?: string;
  log: Logger;
  fetchImpl?: typeof fetch;
  clock?: Clock;
  sleep?: Sleep;
  /** SAFETY RAIL: when true (service default) mutations are logged, not sent. */
  dryRun?: boolean;
  /** Local flag lookup: true → the device rejects manual commands (Enode-controlled). */
  isDeviceBlocked?: (deviceId: string) => boolean;
  /** Called with every intended mutation (sent or dry-run) for persistence. */
  recordIntent?: (intent: MutationIntent, dryRun: boolean) => void;
  vendorRetries?: number;
  vendorBackoffBaseMs?: number;
  vendorBackoffMaxMs?: number;
  max429Retries?: number;
  /** Injectable delay function for deterministic tests. */
  delayFor?: (attempt: number, baseMs: number, maxMs: number) => number;
  /** Min interval between charging START/STOP per device (default 60 s). */
  commandIntervalMs?: number;
  /** Min interval between charge-rate-limit changes per device (default 15 min). */
  rateLimitIntervalMs?: number;
}

/** Vendor-failure statuses that get jittered-backoff retries, then park. */
const VENDOR_FAILURE_STATUSES = new Set([424, 405, 408]);

export class EnodeClient {
  private readonly fetchImpl: typeof fetch;
  private readonly clock: Clock;
  private readonly sleepFn: Sleep;
  private readonly commandPacer: MinIntervalLimiter;
  private readonly rateLimitPacer: MinIntervalLimiter;
  private dryRunCounter = 0;

  constructor(private readonly opts: EnodeClientOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.clock = opts.clock ?? systemClock;
    this.sleepFn = opts.sleep ?? defaultSleep;
    this.commandPacer = new MinIntervalLimiter(opts.commandIntervalMs ?? 60_000, this.clock);
    // Enode pacing rule: never change charge-rate limits more than once/15 min.
    this.rateLimitPacer = new MinIntervalLimiter(opts.rateLimitIntervalMs ?? 15 * 60_000, this.clock);
  }

  get dryRun(): boolean {
    return this.opts.dryRun ?? false;
  }

  // ── HTTP core ──────────────────────────────────────────────────────────────

  async request<T>(
    method: string,
    path: string,
    init: { body?: unknown; query?: Record<string, string> } = {},
  ): Promise<T> {
    const attempt = async (): Promise<T> => {
      let res = await this.doFetch(method, path, init);
      let tries429 = 0;
      const max429 = this.opts.max429Retries ?? 3;
      while (res.status === 429 && tries429 < max429) {
        const waitMs =
          parseRetryAfterMs(res.headers.get('retry-after'), this.clock()) ??
          (this.opts.delayFor ?? ((a: number, b: number, m: number) => Math.min(m, b * 2 ** (a - 1))))(
            tries429 + 1,
            1000,
            30_000,
          );
        this.opts.log.warn({ path, waitMs }, 'Enode replied 429; honouring Retry-After');
        await this.sleepFn(waitMs);
        tries429 += 1;
        res = await this.doFetch(method, path, init);
      }
      if (res.ok) {
        if (res.status === 204) return undefined as T;
        return (await res.json()) as T;
      }
      const problem = await parseProblemBody(res);
      if (isControlledEntityProblem(problem)) {
        throw new ControlledEntityError(problem?.title ?? 'Enode Controlled Entity', res.status, problem);
      }
      throw new EnodeApiError(
        `${method} ${path} → HTTP ${res.status}${problem?.title ? ` (${problem.title})` : ''}`,
        res.status,
        problem,
      );
    };

    try {
      return await withRetries(attempt, {
        retries: this.opts.vendorRetries ?? 3,
        baseMs: this.opts.vendorBackoffBaseMs ?? 1000,
        maxMs: this.opts.vendorBackoffMaxMs ?? 30_000,
        sleep: this.sleepFn,
        delayFor: this.opts.delayFor,
        isRetryable: (err) =>
          err instanceof EnodeApiError &&
          !(err instanceof ControlledEntityError) &&
          VENDOR_FAILURE_STATUSES.has(err.status),
        onRetry: (err, attemptNo, delayMs) =>
          this.opts.log.warn(
            { err: String(err), attempt: attemptNo, delayMs },
            'Enode vendor failure; retrying with jittered backoff',
          ),
      });
    } catch (err) {
      if (
        err instanceof EnodeApiError &&
        !(err instanceof ControlledEntityError) &&
        VENDOR_FAILURE_STATUSES.has(err.status)
      ) {
        throw new ParkedError(`giving up after retries: ${err.message}`, err);
      }
      throw err;
    }
  }

  private async doFetch(
    method: string,
    path: string,
    init: { body?: unknown; query?: Record<string, string> },
  ): Promise<Response> {
    const url = new URL(path, this.opts.baseUrl);
    for (const [k, v] of Object.entries(init.query ?? {})) url.searchParams.set(k, v);
    const headers: Record<string, string> = {
      authorization: `Bearer ${await this.opts.tokenManager.getToken()}`,
      accept: 'application/json',
    };
    if (this.opts.apiVersion) headers['enode-version'] = this.opts.apiVersion;
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    return this.fetchImpl(url, {
      method,
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
  }

  // ── Mutation guard (DRY_RUN + controlled-entity flags + pacing) ────────────

  private async mutate<T>(
    deviceId: string | null,
    method: string,
    path: string,
    body: unknown,
    opts: { pacer?: MinIntervalLimiter; pacerLabel?: string; synthetic: () => T } = {
      synthetic: () => ({}) as T,
    },
  ): Promise<T> {
    if (deviceId && this.opts.isDeviceBlocked?.(deviceId)) {
      throw new DeviceBlockedError(deviceId);
    }
    if (deviceId && opts.pacer) {
      const waitMs = opts.pacer.tryAcquire(`${opts.pacerLabel ?? method}:${deviceId}`);
      if (waitMs > 0) throw new PacingDeferredError(waitMs, `${method} ${path}`);
    }
    this.opts.recordIntent?.({ deviceId, method, path, body }, this.dryRun);
    if (this.dryRun) {
      this.opts.log.info({ method, path, body, deviceId }, 'DRY_RUN: mutation logged, not sent');
      return opts.synthetic();
    }
    return this.request<T>(method, path, { body });
  }

  // ── Resources ──────────────────────────────────────────────────────────────

  async listVehicles(userId: string): Promise<EnodeVehicle[]> {
    const res = await this.request<{ data?: EnodeVehicle[] } | EnodeVehicle[]>(
      'GET',
      `/users/${encodeURIComponent(userId)}/vehicles`,
    );
    return Array.isArray(res) ? res : (res.data ?? []);
  }

  async getVehicle(vehicleId: string): Promise<EnodeVehicle> {
    return this.request('GET', `/vehicles/${encodeURIComponent(vehicleId)}`);
  }

  /**
   * POST /vehicles/{id}/charging with action START|STOP. Paced per device
   * (min 60 s between commands); `bypassPacing` is reserved for the single
   * verified-FAILED retry so it is not deferred to the next cycle.
   */
  async chargingAction(
    vehicleId: string,
    action: 'START' | 'STOP',
    opts: { bypassPacing?: boolean } = {},
  ): Promise<EnodeAction> {
    return this.mutate<EnodeAction>(
      vehicleId,
      'POST',
      `/vehicles/${encodeURIComponent(vehicleId)}/charging`,
      { action },
      {
        pacer: opts.bypassPacing ? undefined : this.commandPacer,
        pacerLabel: 'charging',
        synthetic: () => ({
          id: `dry-run-action-${++this.dryRunCounter}`,
          state: 'CONFIRMED',
          targetId: vehicleId,
          kind: `charging:${action}`,
          dryRun: true,
        }),
      },
    );
  }

  /**
   * Poll a charging action to its final state. Exact path assumed from docs
   * (`GET /vehicles/actions/{actionId}`) — verify against the generated spec
   * types; see docs/DECISIONS.md.
   */
  async getVehicleAction(actionId: string): Promise<EnodeAction> {
    return this.request('GET', `/vehicles/actions/${encodeURIComponent(actionId)}`);
  }

  async createSchedule(payload: unknown): Promise<EnodeSchedule> {
    return this.mutate<EnodeSchedule>(null, 'POST', '/schedules', payload, {
      synthetic: () => ({ id: `dry-run-schedule-${++this.dryRunCounter}`, dryRun: true }),
    });
  }

  async updateSchedule(scheduleId: string, payload: unknown): Promise<EnodeSchedule> {
    return this.mutate<EnodeSchedule>(
      null,
      'PUT',
      `/schedules/${encodeURIComponent(scheduleId)}`,
      payload,
      { synthetic: () => ({ id: scheduleId, dryRun: true }) },
    );
  }

  async getSchedule(scheduleId: string): Promise<EnodeSchedule> {
    return this.request('GET', `/schedules/${encodeURIComponent(scheduleId)}`);
  }

  async deleteSchedule(scheduleId: string): Promise<void> {
    await this.mutate<void>(null, 'DELETE', `/schedules/${encodeURIComponent(scheduleId)}`, undefined, {
      synthetic: () => undefined,
    });
  }

  async listInverters(userId: string): Promise<EnodeInverter[]> {
    const res = await this.request<{ data?: EnodeInverter[] } | EnodeInverter[]>(
      'GET',
      `/users/${encodeURIComponent(userId)}/inverters`,
    );
    return Array.isArray(res) ? res : (res.data ?? []);
  }

  async getInverterStatistics(
    inverterId: string,
    query: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    return this.request('GET', `/inverters/${encodeURIComponent(inverterId)}/statistics`, { query });
  }

  /** Expedited refresh of vendor data for a vehicle. */
  async refreshHint(vehicleId: string): Promise<void> {
    await this.mutate<void>(
      vehicleId,
      'POST',
      `/vehicles/${encodeURIComponent(vehicleId)}/refresh-hint`,
      undefined,
      { synthetic: () => undefined },
    );
  }

  /**
   * Create a Link session for onboarding a user's vendor account.
   * Not treated as a device mutation (no DRY_RUN block): it only opens the
   * hosted Link UI flow and touches no device.
   */
  async createLinkSession(userId: string, body: Record<string, unknown> = {}): Promise<LinkSession> {
    return this.request('POST', `/users/${encodeURIComponent(userId)}/link`, { body });
  }
}
