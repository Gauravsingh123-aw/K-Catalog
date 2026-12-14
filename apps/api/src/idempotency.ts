import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { redis } from './redis';
import { AppError } from './errors';

const KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;
const DONE_TTL_SEC = 24 * 60 * 60;
const PENDING_TTL_SEC = 120; // a crashed request frees its key after this; longer than the slowest handler (photo upload, 60 s)

declare module 'fastify' {
  interface FastifyRequest {
    idem: { key: string; fp: string } | null;
  }
  interface FastifyContextConfig {
    // For POSTs that only read or compute (AI help, scoring): the key still blocks a parallel duplicate, but the
    // reply is not kept, because it holds product data or images, which we never store. A retry runs again.
    transient?: boolean;
  }
}

// An uploaded file counts by its content, so a retry that rebuilds the same form matches.
const hashFiles = (_key: string, v: unknown) => (v instanceof Uint8Array ? createHash('sha256').update(v).digest('hex') : v);

// Every POST/PUT/PATCH needs an Idempotency-Key header. The first request runs; a retry with the same
// key and body gets the stored 2xx response back (header Idempotent-Replayed: true); the same key with a
// different body is refused. Non-2xx results are not stored, so the app may retry with the same key.
// Scoped per route and per seller (or "anon" before sign-in). Runs as preHandler: after auth and validation.
// Note: sign-in responses (tokens) are stored here for 24h; that is what lets a 2G retry recover them.
export function idempotency(app: FastifyInstance) {
  app.decorateRequest('idem', null);

  app.addHook('preHandler', async (req, reply) => {
    if (!['POST', 'PUT', 'PATCH'].includes(req.method)) return;
    const header = req.headers['idempotency-key'];
    if (typeof header !== 'string' || !KEY_RE.test(header)) throw new AppError('IDEMPOTENCY_KEY_REQUIRED');
    const key = `idem:${req.method}:${req.routeOptions.url}:${req.sellerId || 'anon'}:${header}`;
    const fp = createHash('sha256').update(JSON.stringify(req.body ?? null, hashFiles)).digest('hex');

    if (await redis.set(key, JSON.stringify({ fp }), 'EX', PENDING_TTL_SEC, 'NX')) {
      req.idem = { key, fp };
      return;
    }
    const stored = JSON.parse((await redis.get(key)) ?? 'null') as { fp: string; status?: number; type?: string; body?: string } | null;
    if (stored && stored.fp !== fp) throw new AppError('IDEMPOTENCY_KEY_REUSED');
    if (!stored || stored.status === undefined) throw new AppError('IDEMPOTENCY_IN_PROGRESS');
    return reply.code(stored.status).type(stored.type ?? 'application/json').header('idempotent-replayed', 'true').send(stored.body);
  });

  app.addHook('onSend', async (req, reply, payload) => {
    if (!req.idem) return payload;
    if (reply.statusCode < 300 && typeof payload === 'string' && !req.routeOptions.config.transient) {
      const type = String(reply.getHeader('content-type') ?? 'application/json');
      await redis.set(req.idem.key, JSON.stringify({ fp: req.idem.fp, status: reply.statusCode, type, body: payload }), 'EX', DONE_TTL_SEC);
    } else {
      await redis.del(req.idem.key);
    }
    return payload;
  });
}
