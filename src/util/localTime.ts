/** Timezone helpers built on Intl (no external tz library needed). */

const dtfCache = new Map<string, Intl.DateTimeFormat>();

function dtf(tz: string): Intl.DateTimeFormat {
  let f = dtfCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    dtfCache.set(tz, f);
  }
  return f;
}

export interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export function wallClockAt(tz: string, epochMs: number): WallClock {
  const parts = dtf(tz).formatToParts(epochMs);
  const get = (t: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === t)?.value ?? '0');
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour') % 24,
    minute: get('minute'),
    second: get('second'),
  };
}

export function localHourOfDay(tz: string, epochMs: number): number {
  return wallClockAt(tz, epochMs).hour;
}

export function localHHMM(tz: string, epochMs: number): string {
  const w = wallClockAt(tz, epochMs);
  return `${String(w.hour).padStart(2, '0')}:${String(w.minute).padStart(2, '0')}`;
}

/** Offset of tz from UTC in ms at the given instant (CEST → +7 200 000). */
export function tzOffsetMs(tz: string, epochMs: number): number {
  const w = wallClockAt(tz, epochMs);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return asUtc - Math.floor(epochMs / 1000) * 1000;
}

/** Epoch ms of a wall-clock time in tz (two-pass DST resolution). */
export function zonedTimeToEpoch(tz: string, w: WallClock): number {
  const guess = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  const off1 = tzOffsetMs(tz, guess);
  const off2 = tzOffsetMs(tz, guess - off1);
  return guess - off2;
}

/** Next instant strictly after fromMs whose wall clock in tz reads `HH:MM`. */
export function nextLocalTime(tz: string, hhmm: string, fromMs: number): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
  if (!m) throw new Error(`invalid HH:MM time: ${hhmm}`);
  const target = `${m[1]!.padStart(2, '0')}:${m[2]!}`;
  // Minute-by-minute scan: DST-proof and cheap (≤ 49 h × 60 iterations).
  const start = Math.floor(fromMs / 60_000) * 60_000 + 60_000;
  for (let t = start; t <= fromMs + 49 * 3_600_000; t += 60_000) {
    if (localHHMM(tz, t) === target) return t;
  }
  throw new Error(`could not resolve next ${hhmm} in ${tz}`);
}
