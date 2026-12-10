import { createHash, randomBytes } from 'node:crypto';
import { SignJWT, jwtVerify, errors } from 'jose';
import type { FastifyRequest } from 'fastify';
import { config } from '../../config';
import { redis } from '../../redis';
import { AppError } from '../../errors';

const key = new TextEncoder().encode(config.JWT_SECRET);
const ISSUER = 'kisan-api';
const ACCESS_TTL_SEC = 15 * 60;
const REFRESH_TTL_SEC = 30 * 24 * 60 * 60;

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export async function issueTokens(sellerId: string, deviceId: string) {
  const accessToken = await new SignJWT({ did: deviceId })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(sellerId)
    .setIssuer(ISSUER)
    .setIssuedAt()
    .setExpirationTime(`${ACCESS_TTL_SEC}s`)
    .sign(key);
  // Opaque refresh token; only its hash is stored, bound to the device.
  const refreshToken = randomBytes(32).toString('base64url');
  await redis.set(`rt:${sha256(refreshToken)}`, JSON.stringify({ sellerId, deviceId }), 'EX', REFRESH_TTL_SEC);
  return { accessToken, accessExpiresInSec: ACCESS_TTL_SEC, refreshToken };
}

// Single use: GETDEL consumes the old token, so a replayed one fails.
// ponytail: no reuse detection (revoking the whole token family on replay); add before production.
export async function rotateRefresh(refreshToken: string, deviceId: string) {
  const raw = await redis.getdel(`rt:${sha256(refreshToken)}`);
  if (!raw) throw new AppError('REFRESH_TOKEN_INVALID');
  const stored = JSON.parse(raw) as { sellerId: string; deviceId: string };
  if (stored.deviceId !== deviceId) throw new AppError('REFRESH_TOKEN_INVALID');
  return issueTokens(stored.sellerId, deviceId);
}

declare module 'fastify' {
  interface FastifyRequest {
    sellerId: string;
    deviceId: string;
  }
}

// onRequest hook for every protected route. sellerId comes from the token, never the body.
export async function requireSeller(req: FastifyRequest) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) throw new AppError('UNAUTHORIZED');
  try {
    const { payload } = await jwtVerify(header.slice(7), key, { issuer: ISSUER, algorithms: ['HS256'] });
    if (typeof payload.sub !== 'string' || typeof payload.did !== 'string') throw new AppError('UNAUTHORIZED');
    req.sellerId = payload.sub;
    req.deviceId = payload.did;
  } catch (e) {
    throw new AppError(e instanceof errors.JWTExpired ? 'TOKEN_EXPIRED' : 'UNAUTHORIZED');
  }
}
