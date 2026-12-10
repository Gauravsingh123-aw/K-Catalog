import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { config } from '../../config';
import { redis, hitLimit } from '../../redis';
import { AppError } from '../../errors';
import { sendOtpSms } from '../../integrations/sms';

export const OTP_TTL_SEC = 5 * 60;
const MAX_ATTEMPTS = 3;
const SEND_WINDOW_SEC = 10 * 60;
const SEND_LIMITS = { phone: 3, device: 5, ip: 20 }; // per SEND_WINDOW_SEC

const otpKey = (phone: string) => `otp:${phone}`;
const attemptsKey = (phone: string) => `otp:att:${phone}`;
const hash = (phone: string, code: string) => createHmac('sha256', config.JWT_SECRET).update(`otp:${phone}:${code}`).digest();

// ponytail: Play Integrity token not checked yet; required before production (CLAUDE.md security).
export async function sendOtp(phone: string, deviceId: string, ip: string) {
  for (const [scope, id] of [['phone', phone], ['device', deviceId], ['ip', ip]] as const) {
    if (await hitLimit(`rl:otp:${scope}:${id}`, SEND_LIMITS[scope], SEND_WINDOW_SEC)) throw new AppError('RATE_LIMITED');
  }
  const code = config.DEV_FIXED_OTP ?? String(randomInt(0, 1_000_000)).padStart(6, '0');
  await redis
    .multi()
    .set(otpKey(phone), JSON.stringify({ h: hash(phone, code).toString('hex'), d: deviceId }), 'EX', OTP_TTL_SEC)
    .del(attemptsKey(phone))
    .exec();
  // ponytail: sent inline, not via the outbox: OTP is latency-critical and changes no state of ours.
  if (!config.DEV_FIXED_OTP) await sendOtpSms(phone, code);
}

export async function verifyOtp(phone: string, deviceId: string, code: string) {
  const raw = await redis.get(otpKey(phone));
  if (!raw) throw new AppError('OTP_EXPIRED');
  if (await hitLimit(attemptsKey(phone), MAX_ATTEMPTS, OTP_TTL_SEC)) {
    await redis.del(otpKey(phone));
    throw new AppError('OTP_ATTEMPTS_EXCEEDED');
  }
  const stored = JSON.parse(raw) as { h: string; d: string };
  const ok = stored.d === deviceId && timingSafeEqual(Buffer.from(stored.h, 'hex'), hash(phone, code));
  if (!ok) throw new AppError('OTP_INVALID');
  // DEL is the atomic consume: of two concurrent correct verifies, only one wins.
  if ((await redis.del(otpKey(phone))) === 0) throw new AppError('OTP_EXPIRED');
  await redis.del(attemptsKey(phone));
}
