import { z } from 'zod';

// Stable codes: the app maps each one to a spoken prompt. Never rename a shipped code.
export const errorCodes = {
  VALIDATION_FAILED: { status: 400, title: 'Request is not valid' },
  UNAUTHORIZED: { status: 401, title: 'Sign-in required' },
  TOKEN_EXPIRED: { status: 401, title: 'Access token expired; refresh it' },
  REFRESH_TOKEN_INVALID: { status: 401, title: 'Refresh token is not valid; sign in again' },
  OTP_EXPIRED: { status: 400, title: 'No active OTP; request a new one' },
  OTP_INVALID: { status: 400, title: 'OTP does not match' },
  OTP_ATTEMPTS_EXCEEDED: { status: 400, title: 'Too many wrong OTPs; request a new one' },
  PHONE_NOT_REGISTERED: { status: 404, title: 'No DigiCatalog account for this phone; signup is not available yet' },
  RATE_LIMITED: { status: 429, title: 'Too many requests; try again later' },
  UPSTREAM_UNAVAILABLE: { status: 503, title: 'A partner system is not responding; try again later' },
  DIGICATALOG_SESSION_EXPIRED: { status: 401, title: 'DigiCatalog session ended; sign in again with OTP (refreshing our token does not help)' },
  CATALOG_REJECTED: { status: 422, title: 'DigiCatalog did not accept the request; see detail' },
  PAYLOAD_TOO_LARGE: { status: 413, title: 'Photos are too large; make them smaller' },
  DRAFT_TURN_STALE: { status: 409, title: 'A newer draft is already saved; drop this one' },
  PRODUCT_INCOMPLETE: { status: 422, title: 'Required product details are missing; see fields' },
  SUBMISSION_NOT_CONFIRMED: { status: 502, title: 'DigiCatalog did not confirm the submission; try again' },
  IDEMPOTENCY_KEY_REQUIRED: { status: 400, title: 'Idempotency-Key header is missing or malformed' },
  IDEMPOTENCY_KEY_REUSED: { status: 422, title: 'Idempotency-Key was already used with a different body' },
  IDEMPOTENCY_IN_PROGRESS: { status: 409, title: 'A request with this Idempotency-Key is still running; retry shortly' },
  SELLER_ALREADY_REGISTERED: { status: 409, title: 'Seller registration was already submitted' },
  NOT_FOUND: { status: 404, title: 'Not found' },
  INTERNAL: { status: 500, title: 'Something went wrong' },
} as const satisfies Record<string, { status: number; title: string }>;

export type ErrorCode = keyof typeof errorCodes;

export const problemSchema = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number(),
  code: z.enum(Object.keys(errorCodes) as [ErrorCode, ...ErrorCode[]]),
  detail: z.string().optional(),
  fields: z.record(z.string(), z.string()).optional(),
  error: z.record(z.string(), z.unknown()).optional(), // DigiCatalog's own error reply, untouched; for people, the app acts on `code`
});
export type Problem = z.infer<typeof problemSchema>;
