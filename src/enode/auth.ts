import { SingleFlight } from '../util/singleFlight.js';
import { type Clock, systemClock } from '../util/clock.js';

/**
 * OAuth2 client_credentials token cache for Enode.
 * The token (expires_in ≈ 3599 s) is cached and reused until shortly before
 * expiry; concurrent refreshes are collapsed into one request (no stampede).
 */
export interface TokenManagerOptions {
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  fetchImpl?: typeof fetch;
  clock?: Clock;
  /** Seconds before nominal expiry at which a refresh is triggered. */
  refreshMarginSec?: number;
}

interface CachedToken {
  accessToken: string;
  expiresAtMs: number;
}

export class TokenManager {
  private cached: CachedToken | null = null;
  private readonly flight = new SingleFlight<CachedToken>();
  private readonly fetchImpl: typeof fetch;
  private readonly clock: Clock;
  private readonly marginMs: number;

  constructor(private readonly opts: TokenManagerOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.clock = opts.clock ?? systemClock;
    this.marginMs = (opts.refreshMarginSec ?? 60) * 1000;
  }

  async getToken(): Promise<string> {
    const now = this.clock();
    if (this.cached && now < this.cached.expiresAtMs - this.marginMs) {
      return this.cached.accessToken;
    }
    const fresh = await this.flight.run(async () => {
      // Re-check inside the flight: a concurrent caller may have refreshed.
      const n = this.clock();
      if (this.cached && n < this.cached.expiresAtMs - this.marginMs) return this.cached;

      const basic = Buffer.from(`${this.opts.clientId}:${this.opts.clientSecret}`).toString('base64');
      const res = await this.fetchImpl(this.opts.tokenUrl, {
        method: 'POST',
        headers: {
          authorization: `Basic ${basic}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: 'grant_type=client_credentials',
      });
      if (!res.ok) throw new Error(`Enode token endpoint returned HTTP ${res.status}`);
      const body = (await res.json()) as { access_token?: string; expires_in?: number };
      if (!body.access_token) throw new Error('Enode token endpoint returned no access_token');
      const token: CachedToken = {
        accessToken: body.access_token,
        expiresAtMs: this.clock() + (body.expires_in ?? 3599) * 1000,
      };
      this.cached = token;
      return token;
    });
    return fresh.accessToken;
  }

  invalidate(): void {
    this.cached = null;
  }
}
