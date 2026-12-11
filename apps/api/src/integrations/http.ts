import { request } from 'undici';
import type { z } from 'zod';
import type { CircuitBreaker } from './circuit-breaker';

const TIMEOUT_MS = 10_000;

export class HttpStatusError extends Error {
  override name = 'HttpStatusError';
  // `code` is the `code` field of a JSON error body, when the system sends one.
  constructor(public status: number, path: string, public code?: string) {
    super(`POST ${path} -> ${status}${code ? ` ${code}` : ''}`);
  }
}

// Network errors, timeouts, 5xx and 429 mean the system is down or shedding load; other 4xx mean it is up.
export const isOutage = (e: unknown) => !(e instanceof HttpStatusError) || e.status >= 500 || e.status === 429;

// POST JSON to an integration through its circuit breaker and parse the reply. Any non-2xx or
// unexpected shape throws; the outbox relay turns that into a retry with backoff.
export async function postJson<T extends z.ZodType>(
  url: string,
  opts: { breaker: CircuitBreaker; bearer: string; idempotencyKey?: string; body: unknown; response: T },
): Promise<z.infer<T>> {
  const json = await opts.breaker.run(async () => {
    const res = await request(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${opts.bearer}`,
        'content-type': 'application/json',
        ...(opts.idempotencyKey && { 'idempotency-key': opts.idempotencyKey }),
      },
      body: JSON.stringify(opts.body),
      headersTimeout: TIMEOUT_MS,
      bodyTimeout: TIMEOUT_MS,
    });
    if (res.statusCode >= 300) {
      const code = await res.body.json().then((b: any) => (typeof b?.code === 'string' ? b.code : undefined), () => undefined);
      throw new HttpStatusError(res.statusCode, new URL(url).pathname, code);
    }
    return res.body.json();
  }, isOutage);
  return opts.response.parse(json); // a wrong shape is our contract problem, not an outage
}
