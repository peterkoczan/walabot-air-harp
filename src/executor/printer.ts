import type { ChargePlan } from '../types.js';
import { localHHMM, wallClockAt } from '../util/localTime.js';

/** Human-readable plan table: slot, energy source, kW, cumulative kWh, confidence. */
export function renderPlanTable(plan: ChargePlan, tz: string): string {
  const fmtDT = (ms: number) => {
    const w = wallClockAt(tz, ms);
    return `${String(w.month).padStart(2, '0')}-${String(w.day).padStart(2, '0')} ${localHHMM(tz, ms)}`;
  };
  const lines: string[] = [];
  lines.push(`Charge plan for site "${plan.site}"`);
  lines.push(`  need: ${plan.needKwh} kWh (SoC ${plan.currentSocPct}% → ${plan.targetSocPct}%)`);
  lines.push(
    `  ready by: ${fmtDT(plan.readyBy)} ${tz} — deadline ${plan.meetsDeadline ? 'met' : 'AT RISK'}` +
      (plan.deferred ? '  [DEFERRED: vehicle unplugged]' : ''),
  );
  for (const w of plan.warnings) lines.push(`  ! ${w}`);
  if (plan.slots.length === 0) {
    lines.push('  (no charging slots — nothing to do)');
    return lines.join('\n');
  }
  const header = ['slot (local)', 'source', 'kW', 'cum kWh', 'conf'];
  const rows = plan.slots.map((s) => [
    `${fmtDT(s.start)}–${localHHMM(tz, s.end)}`,
    s.source,
    s.kw.toFixed(2),
    s.cumulativeKwh.toFixed(2),
    `${Math.round(s.confidence * 100)}%`,
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const fmtRow = (r: string[]) => '  ' + r.map((c, i) => c.padEnd(widths[i]!)).join('  ');
  lines.push(fmtRow(header));
  lines.push('  ' + widths.map((w) => '-'.repeat(w)).join('--'));
  for (const r of rows) lines.push(fmtRow(r));
  return lines.join('\n');
}
