import { randomInt } from 'node:crypto';
import { expect } from 'vitest';
import { buildApp } from '../src/app';

export const app = buildApp();
export const OTP = '123456';
// Random, not time-based: test files run in parallel workers and must not share a phone or device.
export const newPhone = () => `9${randomInt(100_000_000, 1_000_000_000)}`;
export const newDevice = () => `device-${crypto.randomUUID()}`;
export const code = (res: { json(): any }) => res.json().code;

export function post(url: string, payload: object, headers: Record<string, string> = {}) {
  return app.inject({ method: 'POST', url, payload, headers: { 'idempotency-key': crypto.randomUUID(), ...headers } });
}

export async function login(phone = newPhone(), deviceId = newDevice()) {
  expect((await post('/v1/auth/otp/send', { phone, deviceId })).statusCode).toBe(200);
  const res = await post('/v1/auth/otp/verify', { phone, deviceId, otp: OTP, language: 'hi' });
  expect(res.statusCode).toBe(200);
  const body = res.json();
  return { ...body, auth: { authorization: `Bearer ${body.accessToken}` } };
}
