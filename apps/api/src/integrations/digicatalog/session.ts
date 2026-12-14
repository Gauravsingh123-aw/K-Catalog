import { setTimeout as sleep } from 'node:timers/promises';
import { redis } from '../../redis';
import { HttpStatusError } from '../http';
import { logout, refreshTokens, type DgTokens } from '.';

// Token broker: the seller's DigiCatalog session, held by the backend only. Never sent to the app,
// never tied to our own tokens. Keyed by our seller ID.
// ponytail: Redis, plaintext, local and test only (config refuses production). Staging and production
// use Secret Manager (dg-session-<sellerId>) behind these same two functions; not built yet.

type Stored = Omit<DgTokens, 'refreshExpiresInSec'>;

const key = (sellerId: string) => `dg:session:${sellerId}`;
const lockKey = (sellerId: string) => `dg:session-lock:${sellerId}`;
const REFRESH_MARGIN_MS = 5 * 60_000; // refresh when the access token has less than this left
const DEFAULT_REFRESH_TTL_SEC = 72 * 60 * 60; // DigiCatalog refresh token lifetime; the adapter normally reads it from the JWT
const LOCK_MS = 30_000; // longer than one refresh call can take (10 s headers + 10 s body)

export class DgSessionExpiredError extends Error {
  override name = 'DgSessionExpiredError';
  constructor(public sellerId: string, cause?: unknown) {
    super('DigiCatalog session expired; the seller must sign in again', { cause });
  }
}

export async function saveDgSession(sellerId: string, { refreshExpiresInSec, ...stored }: DgTokens) {
  await redis.set(key(sellerId), JSON.stringify(stored), 'EX', refreshExpiresInSec ?? DEFAULT_REFRESH_TTL_SEC);
}

const read = async (sellerId: string) => {
  const raw = await redis.get(key(sellerId));
  return raw ? (JSON.parse(raw) as Stored) : null;
};
const usable = (s: Stored) => s.accessExpiresAt - Date.now() > REFRESH_MARGIN_MS;

// A valid DigiCatalog access token for this seller, refreshed first if it is about to expire.
// One caller refreshes (Redis lock); the others wait and reuse its result, so a rotating refresh
// token is never spent twice. Throws DgSessionExpiredError when the seller must sign in again.
export async function dgAccessToken(sellerId: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const s = await read(sellerId);
    if (!s) throw new DgSessionExpiredError(sellerId);
    if (usable(s)) return s.accessToken;
    if (await redis.set(lockKey(sellerId), '1', 'PX', LOCK_MS, 'NX')) {
      try {
        const fresh = await read(sellerId); // another caller may have refreshed just before we got the lock
        if (!fresh) throw new DgSessionExpiredError(sellerId);
        if (usable(fresh)) return fresh.accessToken;
        return await refresh(sellerId, fresh);
      } finally {
        await redis.del(lockKey(sellerId));
      }
    }
    await sleep(100);
  }
  throw new Error('DigiCatalog token refresh is still running');
}

// Logs the seller out of DigiCatalog. Our copy is gone even when DigiCatalog cannot be reached, and it is deleted
// before the logout call, so a quick new sign-in's session is not deleted with it.
export async function endDgSession(sellerId: string) {
  const token = await dgAccessToken(sellerId).finally(() => redis.del(key(sellerId)));
  await logout(token);
}

async function refresh(sellerId: string, { accessToken, refreshToken }: Stored) {
  try {
    const tokens = await refreshTokens(accessToken, refreshToken);
    await saveDgSession(sellerId, tokens);
    return tokens.accessToken;
  } catch (e) {
    if (e instanceof HttpStatusError && e.status === 401) {
      await redis.del(key(sellerId));
      throw new DgSessionExpiredError(sellerId, e);
    }
    throw e; // outage: the session is kept, the caller retries later
  }
}
