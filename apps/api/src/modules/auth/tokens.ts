import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { SignJWT, jwtVerify, errors } from 'jose';
import type { FastifyRequest } from 'fastify';
import { config } from '../../config';
import { redis } from '../../redis';
import { AppError } from '../../errors';

const key = new TextEncoder().encode(config.JWT_SECRET);
const ISSUER = 'kisan-api';
const ACCESS_TTL_SEC = 2 * 60 * 60; // matches DigiCatalog access token (2 h)
const REFRESH_TTL_SEC = 72 * 60 * 60; // matches DigiCatalog refresh token (72 h): past it the DG session is dead anyway

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

// sid names one sign-in: every token refreshed from it keeps the same sid, so logout ends them all.
export async function issueTokens(sellerId: string, deviceId: string, sid: string = randomUUID()) {
  const accessToken = await new SignJWT({ did: deviceId, sid })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(sellerId)
    .setIssuer(ISSUER)
    .setIssuedAt()
    .setExpirationTime(`${ACCESS_TTL_SEC}s`)
    .sign(key);
  // Opaque refresh token; only its hash is stored, bound to the device.
  const refreshToken = randomBytes(32).toString('base64url');
  await redis.set(`rt:${sha256(refreshToken)}`, JSON.stringify({ sellerId, deviceId, sid }), 'EX', REFRESH_TTL_SEC);
  return { accessToken, accessExpiresInSec: ACCESS_TTL_SEC, refreshToken };
}

// Single use: GETDEL consumes the old token, so a replayed one fails.
// ponytail: no reuse detection (revoking the whole token family on replay); add before production.
export async function rotateRefresh(refreshToken: string, deviceId: string) {
  const raw = await redis.getdel(`rt:${sha256(refreshToken)}`);
  if (!raw) throw new AppError('REFRESH_TOKEN_INVALID');
  const stored = JSON.parse(raw) as { sellerId: string; deviceId: string; sid?: string };
  if (stored.deviceId !== deviceId || (await isRevoked(stored.sid))) throw new AppError('REFRESH_TOKEN_INVALID');
  return issueTokens(stored.sellerId, deviceId, stored.sid);
}

const revokedKey = (sid: string) => `revoked:${sid}`;
const isRevoked = async (sid?: string) => sid !== undefined && (await redis.exists(revokedKey(sid))) === 1;

// Ends one sign-in at once, access tokens included. False when it had already ended.
// Kept as long as its newest refresh token could live; a refresh cannot extend a revoked sign-in.
export async function revokeSession(sid: string) {
  return (await redis.set(revokedKey(sid), '1', 'EX', REFRESH_TTL_SEC, 'NX')) === 'OK';
}

declare module 'fastify' {
  interface FastifyRequest {
    sellerId: string;
    deviceId: string;
    sid: string;
  }
}

// Checks the access token only, not whether its sign-in has ended: for logout, so a 2G retry still gets its 204.
export async function readSeller(req: FastifyRequest) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) throw new AppError('UNAUTHORIZED');
  try {
    const { payload } = await jwtVerify(header.slice(7), key, { issuer: ISSUER, algorithms: ['HS256'] });
    if (typeof payload.sub !== 'string' || typeof payload.did !== 'string' || typeof payload.sid !== 'string') throw new AppError('UNAUTHORIZED');
    req.sellerId = payload.sub;
    req.deviceId = payload.did;
    req.sid = payload.sid;
  } catch (e) {
    throw new AppError(e instanceof errors.JWTExpired ? 'TOKEN_EXPIRED' : 'UNAUTHORIZED');
  }
}

// onRequest hook for every protected route. sellerId comes from the token, never the body.
export async function requireSeller(req: FastifyRequest) {
  await readSeller(req);
  if (await isRevoked(req.sid)) throw new AppError('UNAUTHORIZED');
}
