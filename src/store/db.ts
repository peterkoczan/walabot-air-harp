import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ChargePlan, Slot } from '../types.js';

export interface StoredPlan {
  id: number;
  site: string;
  status: string;
  createdAt: number;
  plan: ChargePlan;
}

export interface ActionRecord {
  planId: number | null;
  deviceId: string | null;
  enodeActionId: string | null;
  kind: string;
  state: string;
  dryRun: boolean;
  detail?: unknown;
}

export interface DeviceFlag {
  deviceId: string;
  flag: string;
  reason: string;
  createdAt: number;
}

export interface ProviderHealthRow {
  provider: string;
  lastFetchAt: number;
  lastError: string | null;
}

export interface AccuracyRow {
  provider: string;
  mae: number;
  n: number;
}

/** SQLite persistence: forecasts, plans, actions, flags, provider skill. */
export class Store {
  private readonly db: Database.Database;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS forecasts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        site TEXT NOT NULL,
        provider TEXT NOT NULL,
        slot_start INTEGER NOT NULL,
        slot_end INTEGER NOT NULL,
        pv_kw REAL NOT NULL,
        confidence REAL NOT NULL,
        fetched_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_forecasts_site_slot ON forecasts(site, provider, slot_start);
      CREATE TABLE IF NOT EXISTS plans (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        site TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_plans_site ON plans(site, created_at DESC);
      CREATE TABLE IF NOT EXISTS actions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        plan_id INTEGER,
        device_id TEXT,
        enode_action_id TEXT,
        kind TEXT NOT NULL,
        state TEXT NOT NULL,
        dry_run INTEGER NOT NULL DEFAULT 0,
        detail TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_actions_enode_id ON actions(enode_action_id);
      CREATE TABLE IF NOT EXISTS device_flags (
        device_id TEXT PRIMARY KEY,
        flag TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS provider_skill (
        site TEXT NOT NULL,
        provider TEXT NOT NULL,
        mae REAL NOT NULL,
        weight REAL NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (site, provider)
      );
      CREATE TABLE IF NOT EXISTS schedules (
        site TEXT NOT NULL,
        device_id TEXT NOT NULL,
        enode_schedule_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (site, device_id)
      );
      CREATE TABLE IF NOT EXISTS inverter_actuals (
        site TEXT NOT NULL,
        ts INTEGER NOT NULL,
        ac_kw REAL NOT NULL,
        PRIMARY KEY (site, ts)
      );
      CREATE TABLE IF NOT EXISTS provider_health (
        site TEXT NOT NULL,
        provider TEXT NOT NULL,
        last_fetch_at INTEGER NOT NULL,
        last_error TEXT,
        PRIMARY KEY (site, provider)
      );
    `);
  }

  // ── Forecasts ──────────────────────────────────────────────────────────────

  saveForecastSeries(site: string, slots: Slot[], fetchedAt: number): void {
    const ins = this.db.prepare(
      `INSERT INTO forecasts (site, provider, slot_start, slot_end, pv_kw, confidence, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const tx = this.db.transaction((rows: Slot[]) => {
      for (const s of rows) {
        if (s.confidence <= 0) continue;
        ins.run(site, s.source, s.start, s.end, s.expectedPvKw, s.confidence, fetchedAt);
      }
    });
    tx(slots);
  }

  // ── Plans ──────────────────────────────────────────────────────────────────

  savePlan(plan: ChargePlan): number {
    const res = this.db
      .prepare(`INSERT INTO plans (site, created_at, status, json) VALUES (?, ?, 'active', ?)`)
      .run(plan.site, plan.createdAt, JSON.stringify(plan));
    return Number(res.lastInsertRowid);
  }

  updatePlanStatus(planId: number, status: string): void {
    this.db.prepare(`UPDATE plans SET status = ? WHERE id = ?`).run(status, planId);
  }

  latestPlan(site: string): StoredPlan | null {
    const row = this.db
      .prepare(
        `SELECT id, site, status, created_at, json FROM plans WHERE site = ? ORDER BY created_at DESC, id DESC LIMIT 1`,
      )
      .get(site) as { id: number; site: string; status: string; created_at: number; json: string } | undefined;
    if (!row) return null;
    return {
      id: row.id,
      site: row.site,
      status: row.status,
      createdAt: row.created_at,
      plan: JSON.parse(row.json) as ChargePlan,
    };
  }

  // ── Actions ────────────────────────────────────────────────────────────────

  recordAction(rec: ActionRecord, nowMs: number): number {
    const res = this.db
      .prepare(
        `INSERT INTO actions (plan_id, device_id, enode_action_id, kind, state, dry_run, detail, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rec.planId,
        rec.deviceId,
        rec.enodeActionId,
        rec.kind,
        rec.state,
        rec.dryRun ? 1 : 0,
        rec.detail === undefined ? null : JSON.stringify(rec.detail),
        nowMs,
        nowMs,
      );
    return Number(res.lastInsertRowid);
  }

  updateActionState(enodeActionId: string, state: string, nowMs: number): void {
    this.db
      .prepare(`UPDATE actions SET state = ?, updated_at = ? WHERE enode_action_id = ?`)
      .run(state, nowMs, enodeActionId);
  }

  listActions(limit = 50): Array<Record<string, unknown>> {
    return this.db
      .prepare(`SELECT * FROM actions ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;
  }

  // ── Device flags (Enode Controlled Entity etc.) ────────────────────────────

  flagDevice(deviceId: string, flag: string, reason: string, nowMs: number): void {
    this.db
      .prepare(
        `INSERT INTO device_flags (device_id, flag, reason, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(device_id) DO UPDATE SET flag = excluded.flag, reason = excluded.reason`,
      )
      .run(deviceId, flag, reason, nowMs);
  }

  unflagDevice(deviceId: string): void {
    this.db.prepare(`DELETE FROM device_flags WHERE device_id = ?`).run(deviceId);
  }

  isDeviceFlagged(deviceId: string): boolean {
    return (
      this.db.prepare(`SELECT 1 FROM device_flags WHERE device_id = ?`).get(deviceId) !== undefined
    );
  }

  listDeviceFlags(): DeviceFlag[] {
    return (
      this.db.prepare(`SELECT device_id, flag, reason, created_at FROM device_flags`).all() as Array<{
        device_id: string;
        flag: string;
        reason: string;
        created_at: number;
      }>
    ).map((r) => ({ deviceId: r.device_id, flag: r.flag, reason: r.reason, createdAt: r.created_at }));
  }

  // ── Schedules ──────────────────────────────────────────────────────────────

  upsertSchedule(site: string, deviceId: string, scheduleId: string, payload: unknown, nowMs: number): void {
    this.db
      .prepare(
        `INSERT INTO schedules (site, device_id, enode_schedule_id, payload, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(site, device_id) DO UPDATE SET enode_schedule_id = excluded.enode_schedule_id,
           payload = excluded.payload, updated_at = excluded.updated_at`,
      )
      .run(site, deviceId, scheduleId, JSON.stringify(payload), nowMs);
  }

  getScheduleId(site: string, deviceId: string): string | null {
    const row = this.db
      .prepare(`SELECT enode_schedule_id FROM schedules WHERE site = ? AND device_id = ?`)
      .get(site, deviceId) as { enode_schedule_id: string } | undefined;
    return row?.enode_schedule_id ?? null;
  }

  clearSchedule(site: string, deviceId: string): void {
    this.db.prepare(`DELETE FROM schedules WHERE site = ? AND device_id = ?`).run(site, deviceId);
  }

  // ── Inverter actuals + provider skill (backtest) ───────────────────────────

  saveInverterActual(site: string, ts: number, acKw: number): void {
    this.db
      .prepare(
        `INSERT INTO inverter_actuals (site, ts, ac_kw) VALUES (?, ?, ?)
         ON CONFLICT(site, ts) DO UPDATE SET ac_kw = excluded.ac_kw`,
      )
      .run(site, ts, acKw);
  }

  upsertSkill(site: string, provider: string, mae: number, weight: number, nowMs: number): void {
    this.db
      .prepare(
        `INSERT INTO provider_skill (site, provider, mae, weight, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(site, provider) DO UPDATE SET mae = excluded.mae, weight = excluded.weight,
           updated_at = excluded.updated_at`,
      )
      .run(site, provider, mae, weight, nowMs);
  }

  getSkillWeights(site: string): Record<string, number> {
    const rows = this.db
      .prepare(`SELECT provider, weight FROM provider_skill WHERE site = ?`)
      .all(site) as Array<{ provider: string; weight: number }>;
    const out: Record<string, number> = {};
    for (const r of rows) out[r.provider] = r.weight;
    return out;
  }

  /** Mean forecast PV (across providers) for slots inside a time window. */
  forecastMeanForWindow(site: string, fromMs: number, toMs: number): number | null {
    const row = this.db
      .prepare(
        `SELECT AVG(pv_kw) AS mean FROM forecasts WHERE site = ? AND slot_start >= ? AND slot_end <= ?`,
      )
      .get(site, fromMs, toMs) as { mean: number | null } | undefined;
    return row?.mean ?? null;
  }

  /** Forecast vs. actual per provider (mean absolute error) since a timestamp. */
  forecastAccuracy(site: string, sinceMs: number): AccuracyRow[] {
    return this.db
      .prepare(
        `SELECT f.provider AS provider, AVG(ABS(f.pv_kw - a.ac_kw)) AS mae, COUNT(*) AS n
         FROM forecasts f
         JOIN inverter_actuals a
           ON a.site = f.site AND a.ts >= f.slot_start AND a.ts < f.slot_end
         WHERE f.site = ? AND f.slot_start >= ?
         GROUP BY f.provider`,
      )
      .all(site, sinceMs) as AccuracyRow[];
  }

  // ── Provider health ────────────────────────────────────────────────────────

  recordProviderHealth(site: string, provider: string, at: number, error: string | null): void {
    this.db
      .prepare(
        `INSERT INTO provider_health (site, provider, last_fetch_at, last_error) VALUES (?, ?, ?, ?)
         ON CONFLICT(site, provider) DO UPDATE SET last_fetch_at = excluded.last_fetch_at,
           last_error = excluded.last_error`,
      )
      .run(site, provider, at, error);
  }

  listProviderHealth(site: string): ProviderHealthRow[] {
    return (
      this.db
        .prepare(`SELECT provider, last_fetch_at, last_error FROM provider_health WHERE site = ?`)
        .all(site) as Array<{ provider: string; last_fetch_at: number; last_error: string | null }>
    ).map((r) => ({ provider: r.provider, lastFetchAt: r.last_fetch_at, lastError: r.last_error }));
  }

  close(): void {
    this.db.close();
  }
}
