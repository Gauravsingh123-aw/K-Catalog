import { z } from 'zod';
import { config } from '../../config';
import { postJson } from '../http';
import { circuitBreaker } from '../circuit-breaker';

const breaker = circuitBreaker('digicatalog');
const url = (path: string) => `${config.DIGICATALOG_BASE_URL}${path}`;

// Assumed contract; see ASSUMPTIONS.md. Login endpoints are called with the programme key.
const tokensResponse = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(), // absent on refresh = keep the old one
  expires_in: z.number().int().positive(), // access token lifetime, seconds (72 h)
  refresh_expires_in: z.number().int().positive().optional(),
});

export type DgTokens = { accessToken: string; refreshToken: string; accessExpiresAt: number; refreshExpiresInSec?: number };

const toTokens = (r: z.infer<typeof tokensResponse>, oldRefresh?: string): DgTokens => ({
  accessToken: r.access_token,
  refreshToken: r.refresh_token ?? oldRefresh!,
  accessExpiresAt: Date.now() + r.expires_in * 1000,
  refreshExpiresInSec: r.refresh_expires_in,
});

// DigiCatalog sends the OTP SMS from its DLT-registered sender.
export async function sendOtp(phone: string) {
  await postJson(url('/v1/auth/otp/send'), { breaker, bearer: config.DIGICATALOG_API_KEY, body: { phone }, response: z.unknown() });
}

// Creates the DigiCatalog account on first use. A wrong OTP throws HttpStatusError with code
// OTP_INVALID | OTP_EXPIRED | OTP_ATTEMPTS_EXCEEDED.
export async function verifyOtp(phone: string, otp: string) {
  const res = await postJson(url('/v1/auth/otp/verify'), {
    breaker,
    bearer: config.DIGICATALOG_API_KEY,
    body: { phone, otp },
    response: tokensResponse.extend({ tenant_id: z.string().min(1), refresh_token: z.string().min(1) }),
  });
  return { tenantId: res.tenant_id, tokens: toTokens(res) };
}

// A dead refresh token throws HttpStatusError 401.
export async function refreshTokens(refreshToken: string) {
  const res = await postJson(url('/v1/auth/token/refresh'), {
    breaker,
    bearer: config.DIGICATALOG_API_KEY,
    body: { refresh_token: refreshToken },
    response: tokensResponse,
  });
  return toTokens(res, refreshToken);
}
