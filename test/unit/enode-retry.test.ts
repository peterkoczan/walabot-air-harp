import { afterEach, describe, expect, it, vi } from 'vitest';
import { jsonResponse, makeClient, problemResponse } from '../helpers.js';
import { ParkedError } from '../../src/enode/problems.js';

describe('Enode 429 handling (required test 10)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('honours Retry-After: 7 — retried only after ≥7 s (fake timers)', async () => {
    vi.useFakeTimers();
    const timestamps: number[] = [];
    let apiCalls = 0;
    const fetchImpl = (async () => {
      timestamps.push(Date.now());
      apiCalls++;
      if (apiCalls === 1) {
        return new Response(JSON.stringify({ title: 'Too Many Requests' }), {
          status: 429,
          headers: { 'retry-after': '7', 'content-type': 'application/problem+json' },
        });
      }
      return jsonResponse({ id: 'v1' });
    }) as typeof fetch;

    const client = makeClient({ fetchImpl });
    const pending = client.request<{ id: string }>('GET', '/vehicles/v1');

    await vi.advanceTimersByTimeAsync(6_900);
    expect(apiCalls).toBe(1); // NOT retried before Retry-After elapsed

    await vi.advanceTimersByTimeAsync(200);
    const res = await pending;
    expect(res.id).toBe('v1');
    expect(apiCalls).toBe(2);
    expect(timestamps[1]! - timestamps[0]!).toBeGreaterThanOrEqual(7_000);
  });

  it('retries 424 vendor failures with backoff, then parks', async () => {
    let apiCalls = 0;
    const fetchImpl = (async () => {
      apiCalls++;
      return problemResponse(424, { title: 'Failed Dependency', detail: 'vendor upstream error' });
    }) as typeof fetch;

    const client = makeClient({ fetchImpl, delayFor: () => 0, vendorRetries: 3 });
    await expect(client.request('GET', '/vehicles/v1')).rejects.toBeInstanceOf(ParkedError);
    expect(apiCalls).toBe(4); // initial + 3 retries
  });

  it('does not retry ordinary 4xx errors', async () => {
    let apiCalls = 0;
    const fetchImpl = (async () => {
      apiCalls++;
      return problemResponse(404, { title: 'Not Found' });
    }) as typeof fetch;
    const client = makeClient({ fetchImpl, delayFor: () => 0 });
    await expect(client.request('GET', '/vehicles/nope')).rejects.toMatchObject({ status: 404 });
    expect(apiCalls).toBe(1);
  });
});
