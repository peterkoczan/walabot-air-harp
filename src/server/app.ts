import Fastify, { type FastifyInstance } from 'fastify';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { AppEnv } from '../config/env.js';
import type { SiteConfig } from '../config/sites.js';
import type { Store } from '../store/db.js';
import type { ChargePlan } from '../types.js';

export interface ServerDeps {
  env: AppEnv;
  store: Store;
  sites: SiteConfig[];
  getStatus: () => unknown;
  replan: (siteName: string) => Promise<ChargePlan>;
  /** Receives parsed Enode webhook events (already signature-verified). */
  onEnodeEvents?: (events: Array<Record<string, unknown>>) => void;
}

export function buildServer(deps: ServerDeps): FastifyInstance {
  const app = Fastify({ logger: false });

  app.get('/healthz', async () => ({ status: 'ok' }));

  app.get('/status', async () => deps.getStatus());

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
