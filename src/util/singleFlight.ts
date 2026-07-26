/** Deduplicates concurrent async calls: while one run is in flight, callers share it. */
export class SingleFlight<T> {
  private inflight: Promise<T> | null = null;

  run(fn: () => Promise<T>): Promise<T> {
    if (!this.inflight) {
      this.inflight = fn().finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }
}
