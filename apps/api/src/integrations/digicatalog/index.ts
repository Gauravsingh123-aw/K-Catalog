import { z } from 'zod';
import { decodeJwt } from 'jose';
import { config } from '../../config';
import { postJson } from '../http';
import { circuitBreaker } from '../circuit-breaker';

// Contract: "Registration & login API contract" (see ASSUMPTIONS.md). DIGICATALOG_BASE_URL ends in /catalog/api/v1.
// Sign-in calls carry no auth header; refresh carries the seller's (possibly expired) access token.
const breaker = circuitBreaker('digicatalog');
const url = (path: string) => `${config.DIGICATALOG_BASE_URL}${path}`;

// Every reply is { success, message, data }. success: false on a 2xx fails the parse: a contract error, not a pass.
const ok = <T extends z.ZodType>(data: T) => z.object({ success: z.literal(true), data });

// The session payload returned by OTP verify and refresh. Lifetimes are not in the body: read from the JWTs.
const session = z.object({
  token: z.string().min(1),
  refresh_token: z.string().min(1),
  user: z.object({ id: z.string().min(1) }), // = JWT sub = user_id; stored as sellers.dg_tenant_id
});

export type DgTokens = { accessToken: string; refreshToken: string; accessExpiresAt: number; refreshExpiresInSec?: number };

const expMs = (jwt: string) => (decodeJwt(jwt).exp ?? 0) * 1000;
const toTokens = (s: z.infer<typeof session>): DgTokens => ({
  accessToken: s.token,
  refreshToken: s.refresh_token,
  accessExpiresAt: expMs(s.token), // 2 h
  refreshExpiresInSec: Math.max(1, Math.floor((expMs(s.refresh_token) - Date.now()) / 1000)), // 72 h
});

// Login only. A phone with no DigiCatalog account -> HttpStatusError 404 GEN_404.
// DigiCatalog sends the SMS from its DLT-registered sender; is_bypass (dev/uat only) skips the SMS.
export async function sendOtp(phone: string) {
  const body = { phone, purpose: 'login', ...(config.DIGICATALOG_OTP_BYPASS && { is_bypass: true }) };
  await postJson(url('/auth/otp/start'), { breaker, body, response: ok(z.unknown()) });
}

// Wrong or expired OTP -> HttpStatusError 401 AUTH_000. Over 5 attempts -> message "too many attempts..." (status TBC).
export async function verifyOtp(phone: string, code: string) {
  const res = await postJson(url('/auth/otp/verify'), { breaker, body: { phone, purpose: 'login', code }, response: ok(session) });
  return { tenantId: res.data.user.id, tokens: toTokens(res.data) };
}

// Rotates: the old refresh token is dead afterwards. A dead session -> HttpStatusError 401.
export async function refreshTokens(accessToken: string, refreshToken: string) {
  const res = await postJson(url('/auth/refresh'), { breaker, bearer: accessToken, body: { refresh_token: refreshToken }, response: ok(session) });
  return toTokens(res.data);
}

// The 2xx reply is not documented: an empty body is fine, success: false is not.
export async function logout(accessToken: string) {
  await postJson(url('/users/logout'), { breaker, bearer: accessToken, body: undefined, response: z.object({ success: z.literal(true) }).optional() });
}
