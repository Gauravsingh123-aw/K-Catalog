import { randomInt } from 'node:crypto';
import { expect } from 'vitest';
import { FormData, MockAgent, setGlobalDispatcher } from 'undici';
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

// Stand-ins for DigiCatalog (contract: integrations/digicatalog/ASSUMPTIONS.md) and Cosbo (`POST /v1/sellers`),
// installed for every test file. Set fail.<system> to a status code to make every call to it fail.
// DigiCatalog otp/start: 404 GEN_404 for a phone in `unregistered`.
// DigiCatalog otp/verify: OTP 123456 passes; 222222 -> too many attempts; else 401 AUTH_000.
// DigiCatalog refresh: 401 for a token in deadRefreshTokens or without a bearer, otherwise a new rotated pair.
const DG = 'http://digicatalog.test';
let n = 0;
// Unsigned JWT: the backend only reads `exp`, it does not verify DigiCatalog's signature.
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (prefix: string, ttlSec: number) => `${b64({ alg: 'none' })}.${b64({ sub: prefix, exp: Math.floor(Date.now() / 1000) + ttlSec })}.${prefix}`;
const session = (userId: string) => {
  const i = ++n;
  return { success: true, message: 'OK', data: { token: jwt(`dg-at-${i}`, 2 * 3600), refresh_token: jwt(`dg-rt-${i}`, 72 * 3600), roles: ['seller'], permissions: null, user: { id: userId } } };
};
const dgError = (statusCode: number, errorCode: string, message: string) => ({ statusCode, data: { success: false, message, errorCode, details: {} } });

export const mock = {
  sent: { cosbo: [] as { body: any; idem: string }[] },
  refreshCalls: [] as string[],
  logoutCalls: [] as string[], // bearer tokens
  deadRefreshTokens: new Set<string>(),
  unregistered: new Set<string>(),
  fail: { dg: 0, cosbo: 0 },
  reset() {
    mock.sent = { cosbo: [] };
    mock.refreshCalls = [];
    mock.logoutCalls = [];
    mock.deadRefreshTokens.clear();
    mock.unregistered.clear();
    mock.fail = { dg: 0, cosbo: 0 };
  },
};

const agent = new MockAgent();
agent.disableNetConnect();
setGlobalDispatcher(agent);
const reply = (origin: string, path: string, fn: (body: any, headers: Record<string, string>) => { statusCode: number; data: object }) =>
  agent.get(origin).intercept({ path, method: 'POST' }).reply((o) => fn(JSON.parse(String(o.body)), o.headers as Record<string, string>)).persist();

const dg = (fn: (body: any, headers: Record<string, string>) => { statusCode: number; data: object }) => (body: any, headers: Record<string, string>) =>
  mock.fail.dg ? { statusCode: mock.fail.dg, data: {} } : fn(body, headers);
reply(DG, '/auth/otp/start', dg(({ phone, purpose }) => {
  if (purpose !== 'login') return dgError(400, 'GEN_400', 'purpose is required');
  if (mock.unregistered.has(phone)) return dgError(404, 'GEN_404', 'user not found');
  return { statusCode: 200, data: { success: true, message: 'OK', data: { channel: 'sms', status: 'otp_sent' } } };
}));
reply(DG, '/auth/otp/verify', dg(({ phone, code }) => {
  if (code === OTP) return { statusCode: 200, data: session(`tenant-${phone}`) };
  if (code === '222222') return dgError(400, 'AUTH_000', 'too many attempts; try again in 5 minutes');
  return dgError(401, 'AUTH_000', 'invalid or expired code');
}));
reply(DG, '/auth/refresh', dg(({ refresh_token }, headers) => {
  mock.refreshCalls.push(refresh_token);
  if (!headers.authorization?.startsWith('Bearer ') || mock.deadRefreshTokens.has(refresh_token)) return dgError(401, 'AUTH_001', 'invalid refresh token');
  return { statusCode: 200, data: session('tenant-refreshed') };
}));

agent.get(DG).intercept({ path: '/users/logout', method: 'POST' }).reply((o) => {
  mock.logoutCalls.push(String((o.headers as Record<string, string>).authorization));
  return { statusCode: mock.fail.dg || 200, data: { success: !mock.fail.dg, message: '' } };
}).persist();

// DigiCatalog add-product calls: a test sets dgCatalog['METHOD /path'] to the JSON (or { status, body }) to answer with;
// anything not set is a 404. Every call is recorded with its query, parsed body and bearer token.
export type DgCall = { call: string; query: Record<string, string>; body: any; auth: string; idem?: string };
export const dgCalls: DgCall[] = [];
export const dgCatalog: Record<string, unknown> = {};
for (const method of ['GET', 'POST'] as const) {
  agent.get(DG).intercept({ path: (p) => /^\/(intelligence|backoffice|distribution|intake)\//.test(p), method }).reply((o) => {
    const u = new URL(o.path, DG);
    const headers = o.headers as Record<string, string>;
    const body = o.body instanceof FormData ? Object.fromEntries(o.body) : o.body ? JSON.parse(String(o.body)) : undefined;
    const call = `${method} ${u.pathname}`;
    dgCalls.push({ call, query: Object.fromEntries(u.searchParams), body, auth: headers.authorization!, idem: headers['idempotency-key'] });
    const answer = dgCatalog[call] as any;
    if (answer === undefined) return { statusCode: 404, data: { success: false, errorCode: 'GEN_404', message: 'not found' } };
    return answer.status ? { statusCode: answer.status, data: answer.body ?? {} } : { statusCode: 200, data: answer };
  }).persist();
}
reply('http://cosbo.test', '/v1/sellers', (body, headers) => {
  mock.sent.cosbo.push({ body, idem: headers['idempotency-key']! });
  if (mock.fail.cosbo) return { statusCode: mock.fail.cosbo, data: {} };
  return { statusCode: 201, data: { seller_id: `cosbo-${body.phone}` } };
});
