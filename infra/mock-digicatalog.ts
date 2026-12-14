// Local stand-in for DigiCatalog's login and add-product endpoints, matching apps/api/src/integrations/digicatalog/ASSUMPTIONS.md.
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
  '/users/logout': () => ok({}),
};

// Add product via images. Every photo run ends in one held product (q-1) after two polls; saving or submitting
// always works. Multipart calls are parsed and their part names printed, so you can see what the backend sent.
const ratio = (passed: number, total: number) => ({ passed, total, ratio: passed / total });
const quality = (product: any) => {
  const complete = Boolean(product?.net_weight);
  const failed = complete ? [] : [{ rule_id: 'mock', field: 'net_weight', component: 'completeness', rule_type: 'required', detail: 'Required' }];
  return { score: complete ? 100 : 80, completeness: ratio(complete ? 5 : 4, 5), correctness: ratio(5, 5), compliance: ratio(1, 1), hard_block: false, failed, advisory: [] };
};
const photo = { url: 'dgc-public-images/media/mock/front.jpg', role: 'primary' };
let polls = 0;
const held = (tenant: string) => ({
  quarantine_id: 'q-1', tenant_id: tenant, message_id: 'mock-message', run_id: 'mock-run', claim_fetch: true, image_refs: [photo], media: [photo],
  canonical: { title: 'Desi Ghee', brand_name: 'Kisan', category: 'Grocery', sub_category: 'Ghee' },
  validation_errors: [{ field: 'cqi', code: 'CQI_BELOW_THRESHOLD', detail: 'completeness 4/5' }],
});
const ai = (result: object) => [200, { request_id: 'mock', status: 'success', result }] as const;
const catalog: Record<string, (body: any, tenant: string) => readonly [number, object]> = {
  'POST /intelligence/product-extract': () => ai({ product: { Product_Name: 'Desi Ghee', Brand: 'Kisan', Category: 'Grocery', Sub_Category: { Electronics: 'Not Applicable', Grocery: 'Ghee' } } }),
  'POST /intelligence/image-tagging': () => ai({ tags: ['ghee', 'jar'] }),
  'POST /intelligence/claim-extraction': () => ai({ claims: [{ claim_name: 'High protein', claim_category: 'Nutritional Claims' }] }),
  'POST /intelligence/text-enhancement': ({ input }) => ai({ value: input.field_type === 'list' ? ['Pure', 'Fresh'] : 'Pure Desi Ghee' }),
  'POST /intelligence/image-enhancement': () => ai({ image_base64: 'AAAA', mime_type: 'image/png' }),
  'GET /backoffice/categories': () => ok([{ id: '10', name: 'Electronics' }, { id: '20', name: 'Grocery' }]),
  'GET /backoffice/categories/sub': () => ok([{ id: '201', name: 'Ghee' }, { id: '202', name: 'Honey' }]),
  'GET /backoffice/brands': () => ok([{ id: 'brnd_1', name: 'Kisan' }]),
  'GET /backoffice/claim-categories': () => ok({ 'Nutritional Claims': ['High protein', 'Low sugar'] }),
  'POST /backoffice/category-templates': () => ok({ physical: { net_weight: { is_applicable: true, mandatory: 1, type: 'number' } } }),
  'POST /distribution/catalog/dedup': () => ok([]),
  'POST /intake/brand': () => [200, { brand_id: 'brnd_2' }],
  'POST /intake/images': () => ((polls = 0), [200, { group_id: 'mock-run' }]),
  'GET /intake/jobs/mock-run': () => [200, { job_id: 'mock-run', state: ++polls > 2 ? 'completed' : 'running', total_items: 1, done_items: polls > 2 ? 1 : 0 }],
  'GET /backoffice/reconcile': () => ok([]),
  'GET /intake/quarantine': (_b, tenant) => [200, { entries: [held(tenant)] }],
  'GET /intake/quarantine/q-1': (_b, tenant) => [200, held(tenant)],
  'POST /intake/quality/score': (product) => ok(quality(product)),
  'POST /intake/product': () => ok({ run_id: 'mock-save' }),
  'POST /intake/products': () => ok({ run_id: 'mock-variants' }),
};
const sub = (auth = '') => JSON.parse(Buffer.from(auth.split('.')[1] ?? '', 'base64url').toString() || '{}').sub as string | undefined;

createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks);
  const path = (req.url ?? '').split('?')[0]!;
  const type = req.headers['content-type'] ?? '';
  let body: any = {};
  if (type.startsWith('multipart/')) {
    const form = await new Response(raw, { headers: { 'content-type': type } }).formData();
    body = Object.fromEntries([...form].map(([k, v]) => [k, typeof v === 'string' ? v : `<${v.name}, ${v.type}, ${v.size} bytes>`]));
    console.log(path, body);
  } else if (raw.length) body = JSON.parse(raw.toString());
  const login = req.method === 'POST' ? routes[path] : undefined;
  const call = catalog[`${req.method} ${path}`];
  const tenant = sub(req.headers.authorization);
  const [status, reply] = login ? login(body) : !call ? fail(404, 'GEN_404', 'not found') : tenant ? call(body, tenant) : fail(401, 'AUTH_001', 'unauthorized');
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
}).listen(4100, () => console.log('mock DigiCatalog on :4100 (OTP 123456)'));
