import { round3 } from '../types.js';
import type { Store } from '../store/db.js';

export interface BacktestRow {
  provider: string;
  mae: number;
  n: number;
  weight: number;
}

/**
 * Compare persisted provider forecasts against actual inverter production and
 * derive ensemble weights by simple inverse-MAE (normalised to max 1.0).
 * Weights are persisted per (site, provider) and picked up by the next plan.
 */
export function runBacktest(store: Store, siteName: string, sinceMs: number, nowMs: number): BacktestRow[] {
  const rows = store.forecastAccuracy(siteName, sinceMs);
  if (rows.length === 0) return [];
  const eps = 0.05; // kW; avoids divide-by-zero and over-rewarding tiny samples
  const raw = rows.map((r) => ({ ...r, weight: 1 / (r.mae + eps) }));
  const maxW = Math.max(...raw.map((r) => r.weight));
  return raw.map((r) => {
    const weight = round3(r.weight / maxW);
    store.upsertSkill(siteName, r.provider, round3(r.mae), weight, nowMs);
    return { provider: r.provider, mae: round3(r.mae), n: r.n, weight };
  });
}

export function renderBacktestTable(site: string, rows: BacktestRow[]): string {
  if (rows.length === 0) {
    return `No forecast/actual overlap for site "${site}" yet — run the relay long enough to collect inverter statistics.`;
  }
  const header = ['provider', 'MAE kW', 'samples', 'weight'];
  const data = rows.map((r) => [r.provider, r.mae.toFixed(3), String(r.n), r.weight.toFixed(3)]);
  const widths = header.map((h, i) => Math.max(h.length, ...data.map((d) => d[i]!.length)));
  const fmt = (r: string[]) => '  ' + r.map((c, i) => c.padEnd(widths[i]!)).join('  ');
  return [`Backtest for site "${site}"`, fmt(header), ...data.map(fmt)].join('\n');
}
