// Local stand-in for DigiCatalog's login endpoints, matching apps/api/src/integrations/digicatalog/ASSUMPTIONS.md.
// Started by `pnpm dev` on :4100. No SMS is sent: the OTP is always 123456. Every phone has an account,
// except numbers ending 0000 (to try PHONE_NOT_REGISTERED).
// Point DIGICATALOG_BASE_URL at https://dev-digicatalog.ondc.tech/catalog/api/v1 to use the real thing.
import { createServer } from 'node:http';

const OTP = '123456';
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (sub: string, ttlSec: number) => `${b64({ alg: 'none' })}.${b64({ sub, exp: Math.floor(Date.now() / 1000) + ttlSec })}.mock`;
const ok = (data: object) => [200, { success: true, message: 'OK', data }] as const;
const fail = (status: number, errorCode: string, message: string) => [status, { success: false, message, errorCode, details: {} }] as const;
const session = (userId: string) =>
  ok({ token: jwt(userId, 2 * 3600), refresh_token: jwt(userId, 72 * 3600), roles: ['seller'], permissions: null, user: { id: userId } });
const userId = (phone: string) => `mock-user-${phone}`;

const routes: Record<string, (body: any) => readonly [number, object]> = {
  '/auth/otp/start': ({ phone }) => (String(phone).endsWith('0000') ? fail(404, 'GEN_404', 'user not found') : ok({ channel: 'sms', status: 'otp_sent' })),
  '/auth/otp/verify': ({ phone, code }) => (code === OTP ? session(userId(phone)) : fail(401, 'AUTH_000', 'invalid or expired code')),
  '/auth/refresh': () => session('mock-user-refreshed'),
};

createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const route = req.method === 'POST' ? routes[req.url ?? ''] : undefined;
  const [status, body] = route ? route(JSON.parse(raw || '{}')) : fail(404, 'GEN_404', 'not found');
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}).listen(4100, () => console.log('mock DigiCatalog on :4100 (OTP 123456)'));
