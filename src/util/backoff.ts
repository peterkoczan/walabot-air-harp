import { type Sleep, sleep as defaultSleep } from './clock.js';

export interface RetryOptions {
  /** Number of retries after the first attempt. */
  retries: number;
  baseMs: number;
  maxMs: number;
  /** Returns the delay for attempt n (1-based). Injectable for deterministic tests. */
  delayFor?: (attempt: number, baseMs: number, maxMs: number) => number;
  sleep?: Sleep;
  isRetryable: (err: unknown) => boolean;
  onRetry?: (err: unknown, attempt: number, delayMs: number) => void;
}

/** "Equal jitter" exponential backoff: cap/2 + U(0, cap/2). */
export function jitteredExponential(
  attempt: number,
  baseMs: number,
  maxMs: number,
  random: () => number = Math.random,
): number {
  const cap = Math.min(maxMs, baseMs * 2 ** (attempt - 1));
  return Math.round(cap / 2 + random() * (cap / 2));
}

export async function withRetries<T>(fn: () => Promise<T>, opts: RetryOptions): Promise<T> {
  const s = opts.sleep ?? defaultSleep;
  const delayFor = opts.delayFor ?? ((a, b, m) => jitteredExponential(a, b, m));
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      attempt += 1;
      if (attempt > opts.retries || !opts.isRetryable(err)) throw err;
      const delay = delayFor(attempt, opts.baseMs, opts.maxMs);
      opts.onRetry?.(err, attempt, delay);
      await s(delay);
    }
  }
}
