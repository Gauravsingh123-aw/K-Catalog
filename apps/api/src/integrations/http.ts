import { request } from 'undici';
import type { z } from 'zod';

const TIMEOUT_MS = 10_000;

// POST JSON to an integration and parse the reply. Any non-2xx or unexpected shape throws;
// the outbox relay turns that into a retry with backoff.
// ponytail: no circuit breaker yet; add one per integration before pilot load.
export async function postJson<T extends z.ZodType>(
  url: string,
  opts: { apiKey: string; idempotencyKey: string; body: unknown; response: T },
): Promise<z.infer<T>> {
  const res = await request(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${opts.apiKey}`,
      'content-type': 'application/json',
      'idempotency-key': opts.idempotencyKey,
    },
    body: JSON.stringify(opts.body),
    headersTimeout: TIMEOUT_MS,
    bodyTimeout: TIMEOUT_MS,
  });
  if (res.statusCode >= 300) {
    await res.body.dump();
    throw new Error(`POST ${new URL(url).pathname} -> ${res.statusCode}`);
  }
  return opts.response.parse(await res.body.json());
}
