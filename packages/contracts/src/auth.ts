import { z } from 'zod';
import { sellerSchema } from './sellers';

// Indian mobile, accepts 10 digits or +91/91 prefix; normalised to E.164.
export const phoneSchema = z
  .string()
  .transform((s) => s.replace(/[\s-]/g, ''))
  .pipe(z.string().regex(/^(?:\+?91)?[6-9]\d{9}$/, 'Indian mobile number'))
  .transform((s) => `+91${s.slice(-10)}`);

export const deviceIdSchema = z.string().min(8).max(128);

export const otpSendBody = z.object({ phone: phoneSchema, deviceId: deviceIdSchema });
export const otpSendResponse = z.object({ expiresInSec: z.number() });

export const otpVerifyBody = z.object({
  phone: phoneSchema,
  deviceId: deviceIdSchema,
  otp: z.string().regex(/^\d{6}$/),
  language: z.string().min(2).max(8).optional(), // set on first sign-in only
});

export const tokenPair = z.object({
  accessToken: z.string(),
  accessExpiresInSec: z.number(),
  refreshToken: z.string(),
});

export const otpVerifyResponse = tokenPair.extend({ seller: sellerSchema, isNewSeller: z.boolean() });

export const refreshBody = z.object({ refreshToken: z.string().min(1), deviceId: deviceIdSchema });
export const refreshResponse = tokenPair;

export const logoutResponse = z.null(); // 204, no body; nothing to send either: the access token says who and which device
