import { FormData, request } from 'undici';
import type { z } from 'zod';
import type { CircuitBreaker } from './circuit-breaker';
import { log, requestContext, scrub } from '../log';

const TIMEOUT_MS = 10_000;

export class HttpStatusError extends Error {
  override name = 'HttpStatusError';
  // `code` is the `code` (or DigiCatalog's `errorCode`) field of a JSON error body; `upstreamMessage` its `message`.
  // `body` is the whole reply. Private with a getter, so loggers do not print it with the error.
  #body?: Record<string, unknown>;
  constructor(public status: number, call: string, public code?: string, public upstreamMessage?: string, body?: Record<string, unknown>) {
    super(`${call} -> ${status}${code ? ` ${code}` : ''}`);
    this.#body = body;
  }
  get body() {
    return this.#body;
  }
}

// Network errors, timeouts, 5xx and 429 mean the system is down or shedding load; other 4xx mean it is up.
export const isOutage = (e: unknown) => !(e instanceof HttpStatusError) || e.status >= 500 || e.status === 429;

type CallOpts<T> = { breaker: CircuitBreaker; bearer?: string; idempotencyKey?: string; timeoutMs?: number; response: T };

export const getJson = <T extends z.ZodType>(url: string, opts: CallOpts<T>) => call('GET', url, opts);
// `body` is sent as JSON, or as multipart/form-data when it is undici's FormData (it
// refuses Node's global one); undici sets the boundary.
export const postJson = <T extends z.ZodType>(url: string, opts: CallOpts<T> & { body: unknown }) => call('POST', url, opts);

// A JSON object as it is; anything else (a load balancer's HTML page, plain text) under `message`.
const errorBody = (b: unknown, raw: Buffer) =>
  b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : raw.length ? { message: b ?? raw.toString() } : undefined;

// Calls an integration through its circuit breaker and parses the JSON reply. Any non-2xx or
// unexpected shape throws; the outbox relay turns that into a retry with backoff.
async function call<T extends z.ZodType>(method: 'GET' | 'POST', url: string, opts: CallOpts<T> & { body?: unknown }): Promise<z.infer<T>> {
  const { timeoutMs = TIMEOUT_MS } = opts;
  const form = opts.body instanceof FormData ? opts.body : undefined;
  const name = `${method} ${new URL(url).pathname}`;
  const json = await opts.breaker.run(async () => {
    // One log line per call, under the current request's (or outbox row's) reqId; bodies at debug, scrubbed.
    const line = { reqId: requestContext.getStore()?.reqId, method, url, idempotencyKey: opts.idempotencyKey };
    const at = Date.now();
    const res = await request(url, {
      method,
      headers: {
        ...(opts.bearer && { authorization: `Bearer ${opts.bearer}` }),
        ...(opts.body !== undefined && !form && { 'content-type': 'application/json' }),
        ...(opts.idempotencyKey && { 'idempotency-key': opts.idempotencyKey }),
      },
      body: form ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs,
    }).catch((err) => {
      log.warn({ ...line, ms: Date.now() - at, err }, 'outgoing call failed');
      throw err;
    });
    const buf = Buffer.from(await res.body.arrayBuffer());
    const type = String(res.headers['content-type'] ?? '');
    let b: any;
    if (type.startsWith('image/')) b = { image_base64: buf.toString('base64'), mime_type: type }; // DigiCatalog image-enhancement may reply with raw bytes
    else
      try {
        b = JSON.parse(buf.toString());
      } catch {}
    const bodies = log.isLevelEnabled('debug') && { reqBody: form ? [...form.keys()] : scrub(opts.body), resBody: b === undefined ? buf.toString().slice(0, 500) : scrub(b) };
    log.info({ ...line, status: res.statusCode, ms: Date.now() - at, ...bodies }, 'outgoing call');
    if (res.statusCode >= 300 || b?.success === false) {
      const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
      throw new HttpStatusError(res.statusCode, name, str(b?.code) ?? str(b?.errorCode), str(b?.message), errorBody(b, buf));
    }
    if (b === undefined && buf.length) throw new Error(`${name} -> ${res.statusCode}: body is not JSON`);
    return b;
  }, isOutage);
  return opts.response.parse(json); // a wrong shape is our contract problem, not an outage
}
