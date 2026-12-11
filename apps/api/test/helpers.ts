import { randomInt } from 'node:crypto';
import { expect } from 'vitest';
import { MockAgent, setGlobalDispatcher } from 'undici';
import { buildApp } from '../src/app';

export const app = buildApp();
export const OTP = '123456'; // the mock DigiCatalog accepts this; see `mock` below
// Random, not time-based: test files run in parallel workers and must not share a phone or device.
export const newPhone = () => `9${randomInt(100_000_000, 1_000_000_000)}`;
export const newDevice = () => `device-${crypto.randomUUID()}`;
export const code = (res: { json(): any }) => res.json().code;

export function post(url: string, payload: object, headers: Record<string, string> = {}) {
  // Random client IP per request: OTP sends are also rate-limited per IP (20 / 10 min).
  const remoteAddress = `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`;
  return app.inject({ method: 'POST', url, payload, remoteAddress, headers: { 'idempotency-key': crypto.randomUUID(), ...headers } });
}

export async function login(phone = newPhone(), deviceId = newDevice()) {
  expect((await post('/v1/auth/otp/send', { phone, deviceId })).statusCode).toBe(200);
  const res = await post('/v1/auth/otp/verify', { phone, deviceId, otp: OTP, language: 'hi' });
  expect(res.statusCode).toBe(200);
  const body = res.json();
  return { ...body, auth: { authorization: `Bearer ${body.accessToken}` } };
}

// Stand-ins for DigiCatalog (OTP sign-in, token refresh) and Cosbo (`POST /v1/sellers`), installed for
// every test file. Set fail.<system> to a status code to make every call to it fail.
// DigiCatalog verify: OTP 123456 passes; 111111 -> OTP_EXPIRED; 222222 -> OTP_ATTEMPTS_EXCEEDED; else OTP_INVALID.
// DigiCatalog refresh: 401 for a token in deadRefreshTokens, otherwise a new rotated pair.
const DG = 'http://digicatalog.test';
const DG_ACCESS_TTL_SEC = 72 * 60 * 60;
let n = 0;
const issued = (extra: object = {}) => ({ access_token: `dg-at-${++n}`, refresh_token: `dg-rt-${n}`, expires_in: DG_ACCESS_TTL_SEC, ...extra });

export const mock = {
  sent: { cosbo: [] as { body: any; idem: string }[] },
  refreshCalls: [] as string[],
  deadRefreshTokens: new Set<string>(),
  fail: { dg: 0, cosbo: 0 },
  reset() {
    mock.sent = { cosbo: [] };
    mock.refreshCalls = [];
    mock.deadRefreshTokens.clear();
    mock.fail = { dg: 0, cosbo: 0 };
  },
};

const agent = new MockAgent();
agent.disableNetConnect();
setGlobalDispatcher(agent);
const reply = (origin: string, path: string, fn: (body: any, headers: Record<string, string>) => { statusCode: number; data: object }) =>
  agent.get(origin).intercept({ path, method: 'POST' }).reply((o) => fn(JSON.parse(String(o.body)), o.headers as Record<string, string>)).persist();

const dg = (fn: (body: any) => { statusCode: number; data: object }) => (body: any) =>
  mock.fail.dg ? { statusCode: mock.fail.dg, data: {} } : fn(body);
reply(DG, '/v1/auth/otp/send', dg(() => ({ statusCode: 200, data: {} })));
reply(DG, '/v1/auth/otp/verify', dg(({ phone, otp }) => {
  if (otp === OTP) return { statusCode: 200, data: issued({ tenant_id: `tenant-${phone}` }) };
  const code = { '111111': 'OTP_EXPIRED', '222222': 'OTP_ATTEMPTS_EXCEEDED' }[otp as string] ?? 'OTP_INVALID';
  return { statusCode: 400, data: { code } };
}));
reply(DG, '/v1/auth/token/refresh', dg(({ refresh_token }) => {
  mock.refreshCalls.push(refresh_token);
  return mock.deadRefreshTokens.has(refresh_token) ? { statusCode: 401, data: {} } : { statusCode: 200, data: issued() };
}));
reply('http://cosbo.test', '/v1/sellers', (body, headers) => {
  mock.sent.cosbo.push({ body, idem: headers['idempotency-key']! });
  if (mock.fail.cosbo) return { statusCode: mock.fail.cosbo, data: {} };
  return { statusCode: 201, data: { seller_id: `cosbo-${body.phone}` } };
});
