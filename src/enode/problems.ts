/** RFC 7807 problem+json handling for the Enode API. */

export interface ProblemDetails {
  type?: string;
  title?: string;
  detail?: string;
  status?: number;
  [k: string]: unknown;
}

export class EnodeApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly problem?: ProblemDetails,
  ) {
    super(message);
    this.name = 'EnodeApiError';
  }
}

/**
 * The device is managed by Enode Smart Charging or a Schedule and rejects
 * manual commands. NEVER retried; the relay flags the device and either uses
 * Schedules or refuses — it must not fight Enode's control.
 */
export class ControlledEntityError extends EnodeApiError {
  constructor(message: string, status: number, problem?: ProblemDetails) {
    super(message, status, problem);
    this.name = 'ControlledEntityError';
  }
}

/** Thrown after vendor-failure retries are exhausted; the plan gets parked. */
export class ParkedError extends Error {
  constructor(
    message: string,
    readonly causeErr: unknown,
  ) {
    super(message);
    this.name = 'ParkedError';
  }
}

/** A mutation was blocked locally because the device is flagged as Enode-controlled. */
export class DeviceBlockedError extends Error {
  constructor(readonly deviceId: string) {
    super(`device ${deviceId} is flagged as Enode-controlled; manual commands are blocked`);
    this.name = 'DeviceBlockedError';
  }
}

/** A mutation was deferred by the local command pacer (not an API error). */
export class PacingDeferredError extends Error {
  constructor(
    readonly waitMs: number,
    what: string,
  ) {
    super(`${what} deferred by command pacing; retry in ${Math.ceil(waitMs / 1000)}s`);
    this.name = 'PacingDeferredError';
  }
}

export function isControlledEntityProblem(p: ProblemDetails | undefined): boolean {
  if (!p) return false;
  const hay = `${p.title ?? ''} ${p.type ?? ''}`.toLowerCase();
  return (
    hay.includes('enode controlled entity') ||
    hay.includes('enode_controlled_entity') ||
    hay.includes('enode-controlled-entity')
  );
}

/** Parse a Retry-After header (delta-seconds or HTTP-date) into ms. */
export function parseRetryAfterMs(header: string | null, nowMs: number): number | undefined {
  if (!header) return undefined;
  const secs = Number(header);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const date = Date.parse(header);
  if (Number.isFinite(date)) return Math.max(0, date - nowMs);
  return undefined;
}

export async function parseProblemBody(res: Response): Promise<ProblemDetails | undefined> {
  const ct = res.headers.get('content-type') ?? '';
  if (!ct.includes('json')) return undefined;
  try {
    const body = (await res.json()) as unknown;
    if (body && typeof body === 'object') return body as ProblemDetails;
  } catch {
    /* non-JSON body despite the content type — ignore */
  }
  return undefined;
}
