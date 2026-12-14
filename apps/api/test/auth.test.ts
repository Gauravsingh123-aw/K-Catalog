import { beforeEach, describe, expect, it } from 'vitest';
import { SignJWT } from 'jose';
import { eq } from 'drizzle-orm';
import { app, code, login as loginAs, mock, newDevice, newPhone, OTP, post } from './helpers';
import { db } from '../src/db';
import { sellers } from '../src/db/schema';
import { redis } from '../src/redis';

let dev = '';
beforeEach(() => {
  dev = newDevice(); // fresh device per test: sends are rate-limited per device
  mock.reset();
});
const login = (phone = newPhone(), deviceId = dev) => loginAs(phone, deviceId);

describe('auth', () => {
  it('signs in a new seller, then identifies them on next sign-in', async () => {
    const phone = newPhone();
    const first = await login(phone);
    expect(first.isNewSeller).toBe(true);
    expect(first.seller).toMatchObject({ phone: `+91${phone}`, language: 'hi', status: 'active' });
    const again = await login(`+91 ${phone}`);
    expect(again.isNewSeller).toBe(false);
    expect(again.seller.id).toBe(first.seller.id);
  });

  it('GET /v1/me returns the seller from the access token', async () => {
    const { accessToken, seller } = await login();
    const res = await app.inject({ url: '/v1/me', headers: { authorization: `Bearer ${accessToken}` } });
    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe(seller.id);
  });

  it('UNAUTHORIZED without or with a bad token', async () => {
    expect(code(await app.inject({ url: '/v1/me' }))).toBe('UNAUTHORIZED');
    const res = await app.inject({ url: '/v1/me', headers: { authorization: 'Bearer nope' } });
    expect(res.statusCode).toBe(401);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(code(res)).toBe('UNAUTHORIZED');
  });

  it('TOKEN_EXPIRED for an expired access token', async () => {
    const key = new TextEncoder().encode(process.env.JWT_SECRET);
    const expired = await new SignJWT({ did: dev }).setProtectedHeader({ alg: 'HS256' }).setSubject(crypto.randomUUID())
      .setIssuer('kisan-api').setExpirationTime(Math.floor(Date.now() / 1000) - 10).sign(key);
    expect(code(await app.inject({ url: '/v1/me', headers: { authorization: `Bearer ${expired}` } }))).toBe('TOKEN_EXPIRED');
  });

  it('refresh rotates: new pair works, old refresh token is dead', async () => {
    const { refreshToken } = await login();
    const res = await post('/v1/auth/refresh', { refreshToken, deviceId: dev });
    expect(res.statusCode).toBe(200);
    expect(res.json().refreshToken).not.toBe(refreshToken);
    expect(code(await post('/v1/auth/refresh', { refreshToken, deviceId: dev }))).toBe('REFRESH_TOKEN_INVALID');
  });

  it('REFRESH_TOKEN_INVALID from another device', async () => {
    const { refreshToken } = await login();
    expect(code(await post('/v1/auth/refresh', { refreshToken, deviceId: 'other-device-999' }))).toBe('REFRESH_TOKEN_INVALID');
  });

  it('OTP_EXPIRED when no OTP was sent', async () => {
    expect(code(await post('/v1/auth/otp/verify', { phone: newPhone(), deviceId: dev, otp: OTP }))).toBe('OTP_EXPIRED');
  });

  it('maps DigiCatalog OTP errors to our codes; a wrong OTP can be retried', async () => {
    const phone = newPhone();
    expect((await post('/v1/auth/otp/send', { phone, deviceId: dev })).statusCode).toBe(200);
    expect(code(await post('/v1/auth/otp/verify', { phone, deviceId: dev, otp: '000000' }))).toBe('OTP_INVALID');
    expect(code(await post('/v1/auth/otp/verify', { phone, deviceId: dev, otp: '222222' }))).toBe('OTP_ATTEMPTS_EXCEEDED');
    expect((await post('/v1/auth/otp/verify', { phone, deviceId: dev, otp: OTP })).statusCode).toBe(200);
    // consumed: verifying again needs a new send
    expect(code(await post('/v1/auth/otp/verify', { phone, deviceId: dev, otp: OTP }))).toBe('OTP_EXPIRED');
  });

  it('sign-in stores the DigiCatalog tenant and session in the backend; the app gets only our tokens', async () => {
    const res = await login();
    const [row] = await db.select().from(sellers).where(eq(sellers.id, res.seller.id));
    expect(row!.dgTenantId).toBe(`tenant-${res.seller.phone}`);
    const session = JSON.parse((await redis.get(`dg:session:${res.seller.id}`))!);
    expect(session).toMatchObject({ accessToken: expect.stringMatching(/\.dg-at-\d+$/), refreshToken: expect.stringMatching(/\.dg-rt-\d+$/) });
    expect(session.accessExpiresAt).toBeGreaterThan(Date.now() + 1.9 * 3600_000); // 2 h, from the JWT exp
    expect(await redis.ttl(`dg:session:${res.seller.id}`)).toBeGreaterThan(71 * 3600); // refresh token lifetime
    expect(JSON.stringify(res)).not.toMatch(/dg-at-|dg-rt-|tenant-/);
    expect(res.seller.registration.digicatalog).toBe('registered');
  });

  it('PHONE_NOT_REGISTERED when DigiCatalog has no account for the phone', async () => {
    const phone = newPhone();
    mock.unregistered.add(`+91${phone}`);
    const res = await post('/v1/auth/otp/send', { phone, deviceId: dev });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'PHONE_NOT_REGISTERED', error: { success: false, errorCode: 'GEN_404', message: 'user not found', details: {} } });
  });

  it('CATALOG_REJECTED, not a 500, for an OTP error we do not know', async () => {
    mock.fail.dg = 400;
    const res = await post('/v1/auth/otp/send', { phone: newPhone(), deviceId: dev });
    expect([res.statusCode, code(res)]).toEqual([422, 'CATALOG_REJECTED']);
  });

  it('UPSTREAM_UNAVAILABLE when DigiCatalog is down', async () => {
    mock.fail.dg = 503;
    const res = await post('/v1/auth/otp/send', { phone: newPhone(), deviceId: dev });
    expect(res.statusCode).toBe(503);
    expect(code(res)).toBe('UPSTREAM_UNAVAILABLE');
  });

  it('OTP_INVALID when verified from a different device', async () => {
    const phone = newPhone();
    expect((await post('/v1/auth/otp/send', { phone, deviceId: dev })).statusCode).toBe(200);
    expect(code(await post('/v1/auth/otp/verify', { phone, deviceId: 'other-device-999', otp: OTP }))).toBe('OTP_INVALID');
  });

  it('RATE_LIMITED on the 4th send to one phone', async () => {
    const phone = newPhone();
    for (let i = 0; i < 3; i++) expect((await post('/v1/auth/otp/send', { phone, deviceId: `dev-rl-${i}-xxxx` })).statusCode).toBe(200);
    expect(code(await post('/v1/auth/otp/send', { phone, deviceId: 'dev-rl-9-xxxx' }))).toBe('RATE_LIMITED');
  });

  it('VALIDATION_FAILED with field names for a bad phone', async () => {
    const res = await post('/v1/auth/otp/send', { phone: '12345', deviceId: dev });
    expect(code(res)).toBe('VALIDATION_FAILED');
    expect(Object.keys(res.json().fields)).toContain('phone');
  });

  it('NOT_FOUND as problem+json', async () => {
    expect(code(await app.inject({ url: '/nope' }))).toBe('NOT_FOUND');
  });
});

describe('logout', () => {
  const me = (auth: Record<string, string>) => app.inject({ url: '/v1/me', headers: auth });
  const logout = (auth: Record<string, string>, idem = crypto.randomUUID() as string) =>
    app.inject({ method: 'POST', url: '/v1/auth/logout', headers: { ...auth, 'idempotency-key': idem } });
  const dgSession = (sellerId: string) => redis.get(`dg:session:${sellerId}`);

  it('ends our tokens, refreshed ones included, and the DigiCatalog session', async () => {
    const { auth, refreshToken, seller } = await login();
    const dgToken = JSON.parse((await dgSession(seller.id))!).accessToken;
    const next = (await post('/v1/auth/refresh', { refreshToken, deviceId: dev })).json();
    const res = await logout(auth);
    expect([res.statusCode, res.body]).toEqual([204, '']);
    expect(mock.logoutCalls).toEqual([`Bearer ${dgToken}`]);
    expect(await dgSession(seller.id)).toBeNull();
    expect(code(await me(auth))).toBe('UNAUTHORIZED');
    expect(code(await me({ authorization: `Bearer ${next.accessToken}` }))).toBe('UNAUTHORIZED');
    expect(code(await post('/v1/auth/refresh', { refreshToken: next.refreshToken, deviceId: dev }))).toBe('REFRESH_TOKEN_INVALID');
  });

  it('a retry gets 204 again, and a late one does not end a newer sign-in', async () => {
    const phone = newPhone();
    const old = await login(phone);
    expect((await logout(old.auth, 'retry-key-1')).statusCode).toBe(204);
    expect((await logout(old.auth, 'retry-key-1')).statusCode).toBe(204);
    const fresh = await login(phone);
    expect((await logout(old.auth)).statusCode).toBe(204);
    expect(mock.logoutCalls).toHaveLength(1);
    expect((await me(fresh.auth)).statusCode).toBe(200);
    expect(await dgSession(fresh.seller.id)).not.toBeNull();
  });

  it('still logs out here when DigiCatalog is down', async () => {
    const { auth, seller } = await login();
    mock.fail.dg = 400;
    expect((await logout(auth)).statusCode).toBe(204);
    expect(mock.logoutCalls).toHaveLength(1);
    expect(await dgSession(seller.id)).toBeNull();
    expect(code(await me(auth))).toBe('UNAUTHORIZED');
  });

  it('UNAUTHORIZED without a token', async () => {
    expect(code(await logout({}))).toBe('UNAUTHORIZED');
  });
});
