import { request } from 'undici';
import type { z } from 'zod';
import type { CircuitBreaker } from './circuit-breaker';
import { log, requestContext, scrub } from '../log';

const TIMEOUT_MS = 10_000;

export class HttpStatusError extends Error {
  override name = 'HttpStatusError';
  // `code` is the `code` (or DigiCatalog's `errorCode`) field of a JSON error body; `upstreamMessage` its `message`.
  constructor(public status: number, path: string, public code?: string, public upstreamMessage?: string) {
    super(`POST ${path} -> ${status}${code ? ` ${code}` : ''}`);
  }
}

// Network errors, timeouts, 5xx and 429 mean the system is down or shedding load; other 4xx mean it is up.
export const isOutage = (e: unknown) => !(e instanceof HttpStatusError) || e.status >= 500 || e.status === 429;

// POST JSON to an integration through its circuit breaker and parse the reply. Any non-2xx or
// unexpected shape throws; the outbox relay turns that into a retry with backoff.
export async function postJson<T extends z.ZodType>(
  url: string,
  opts: { breaker: CircuitBreaker; bearer?: string; idempotencyKey?: string; body: unknown; response: T },
): Promise<z.infer<T>> {
  const json = await opts.breaker.run(async () => {
    // One log line per call, under the current request's (or outbox row's) reqId; bodies at debug, scrubbed.
    const line = { reqId: requestContext.getStore()?.reqId, method: 'POST', url, idempotencyKey: opts.idempotencyKey };
    const at = Date.now();
    const res = await request(url, {
      method: 'POST',
      headers: {
        ...(opts.bearer && { authorization: `Bearer ${opts.bearer}` }),
        'content-type': 'application/json',
        ...(opts.idempotencyKey && { 'idempotency-key': opts.idempotencyKey }),
      },
      body: JSON.stringify(opts.body),
      headersTimeout: TIMEOUT_MS,
      bodyTimeout: TIMEOUT_MS,
    }).catch((err) => {
      log.warn({ ...line, ms: Date.now() - at, err }, 'outgoing call failed');
      throw err;
    });
    const raw = await res.body.text();
    let b: any;
    try {
      b = JSON.parse(raw);
    } catch {}
    const bodies = log.isLevelEnabled('debug') && { reqBody: scrub(opts.body), resBody: b === undefined ? raw.slice(0, 500) : scrub(b) };
    log.info({ ...line, status: res.statusCode, ms: Date.now() - at, ...bodies }, 'outgoing call');
    if (res.statusCode >= 300) {
      const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
      throw new HttpStatusError(res.statusCode, new URL(url).pathname, str(b?.code) ?? str(b?.errorCode), str(b?.message));
    }
    if (b === undefined) throw new Error(`POST ${new URL(url).pathname} -> ${res.statusCode}: body is not JSON`);
    return b;
  }, isOutage);
  return opts.response.parse(json); // a wrong shape is our contract problem, not an outage
}
