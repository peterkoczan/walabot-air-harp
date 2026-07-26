import type { EnsembleSlot, Slot } from '../types.js';

export interface EnsembleOptions {
  /** Per-source weight multipliers (from backtest skill scores); default 1. */
  weights?: Record<string, number>;
  /** (max−min)/mean threshold above which slot confidence is halved. */
  disagreementRatio: number;
}

export interface EnsembleResult {
  slots: EnsembleSlot[];
  warnings: string[];
}

/**
 * Merge N provider series into one expected-PV series per slot:
 * weighted mean (weight = skillWeight × providerConfidence) plus spread.
 * When providers disagree beyond `disagreementRatio`, slot confidence is
 * halved and a warning is recorded.
 */
export function buildEnsemble(
  series: Slot[],
  grid: Array<{ start: number; end: number }>,
  opts: EnsembleOptions,
): EnsembleResult {
  const bySlot = new Map<number, Slot[]>();
  for (const s of series) {
    if (s.confidence <= 0) continue;
    const arr = bySlot.get(s.start);
    if (arr) arr.push(s);
    else bySlot.set(s.start, [s]);
  }

  const warnings: string[] = [];
  let disagreementSlots = 0;

  const slots: EnsembleSlot[] = grid.map((g) => {
    const contributions = (bySlot.get(g.start) ?? []).filter((s) => s.end === g.end);
    if (contributions.length === 0) {
      return { start: g.start, end: g.end, expectedPvKw: 0, confidence: 0, spreadKw: 0, sources: [] };
    }
    let wSum = 0;
    let vSum = 0;
    let cSum = 0;
    let min = Infinity;
    let max = -Infinity;
    for (const c of contributions) {
      const w = (opts.weights?.[c.source] ?? 1) * c.confidence;
      wSum += w;
      vSum += w * c.expectedPvKw;
      cSum += w * c.confidence;
      min = Math.min(min, c.expectedPvKw);
      max = Math.max(max, c.expectedPvKw);
    }
    const mean = wSum > 0 ? vSum / wSum : 0;
    let confidence = wSum > 0 ? cSum / wSum : 0;
    const spreadKw = contributions.length > 1 ? max - min : 0;
    const relSpread = spreadKw / Math.max(mean, 0.1);
    if (contributions.length > 1 && relSpread > opts.disagreementRatio) {
      confidence *= 0.5;
      disagreementSlots += 1;
    }
    return {
      start: g.start,
      end: g.end,
      expectedPvKw: mean,
      confidence,
      spreadKw,
      sources: contributions.map((c) => c.source),
    };
  });

  if (disagreementSlots > 0) {
    warnings.push(
      `provider disagreement above ratio ${opts.disagreementRatio} in ${disagreementSlots} slot(s); confidence lowered`,
    );
  }
  return { slots, warnings };
}
