import { AsyncLocalStorage } from 'node:async_hooks';
import { basename } from 'node:path';
import { pino } from 'pino';
import { config } from './config';

// The request (or outbox row) being handled, so outgoing calls are logged under the same reqId.
export const requestContext = new AsyncLocalStorage<{ reqId: string }>();

// One logger for the api and the worker. With LOG_DIR set it also writes <entry>.log there (server.log,
// worker.log) for Loki; see infra/docker-compose.yml.
const file = config.LOG_DIR && `${config.LOG_DIR}/${basename(process.argv[1] ?? 'app').replace(/\.\w+$/, '')}.log`;

export const log = pino({
  enabled: config.NODE_ENV !== 'test',
  level: config.LOG_LEVEL,
  redact: ['req.headers.authorization', 'req.headers.cookie'],
  ...(file && {
    transport: {
      targets: [
        { target: 'pino/file', level: config.LOG_LEVEL, options: { destination: 1 } },
        { target: 'pino/file', level: config.LOG_LEVEL, options: { destination: file, mkdir: true } },
      ],
    },
  }),
});

// Matched against object keys. Never log OTPs, tokens, PAN or bank details (CLAUDE.md).
const SECRET_KEY = /otp|token|password|secret|authorization|bank|ifsc|account_?(no|num)|^pan(_?(no|number))?$/i;
const PHONE_KEY = /phone|mobile/i;

// A copy of a body that is safe to log: secrets replaced, phones masked to the last 4 digits.
// DigiCatalog sends the OTP as `code`, so an all-digit `code` is treated as an OTP.
export function scrub(v: unknown, key = ''): unknown {
  if (v instanceof Uint8Array) return `[${v.length} bytes]`; // an uploaded photo
  if (Array.isArray(v)) return v.map((x) => scrub(x, key));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x, k)]));
  if (typeof v !== 'string' && typeof v !== 'number') return v;
  if (SECRET_KEY.test(key) || (key === 'code' && /^\d{4,8}$/.test(String(v)))) return '[redacted]';
  if (PHONE_KEY.test(key)) return String(v).replace(/\d(?=\d{4})/g, '*');
  if (typeof v === 'string' && v.length > 2000) return `${v.slice(0, 100)}... [${v.length} chars]`; // base64 images
  return v;
}
