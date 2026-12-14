import type { ErrorCode } from '@kisan/contracts';
import { redis, hitLimit } from '../../redis';
import { AppError } from '../../errors';
import * as digicatalog from '../../integrations/digicatalog';
import { HttpStatusError, isOutage } from '../../integrations/http';

// DigiCatalog sends and checks the OTP (its SMS sender is DLT-registered). We keep the rate limits and
// bind the OTP to the device that asked for it.
export const OTP_TTL_SEC = 150; // DigiCatalog OTP lifetime
const SEND_WINDOW_SEC = 10 * 60;
const SEND_LIMITS = { phone: 3, device: 5, ip: 20 }; // per SEND_WINDOW_SEC

const deviceKey = (phone: string) => `otp:dev:${phone}`;

// DigiCatalog failures become codes the app can speak. DigiCatalog has one code for a wrong or expired OTP.
// ponytail: attempts-exceeded is matched on its message until DigiCatalog confirms its status and errorCode.
function fromDigicatalog(e: unknown): never {
  const as = (code: ErrorCode, detail?: string) => new AppError(code, detail, undefined, e);
  if (e instanceof HttpStatusError) {
    if (/too many attempts/i.test(e.upstreamMessage ?? '')) throw as('OTP_ATTEMPTS_EXCEEDED');
    if (e.code === 'AUTH_000') throw as('OTP_INVALID');
    if (e.code === 'GEN_404') throw as('PHONE_NOT_REGISTERED');
  }
  if (isOutage(e)) throw as('UPSTREAM_UNAVAILABLE');
  throw as('CATALOG_REJECTED', (e as HttpStatusError).upstreamMessage);
}

// ponytail: Play Integrity token not checked yet; required before production (CLAUDE.md security).
// ponytail: sent inline, not via the outbox: OTP is latency-critical and the farmer is waiting.
export async function sendOtp(phone: string, deviceId: string, ip: string) {
  for (const [scope, id] of [['phone', phone], ['device', deviceId], ['ip', ip]] as const) {
    if (await hitLimit(`rl:otp:${scope}:${id}`, SEND_LIMITS[scope], SEND_WINDOW_SEC)) throw new AppError('RATE_LIMITED');
  }
  await digicatalog.sendOtp(phone).catch(fromDigicatalog);
  await redis.set(deviceKey(phone), deviceId, 'EX', OTP_TTL_SEC);
}

// Returns the DigiCatalog tenant and tokens on success. The device record is consumed only then,
// so a wrong OTP can be retried until DigiCatalog says the attempts are used up.
export async function verifyOtp(phone: string, deviceId: string, otp: string) {
  const sentTo = await redis.get(deviceKey(phone));
  if (!sentTo) throw new AppError('OTP_EXPIRED');
  if (sentTo !== deviceId) throw new AppError('OTP_INVALID');
  const result = await digicatalog.verifyOtp(phone, otp).catch(fromDigicatalog);
  await redis.del(deviceKey(phone));
  return result;
}
