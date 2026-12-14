import { beforeEach, describe, expect, it } from 'vitest';
import { mock } from './helpers';
import { redis } from '../src/redis';
import { DgSessionExpiredError, dgAccessToken, saveDgSession } from '../src/integrations/digicatalog/session';

beforeEach(() => mock.reset());

const sellerId = () => crypto.randomUUID();
const save = (id: string, accessExpiresAt: number, refreshToken = `rt-${id}`) =>
  saveDgSession(id, { accessToken: `at-${id}`, refreshToken, accessExpiresAt });
const stored = async (id: string) => JSON.parse((await redis.get(`dg:session:${id}`))!);

describe('DigiCatalog token broker', () => {
  it('returns the stored access token while it is valid, without calling DigiCatalog', async () => {
    const id = sellerId();
    await save(id, Date.now() + 3600_000);
    expect(await dgAccessToken(id)).toBe(`at-${id}`);
    expect(mock.refreshCalls).toEqual([]);
  });

  it('refreshes a nearly expired token once, even for parallel callers, and stores the rotated pair', async () => {
    const id = sellerId();
    await save(id, Date.now() + 60_000); // inside the 5 min margin
    const [a, b, c] = await Promise.all([dgAccessToken(id), dgAccessToken(id), dgAccessToken(id)]);
    expect(mock.refreshCalls).toEqual([`rt-${id}`]);
    expect(a).toMatch(/\.dg-at-\d+$/);
    expect(b).toBe(a);
    expect(c).toBe(a);
    const s = await stored(id);
    expect(s.accessToken).toBe(a);
    expect(s.refreshToken).toMatch(/\.dg-rt-\d+$/);
    expect(s.accessExpiresAt).toBeGreaterThan(Date.now() + 1.9 * 3600_000);
  });

  it('a dead refresh token ends the session: DgSessionExpiredError and the session is deleted', async () => {
    const id = sellerId();
    await save(id, Date.now() - 1000);
    mock.deadRefreshTokens.add(`rt-${id}`);
    await expect(dgAccessToken(id)).rejects.toBeInstanceOf(DgSessionExpiredError);
    expect(await redis.get(`dg:session:${id}`)).toBeNull();
  });

  it('a DigiCatalog outage during refresh keeps the session for a later retry', async () => {
    const id = sellerId();
    await save(id, Date.now() - 1000);
    mock.fail.dg = 503;
    await expect(dgAccessToken(id)).rejects.toThrow('503');
    expect((await stored(id)).refreshToken).toBe(`rt-${id}`);
    expect(await redis.get(`dg:session-lock:${id}`)).toBeNull();
  });

  it('no session: DgSessionExpiredError', async () => {
    await expect(dgAccessToken(sellerId())).rejects.toBeInstanceOf(DgSessionExpiredError);
  });
});
