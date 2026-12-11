// Local stand-in for DigiCatalog's sign-in endpoints, matching apps/api/src/integrations/digicatalog/ASSUMPTIONS.md.
// Started by `pnpm dev` on :4100. No SMS is sent: the OTP is always 123456.
// Point DIGICATALOG_BASE_URL at DigiCatalog staging instead to use the real thing.
import { createServer } from 'node:http';

const OTP = '123456';
const ACCESS_TTL_SEC = 72 * 60 * 60;
let n = 0;
const tokens = () => ({ access_token: `mock-at-${++n}`, refresh_token: `mock-rt-${n}`, expires_in: ACCESS_TTL_SEC });

const routes: Record<string, (body: any) => [number, object]> = {
  '/v1/auth/otp/send': () => [200, {}],
  '/v1/auth/otp/verify': ({ phone, otp }) =>
    otp === OTP ? [200, { tenant_id: `mock-tenant-${phone}`, ...tokens() }] : [400, { code: 'OTP_INVALID' }],
  '/v1/auth/token/refresh': () => [200, tokens()],
};

createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const route = req.method === 'POST' ? routes[req.url ?? ''] : undefined;
  const [status, body] = route ? route(JSON.parse(raw || '{}')) : [404, { code: 'NOT_FOUND' }];
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}).listen(4100, () => console.log('mock DigiCatalog on :4100 (OTP 123456)'));
