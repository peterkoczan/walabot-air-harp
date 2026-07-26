import Fastify, { type FastifyInstance } from 'fastify';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { ZodError } from 'zod';
import type { AppEnv } from '../config/env.js';
import { adhocSite, type SiteConfig } from '../config/sites.js';
import type { Store } from '../store/db.js';
import type { ChargePlan } from '../types.js';
import type { ForecastPayload } from '../executor/planner.js';

export interface ServerDeps {
  env: AppEnv;
  store: Store;
  sites: SiteConfig[];
  getStatus: () => unknown;
  replan: (siteName: string) => Promise<ChargePlan>;
  /** Aggregated expected-PV signal for a configured site. */
  forecast: (siteName: string, horizonHours?: number) => Promise<ForecastPayload>;
  /** Aggregated expected-PV signal for an arbitrary ad-hoc location. */
  forecastAdhoc: (site: SiteConfig, horizonHours?: number) => Promise<ForecastPayload>;
  /** Receives parsed Enode webhook events (already signature-verified). */
  onEnodeEvents?: (events: Array<Record<string, unknown>>) => void;
}

function parseHorizon(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) return undefined;
  return Math.min(Math.max(n, 1), 72);
}

export function buildServer(deps: ServerDeps): FastifyInstance {
  const app = Fastify({ logger: false });

  app.get('/healthz', async () => ({ status: 'ok' }));

  app.get('/status', async () => deps.getStatus());

  // ── Prediction integration surface ──────────────────────────────────────
  // The aggregated expected-PV signal, independent of the EV/optimizer layer,
  // for external prediction engines to consume.

  app.get('/forecast', async (req, reply) => {
    const q = req.query as { site?: string; horizonHours?: string };
    const siteName = q.site ?? deps.sites[0]!.name;
    if (!deps.sites.some((s) => s.name === siteName)) {
      return reply.code(404).send({ error: `unknown site "${siteName}"` });
    }
    return deps.forecast(siteName, parseHorizon(q.horizonHours));
  });

  app.get('/forecast/adhoc', async (req, reply) => {
    const q = req.query as Record<string, string> & { horizonHours?: string };
    let site: SiteConfig;
    try {
      site = adhocSite(q);
    } catch (err) {
      if (err instanceof ZodError) {
        return reply.code(400).send({ error: 'invalid parameters', issues: err.issues });
      }
      throw err;
    }
    return deps.forecastAdhoc(site, parseHorizon(q.horizonHours));
  });

  app.get('/plan', async (req, reply) => {
    const site = (req.query as { site?: string }).site ?? deps.sites[0]!.name;
    const stored = deps.store.latestPlan(site);
    if (!stored) return reply.code(404).send({ error: `no plan stored for site "${site}"` });
    return stored;
  });

  app.post('/plan', async (req, reply) => {
    const site = ((req.body ?? {}) as { site?: string }).site ?? deps.sites[0]!.name;
    if (!deps.sites.some((s) => s.name === site)) {
      return reply.code(404).send({ error: `unknown site "${site}"` });
    }
    return deps.replan(site);
  });

  if (deps.env.WEBHOOKS_ENABLED) {
    // Default operation is pure polling; this route only exists when enabled.
    void app.register(async (scope) => {
      scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) =>
        done(null, body),
      );
      scope.post('/webhooks/enode', async (req, reply) => {
        const raw = req.body as Buffer;
        const secret = deps.env.ENODE_WEBHOOK_SECRET;
        if (secret) {
          const sig = (req.headers['x-enode-signature'] as string | undefined) ?? '';
          if (!verifyWebhookSignature(raw, secret, sig)) {
            return reply.code(401).send({ error: 'invalid signature' });
          }
        }
        let events: Array<Record<string, unknown>>;
        try {
          const parsed = JSON.parse(raw.toString('utf8')) as unknown;
          events = (Array.isArray(parsed) ? parsed : [parsed]) as Array<Record<string, unknown>>;
        } catch {
          return reply.code(400).send({ error: 'invalid JSON payload' });
        }
        deps.onEnodeEvents?.(events);
        return reply.code(204).send();
      });
    });
  }

  return app;
}

/**
 * Enode signs webhook payloads with HMAC-SHA256 of the raw body using the
 * webhook secret. Header format assumed `X-Enode-Signature: sha256=<hex>`
 * (bare hex also accepted) — ASSUMED-UNVERIFIED, see docs/DECISIONS.md.
 */
export function verifyWebhookSignature(raw: Buffer, secret: string, header: string): boolean {
  const expected = createHmac('sha256', secret).update(raw).digest('hex');
  const got = header.replace(/^sha256=/i, '').trim().toLowerCase();
  if (got.length !== expected.length) return false;
  try {
    return timingSafeEqual(Buffer.from(got, 'hex'), Buffer.from(expected, 'hex'));
  } catch {
    return false;
  }
}
