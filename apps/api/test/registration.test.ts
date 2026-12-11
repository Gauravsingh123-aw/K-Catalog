import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { app, code, login, mock, newDevice, newPhone, post } from './helpers';
import { db } from '../src/db';
import { auditLog, outbox, sellers } from '../src/db/schema';
import { relayOutbox } from '../src/jobs/outbox-relay';
import { redis } from '../src/redis';

beforeEach(async () => {
  await db.delete(outbox);
  mock.reset();
});

const getMe = (auth: Record<string, string>) => app.inject({ url: '/v1/me', headers: auth });

describe('seller registration', () => {
  it('DigiCatalog knows the seller from sign-in; register queues Cosbo, relay stores seller_app_key', async () => {
    const { seller, auth } = await login();
    expect(seller.registration).toEqual({ digicatalog: 'registered', sellerApp: 'not_started' });
    const res = await post('/v1/sellers/register', { name: 'Ramesh', language: 'hi', pincode: '110001' }, auth);
    expect(res.statusCode).toBe(202);
    expect(res.json().registration).toEqual({ digicatalog: 'registered', sellerApp: 'pending' });

    expect(await relayOutbox()).toBe(1);

    expect(mock.sent.cosbo).toEqual([{ body: { name: 'Ramesh', phone: seller.phone, pincode: '110001' }, idem: seller.id }]);
    const [row] = await db.select().from(sellers).where(eq(sellers.id, seller.id));
    expect(row).toMatchObject({ dgTenantId: `tenant-${seller.phone}`, sellerAppKey: `cosbo-${seller.phone}` });
    expect((await getMe(auth)).json().registration).toEqual({ digicatalog: 'registered', sellerApp: 'registered' });

    const audits = await db.select().from(auditLog).where(eq(auditLog.target, `seller:${seller.id}`));
    expect(audits.map((a) => a.action).sort()).toEqual(['seller.registration_submitted', 'seller.seller_app_key_set']);
  });

  it('a failing Cosbo call retries with backoff', async () => {
    const { seller, auth } = await login();
    mock.fail.cosbo = 503;
    await post('/v1/sellers/register', { name: 'Sita' }, auth);
    await relayOutbox();
    const [cos] = await db.select().from(outbox);
    expect(cos).toMatchObject({ kind: 'cosbo.register_seller', status: 'pending', attempts: 1 });
    expect(cos!.lastError).toContain('503');
    expect(cos!.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    expect((await getMe(auth)).json().registration).toEqual({ digicatalog: 'registered', sellerApp: 'pending' });

    mock.fail.cosbo = 0;
    await db.update(outbox).set({ nextAttemptAt: new Date(0) }).where(eq(outbox.id, cos!.id));
    await relayOutbox();
    const [row] = await db.select().from(sellers).where(eq(sellers.id, seller.id));
    expect(row!.sellerAppKey).toBe(`cosbo-${seller.phone}`);
  });

  it('SELLER_ALREADY_REGISTERED on a second registration', async () => {
    const { auth } = await login();
    await post('/v1/sellers/register', { name: 'A' }, auth);
    expect(code(await post('/v1/sellers/register', { name: 'B' }, auth))).toBe('SELLER_ALREADY_REGISTERED');
  });

  it('UNAUTHORIZED without a token, VALIDATION_FAILED on a bad pincode', async () => {
    expect(code(await post('/v1/sellers/register', { name: 'A' }))).toBe('UNAUTHORIZED');
    const { auth } = await login();
    expect(code(await post('/v1/sellers/register', { name: 'A', pincode: '012' }, auth))).toBe('VALIDATION_FAILED');
  });
});

describe('idempotency', () => {
  it('IDEMPOTENCY_KEY_REQUIRED when the header is missing, sign-in included', async () => {
    const res = await app.inject({ method: 'POST', url: '/v1/auth/otp/send', payload: { phone: newPhone(), deviceId: newDevice() } });
    expect(code(res)).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('a retried verify with the same key returns the same tokens (2G retry)', async () => {
    const phone = newPhone(), deviceId = newDevice(), key = { 'idempotency-key': crypto.randomUUID() };
    await post('/v1/auth/otp/send', { phone, deviceId });
    const first = await post('/v1/auth/otp/verify', { phone, deviceId, otp: '123456' }, key);
    const retry = await post('/v1/auth/otp/verify', { phone, deviceId, otp: '123456' }, key);
    expect(retry.statusCode).toBe(200);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.json().refreshToken).toBe(first.json().refreshToken);
  });

  it('a retried register does not queue twice', async () => {
    const { auth } = await login();
    const headers = { ...auth, 'idempotency-key': crypto.randomUUID() };
    const a = await post('/v1/sellers/register', { name: 'R' }, headers);
    const b = await post('/v1/sellers/register', { name: 'R' }, headers);
    expect(b.statusCode).toBe(202);
    expect(b.body).toBe(a.body);
    expect(await db.select().from(outbox)).toHaveLength(1);
  });

  it('IDEMPOTENCY_KEY_REUSED with a different body', async () => {
    const key = { 'idempotency-key': crypto.randomUUID() };
    await post('/v1/auth/otp/send', { phone: newPhone(), deviceId: newDevice() }, key);
    expect(code(await post('/v1/auth/otp/send', { phone: newPhone(), deviceId: newDevice() }, key))).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('IDEMPOTENCY_IN_PROGRESS while the first request is still running', async () => {
    const payload = { phone: newPhone(), deviceId: newDevice() };
    const k = crypto.randomUUID();
    const { createHash } = await import('node:crypto');
    // phone is normalised before hashing, as the hook sees the parsed body
    const fp = createHash('sha256').update(JSON.stringify({ phone: `+91${payload.phone}`, deviceId: payload.deviceId })).digest('hex');
    await redis.set(`idem:POST:/v1/auth/otp/send:anon:${k}`, JSON.stringify({ fp }), 'EX', 60);
    expect(code(await post('/v1/auth/otp/send', payload, { 'idempotency-key': k }))).toBe('IDEMPOTENCY_IN_PROGRESS');
  });

  it('an error is not stored: retrying the same key runs again', async () => {
    const phone = newPhone(), deviceId = newDevice(), key = { 'idempotency-key': crypto.randomUUID() };
    expect(code(await post('/v1/auth/otp/verify', { phone, deviceId, otp: '123456' }, key))).toBe('OTP_EXPIRED');
    await post('/v1/auth/otp/send', { phone, deviceId });
    expect((await post('/v1/auth/otp/verify', { phone, deviceId, otp: '123456' }, key)).statusCode).toBe(200);
  });
});
