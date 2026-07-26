import { type Clock, systemClock } from './clock.js';

/** Enforces a minimum interval between events per key (e.g. per device). */
export class MinIntervalLimiter {
  private readonly last = new Map<string, number>();

  constructor(
    private readonly intervalMs: number,
    private readonly clock: Clock = systemClock,
  ) {}

  /** Returns 0 when allowed (and records the event), otherwise ms left to wait. */
  tryAcquire(key: string): number {
    const now = this.clock();
    const prev = this.last.get(key);
    if (prev !== undefined && now - prev < this.intervalMs) {
      return this.intervalMs - (now - prev);
    }
    this.last.set(key, now);
    return 0;
  }
}

/** Continuous-refill token bucket sized per hour (e.g. Forecast.Solar ~12 req/h). */
export class HourlyTokenBucket {
  private tokens: number;
  private lastRefill: number;

  constructor(
    private readonly perHour: number,
    private readonly clock: Clock = systemClock,
  ) {
    this.tokens = perHour;
    this.lastRefill = clock();
  }

  tryTake(): boolean {
    const now = this.clock();
    const elapsed = Math.max(0, now - this.lastRefill);
    this.tokens = Math.min(this.perHour, this.tokens + (elapsed / 3_600_000) * this.perHour);
    this.lastRefill = now;
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }
}
