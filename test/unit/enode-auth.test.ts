import { describe, expect, it } from 'vitest';
import { TokenManager } from '../../src/enode/auth.js';
import { jsonResponse } from '../helpers.js';

describe('Enode token cache (required test 9)', () => {
  function setup() {
    let now = 1_000_000;
    let calls = 0;
    let lastAuthHeader = '';
    const fetchImpl = (async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      calls++;
      lastAuthHeader = String((init?.headers as Record<string, string>)?.['authorization'] ?? '');
      return jsonResponse({ access_token: `tok-${calls}`, expires_in: 3599 });
    }) as typeof fetch;
    const tm = new TokenManager({
      tokenUrl: 'https://oauth.sandbox.enode.io/oauth2/token',
      clientId: 'client-id',
      clientSecret: 'client-secret',
      fetchImpl,
      clock: () => now,
    });
    return {
      tm,
      calls: () => calls,
      authHeader: () => lastAuthHeader,
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  it('concurrent callers do not stampede the token endpoint', async () => {
    const s = setup();
    const tokens = await Promise.all(Array.from({ length: 10 }, () => s.tm.getToken()));
    expect(s.calls()).toBe(1);
    expect(new Set(tokens)).toEqual(new Set(['tok-1']));
  });

  it('reuses the token until expiry and refreshes exactly once after', async () => {
    const s = setup();
    await s.tm.getToken();
    expect(s.calls()).toBe(1);

    s.advance(3_000_000); // 3000 s < 3599 − 60 margin → still valid
    expect(await s.tm.getToken()).toBe('tok-1');
    expect(s.calls()).toBe(1);

    s.advance(600_000); // 3600 s total → past the refresh margin
    expect(await s.tm.getToken()).toBe('tok-2');
    expect(s.calls()).toBe(2);

    expect(await s.tm.getToken()).toBe('tok-2'); // and cached again
    expect(s.calls()).toBe(2);
  });

  it('authenticates with HTTP basic client credentials', async () => {
    const s = setup();
    await s.tm.getToken();
    const expected = `Basic ${Buffer.from('client-id:client-secret').toString('base64')}`;
    expect(s.authHeader()).toBe(expected);
  });
});
