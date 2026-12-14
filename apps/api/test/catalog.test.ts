import { connect, type AddressInfo } from 'node:net';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { buildApp } from '../src/app';
import { app, code, dgCalls, dgCatalog, login, mock, post } from './helpers';
import { db } from '../src/db';
import { auditLog } from '../src/db/schema';
import { redis } from '../src/redis';
import { scrub } from '../src/log';
import { saveDgSession } from '../src/integrations/digicatalog/session';

beforeEach(() => {
  mock.reset();
  dgCalls.length = 0;
  for (const k of Object.keys(dgCatalog)) delete dgCatalog[k];
});

type Auth = Record<string, string>;
const uuid = () => crypto.randomUUID();
const get = (url: string, auth: Auth) => app.inject({ url, headers: auth });
const jpeg = (content = 'jpeg-bytes') => new File([content], 'IMG_private_name.jpg', { type: 'image/jpeg' });

// Sends a real multipart body. Arrays of files repeat the part; objects go as JSON text.
async function form(method: 'POST' | 'PUT', url: string, parts: Record<string, unknown>, auth: Auth, key = uuid()) {
  const f = new FormData();
  for (const [k, v] of Object.entries(parts)) {
    if (Array.isArray(v) && v[0] instanceof File) v.forEach((x) => f.append(k, x));
    else f.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  const r = new Response(f);
  return app.inject({ method, url, payload: Buffer.from(await r.arrayBuffer()), headers: { ...auth, 'idempotency-key': key, 'content-type': r.headers.get('content-type')! } });
}
const call = (name: string) => dgCalls.filter((c) => c.call === name);
const payload = (name: string) => JSON.parse(call(name)[0]!.body.payload);

const ratio = (passed: number, total: number) => ({ passed, total, ratio: passed / total });
const score = (value: number, passed = 5) => ({
  success: true,
  data: { score: value, completeness: ratio(passed, 5), correctness: ratio(1, 1), compliance: ratio(1, 1), hard_block: false, failed: value < 100 ? [{ rule_id: 'r', field: 'net_weight', component: 'completeness', detail: 'Required' }] : [], advisory: [] },
});
const held = (tenant: string) => ({
  quarantine_id: 'q-7', tenant_id: tenant, message_id: 'held-message', run_id: 'run-1', claim_fetch: true,
  canonical: { title: 'Ghee', net_weight: null, images: 'x' }, image_refs: [{ url: 'a.jpg', role: 'primary' }], validation_errors: [{ field: 'cqi', code: 'LOW', detail: '4/5' }],
});
const tenant = (seller: { phone: string }) => `tenant-${seller.phone}`;

describe('tokens', () => {
  it("uses the seller's DigiCatalog token from Redis, never ours, and never returns it", async () => {
    const { seller, auth } = await login();
    dgCatalog['GET /backoffice/categories'] = { success: true, data: [{ id: '20', name: 'Grocery', slug: 'grocery' }] };
    const res = await get('/v1/catalog/categories', auth);
    expect(res.json()).toEqual({ categories: [{ id: '20', name: 'Grocery' }] });
    const { accessToken } = JSON.parse((await redis.get(`dg:session:${seller.id}`))!);
    expect(dgCalls[0]!.auth).toBe(`Bearer ${accessToken}`);
    expect(dgCalls[0]!.auth).not.toBe(auth.authorization);
  });

  it('UNAUTHORIZED without our token; DIGICATALOG_SESSION_EXPIRED when the DigiCatalog session is gone or refused', async () => {
    expect(code(await get('/v1/catalog/categories', {}))).toBe('UNAUTHORIZED');
    const { seller, auth } = await login();
    dgCatalog['GET /backoffice/categories'] = { status: 401 };
    expect(code(await get('/v1/catalog/categories', auth))).toBe('DIGICATALOG_SESSION_EXPIRED');
    await redis.del(`dg:session:${seller.id}`);
    const res = await get('/v1/catalog/categories', auth);
    expect([res.statusCode, code(res)]).toEqual([401, 'DIGICATALOG_SESSION_EXPIRED']);
  });

  it('DigiCatalog errors: 4xx -> CATALOG_REJECTED with its message, 404 -> NOT_FOUND, 5xx -> UPSTREAM_UNAVAILABLE', async () => {
    const { auth } = await login();
    dgCatalog['GET /backoffice/categories'] = { status: 400, body: { message: 'nope' } };
    expect((await get('/v1/catalog/categories', auth)).json()).toMatchObject({ status: 422, code: 'CATALOG_REJECTED', detail: 'nope' });
    dgCatalog['GET /backoffice/categories'] = { status: 503 };
    expect(code(await get('/v1/catalog/categories', auth))).toBe('UPSTREAM_UNAVAILABLE');
    expect(code(await get('/v1/products/runs/unknown', auth))).toBe('NOT_FOUND');
  });

  it("sends DigiCatalog's whole error reply as `error`", async () => {
    const { auth, seller } = await login();
    const answer = async (status: number, body: object) => {
      dgCatalog['GET /backoffice/categories'] = { status, body };
      return (await get('/v1/catalog/categories', auth)).json();
    };
    const body = { success: false, errorCode: 'GEN_003', message: 'logo is required', details: { logo: ['missing'] }, trace: 't-1' };
    expect(await answer(400, body)).toEqual({ type: 'urn:kisan:error:CATALOG_REJECTED', title: expect.any(String), status: 422, code: 'CATALOG_REJECTED', detail: 'logo is required', error: body });
    expect(await answer(200, body)).toMatchObject({ code: 'CATALOG_REJECTED', error: body }); // success: false on a 2xx
    expect(await answer(404, body)).toMatchObject({ code: 'NOT_FOUND', error: body });
    expect(await answer(401, body)).toMatchObject({ code: 'DIGICATALOG_SESSION_EXPIRED', error: body });
    expect(await answer(500, body)).toMatchObject({ code: 'UPSTREAM_UNAVAILABLE', error: body });
    // a refused token refresh, one level down
    await saveDgSession(seller.id, { accessToken: 'a', refreshToken: 'dead', accessExpiresAt: 0 });
    mock.deadRefreshTokens.add('dead');
    expect((await get('/v1/catalog/categories', auth)).json()).toMatchObject({ code: 'DIGICATALOG_SESSION_EXPIRED', error: { errorCode: 'AUTH_001' } });
    // our own errors have none
    expect((await get('/v1/catalog/categories', {})).json()).not.toHaveProperty('error');
  });
});

describe('review step', () => {
  it('extract: forwards the photos under neutral names and picks the sub-category of the category', async () => {
    const { auth } = await login();
    dgCatalog['POST /intelligence/product-extract'] = { status: 200, body: { status: 'success', result: { product: { Product_Name: 'Ghee', Brand: 'Not Applicable', Category: 'Grocery', Sub_Category: { Electronics: 'Not Applicable', Grocery: 'Ghee' } } } } };
    const res = await form('POST', '/v1/catalog/ai/extract', { photos: [jpeg()] }, auth);
    expect(res.json()).toEqual({ name: 'Ghee', brand: null, category: 'Grocery', subCategory: 'Ghee' });
    const file = dgCalls[0]!.body.files as File;
    expect([file.name, file.type, await file.text()]).toEqual(['photo-1.jpg', 'image/jpeg', 'jpeg-bytes']);
  });

  it('an empty extraction is not an error', async () => {
    const { auth } = await login();
    dgCatalog['POST /intelligence/product-extract'] = { status: 200, body: { status: 'success', result: null } };
    expect((await form('POST', '/v1/catalog/ai/extract', { photos: [jpeg()] }, auth)).json()).toEqual({ name: null, brand: null, category: null, subCategory: null });
  });

  it('rejects non-images, missing photos, broken multipart and oversized bodies', async () => {
    const { auth } = await login();
    const url = '/v1/catalog/ai/extract';
    expect(code(await form('POST', url, { photos: [new File(['x'], 'a.svg', { type: 'image/svg+xml' })] }, auth))).toBe('VALIDATION_FAILED');
    expect(code(await form('POST', url, { other: 'x' }, auth))).toBe('VALIDATION_FAILED');
    const broken = { ...auth, 'idempotency-key': uuid(), 'content-type': 'multipart/form-data; boundary=x' };
    expect(code(await app.inject({ method: 'POST', url, payload: 'junk', headers: broken }))).toBe('VALIDATION_FAILED');
    expect(code(await form('POST', url, { photos: [jpeg('x'.repeat(16 * 1024 * 1024))] }, auth))).toBe('PAYLOAD_TOO_LARGE');
    expect(dgCalls).toEqual([]);
  });

  it('an upload the app breaks off is not reported as a DigiCatalog outage', async () => {
    const { auth } = await login();
    const live = buildApp();
    const codes: string[] = [];
    live.addHook('onSend', async (_req, _reply, payload) => void codes.push(JSON.parse(String(payload)).code));
    await live.listen({ port: 0, host: '127.0.0.1' });
    const socket = connect((live.server.address() as AddressInfo).port, '127.0.0.1');
    const head = ['POST /v1/catalog/ai/extract HTTP/1.1', 'host: x', `authorization: ${auth.authorization}`, 'content-type: multipart/form-data; boundary=b', 'content-length: 5000'];
    socket.write(`${head.join('\r\n')}\r\n\r\n--b\r\n`, () => setTimeout(() => socket.destroy(), 50));
    await vi.waitFor(() => expect(codes).toEqual(['VALIDATION_FAILED']), 3000);
    await live.close();
  });

  it('brand: only an exact name counts; a missing one is created with the name alone', async () => {
    const { auth } = await login();
    dgCatalog['GET /backoffice/brands'] = { success: true, data: [{ id: 'b1', name: 'Parle Mango Bite' }, { id: 'b2', name: 'PARLE' }] };
    expect((await get('/v1/brands?name=Parle', auth)).json()).toEqual({ brand: { id: 'b2', name: 'PARLE' } });
    expect((await get('/v1/brands?name=Parl', auth)).json()).toEqual({ brand: null });
    dgCatalog['POST /intake/brand'] = { brand_id: 'b9' };
    const res = await post('/v1/brands', { name: 'Kisan' }, auth);
    expect([res.statusCode, res.json()]).toEqual([201, { id: 'b9', name: 'Kisan' }]);
    expect(call('POST /intake/brand')[0]!.body).toEqual({ name: 'Kisan' });
  });

  it('duplicates: leaves out blank filters, treats null data as no match', async () => {
    const { auth } = await login();
    dgCatalog['POST /distribution/catalog/dedup'] = { success: true, data: null };
    expect((await get('/v1/catalog/duplicates?title=Ghee', auth)).json()).toEqual({ matches: [] });
    expect(dgCalls[0]!.body).toEqual({ q: 'Ghee' });
  });
});

describe('photo run', () => {
  it('uploads the photos with the tenant; a retry with a new multipart boundary replays instead of uploading twice', async () => {
    const { seller, auth } = await login();
    dgCatalog['POST /intake/images'] = { group_id: 'run-1' };
    const key = uuid();
    const parts = { categoryId: '20', photos: [jpeg('one'), jpeg('two')] };
    const first = await form('POST', '/v1/products', parts, auth, key);
    expect([first.statusCode, first.json()]).toEqual([202, { runId: 'run-1' }]);
    expect((await form('POST', '/v1/products', parts, auth, key)).headers['idempotent-replayed']).toBe('true');
    expect(call('POST /intake/images')).toHaveLength(1);
    expect(dgCalls[0]).toMatchObject({ idem: key, body: { tenant_id: tenant(seller), category_id: '20' } });
    expect([dgCalls[0]!.body['images[0]'].name, dgCalls[0]!.body['images[1]'].name]).toEqual(['photo-1.jpg', 'photo-2.jpg']);
    // Same key, other photos: refused, so file content is part of the fingerprint.
    expect(code(await form('POST', '/v1/products', { ...parts, photos: [jpeg('three')] }, auth, key))).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('polling: processing -> ready, passed product first, then held', async () => {
    const { seller, auth } = await login();
    const poll = async () => (await get('/v1/products/runs/run-1', auth)).json();
    dgCatalog['GET /intake/jobs/run-1'] = { state: 'running', total_items: 1, done_items: 0 };
    expect(await poll()).toEqual({ state: 'processing', productId: null });
    dgCatalog['GET /intake/jobs/run-1'] = { state: 'completed' };
    dgCatalog['GET /backoffice/reconcile'] = { success: true, data: [] };
    dgCatalog['GET /intake/quarantine'] = { entries: [] };
    expect(await poll()).toEqual({ state: 'processing', productId: null });
    dgCatalog['GET /intake/quarantine'] = { entries: [held(tenant(seller))] };
    expect(await poll()).toEqual({ state: 'ready', productId: 'q-7' });
    dgCatalog['GET /backoffice/reconcile'] = { success: true, data: [{ id: 'prod-1' }] };
    expect(await poll()).toEqual({ state: 'ready', productId: 'prod-1' });
  });

  it("failed without a product; another seller's held product is never returned", async () => {
    const { auth } = await login();
    dgCatalog['GET /intake/jobs/run-1'] = { state: 'failed' };
    dgCatalog['GET /backoffice/reconcile'] = { success: true, data: [] };
    dgCatalog['GET /intake/quarantine'] = { entries: [held('someone-else')] };
    expect((await get('/v1/products/runs/run-1', auth)).json()).toEqual({ state: 'failed', productId: null });
    dgCatalog['GET /intake/quarantine/q-7'] = held('someone-else');
    expect(code(await get('/v1/products/q-7', auth))).toBe('NOT_FOUND');
    expect(code(await post('/v1/products/q-7/submit', { product: {}, imageRefs: [] }, auth))).toBe('NOT_FOUND');
    expect(call('POST /intake/product')).toEqual([]);
  });
});

describe('load, save, submit', () => {
  it('held and passed products load in the same shape', async () => {
    const { seller, auth } = await login();
    dgCatalog['GET /intake/quarantine/q-7'] = held(tenant(seller));
    expect((await get('/v1/products/q-7', auth)).json()).toEqual({
      id: 'q-7', held: true, product: { title: 'Ghee', net_weight: null, images: 'x' }, imageRefs: [{ url: 'a.jpg', role: 'primary' }],
      errors: [{ field: 'cqi', code: 'LOW', message: '4/5' }], quality: null, fetchClaims: true,
    });
    dgCatalog['GET /backoffice/products/prod-1'] = { success: true, data: { id: 'prod-1', title: 'Ghee', attributes: { uom: 'g' }, image_refs: [] } };
    expect((await get('/v1/products/prod-1', auth)).json()).toMatchObject({ held: false, product: { title: 'Ghee', uom: 'g' }, errors: [], fetchClaims: false });
  });

  it('draft of a passed product: the whole product, new photos after the stored ones, claim evidence, cqi', async () => {
    const { seller, auth } = await login();
    dgCatalog['POST /intake/quality/score'] = score(80, 4);
    dgCatalog['POST /intake/product'] = { success: true, data: { run_id: 'CAT-1' } };
    const refs = [{ url: 'a.jpg', role: 'primary' }];
    const res = await form('PUT', '/v1/products/prod-1/draft', {
      turn: 1, product: { title: 'Ghee', warranty: null, images: 'x', tenant_id: 'evil', op: 'submit_for_review' }, imageRefs: refs, photos: [jpeg()],
      documents: [new File(['pdf'], 'x.pdf', { type: 'application/pdf' })], claims: [{ name: 'Organic', category: 'Quality', document: 0 }, { name: 'Fresh', category: 'Quality' }],
    }, auth);
    expect([res.statusCode, res.json()]).toEqual([200, { runId: 'CAT-1' }]);
    const p = payload('POST /intake/product');
    expect(p).toMatchObject({ envelope_version: 'intake.v1', tenant_id: tenant(seller), message_id: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(p.data).toEqual({ title: 'Ghee', warranty: null, op: 'save', product_id: 'prod-1', image_refs: refs, cqi: expect.objectContaining({ score: 80, errors: [expect.objectContaining({ field: 'net_weight' })] }) });
    expect(p.data.cqi).not.toHaveProperty('hard_block');
    const { payload: _p, ...parts } = call('POST /intake/product')[0]!.body;
    expect(Object.keys(parts)).toEqual(['media[0][0]', 'media[0][0].role', 'documents[0][0]', 'documents[0][0].name', 'documents[0][0].category', 'documents[0][1].name', 'documents[0][1].category']);
    expect(parts['media[0][0].role']).toBe('secondary');
  });

  it('DRAFT_TURN_STALE for an older turn; the same turn can be retried after DigiCatalog failed', async () => {
    const { auth } = await login();
    const save = (turn: number) => app.inject({ method: 'PUT', url: '/v1/products/prod-1/draft', payload: { turn, product: { title: 'Ghee' }, imageRefs: [] }, headers: { ...auth, 'idempotency-key': uuid() } });
    dgCatalog['POST /intake/product'] = { status: 503 };
    expect(code(await save(5))).toBe('UPSTREAM_UNAVAILABLE');
    dgCatalog['POST /intake/product'] = { success: true, data: {} };
    expect((await save(5)).json()).toEqual({ runId: null }); // scoring is down here too: saved without cqi
    expect(code(await save(4))).toBe('DRAFT_TURN_STALE');
    expect(call('POST /intake/product')).toHaveLength(2);
  });

  it('submit of a held product: its own message_id and run id, no op or product_id; first photo primary; audited', async () => {
    const { seller, auth } = await login();
    dgCatalog['GET /intake/quarantine/q-7'] = held(tenant(seller));
    dgCatalog['POST /intake/quality/score'] = score(100);
    dgCatalog['POST /intake/product'] = { success: true };
    const res = await form('POST', '/v1/products/q-7/submit', { product: { title: 'Ghee' }, imageRefs: [], photos: [jpeg(), jpeg('2')] }, auth);
    expect([res.statusCode, res.json()]).toEqual([202, { runId: 'run-1' }]);
    const p = payload('POST /intake/product');
    expect(p).toMatchObject({ message_id: 'held-message', job_id: 'run-1' });
    expect(p.data).not.toHaveProperty('op');
    expect(p.data).not.toHaveProperty('product_id');
    const parts = call('POST /intake/product')[0]!.body;
    expect([parts['media[0][0].role'], parts['media[0][1].role']]).toEqual(['primary', 'secondary']);
    const audits = await db.select().from(auditLog).where(and(eq(auditLog.actor, `seller:${seller.id}`), eq(auditLog.action, 'product.submitted')));
    expect(audits).toMatchObject([{ target: 'product:q-7', data: { runId: 'run-1' } }]);
  });

  it('PRODUCT_INCOMPLETE names the missing fields; SUBMISSION_NOT_CONFIRMED without a run id', async () => {
    const { auth } = await login();
    const submit = () => post('/v1/products/prod-1/submit', { product: { title: 'Ghee' }, imageRefs: [] }, auth);
    dgCatalog['POST /intake/product'] = { success: true, data: {} };
    dgCatalog['POST /intake/quality/score'] = score(80, 4);
    expect((await submit()).json()).toMatchObject({ code: 'PRODUCT_INCOMPLETE', fields: { net_weight: 'Required' } });
    expect(call('POST /intake/product')).toEqual([]);
    dgCatalog['POST /intake/quality/score'] = score(100);
    expect(code(await submit())).toBe('SUBMISSION_NOT_CONFIRMED');
  });

  it('variants share one family id and can share a photo', async () => {
    const { auth } = await login();
    dgCatalog['POST /intake/products'] = { success: true, data: { run_id: 'CAT-2' } };
    const items = [{ product: { title: 'Rice', product_id: 'prod-1', cqi: {} }, imageRefs: [], photos: [0] }, { product: { title: 'Rice', weight: '250g' }, imageRefs: [], photos: [0, 1] }];
    const res = await form('POST', '/v1/products/variants', { items, photos: [jpeg('a'), jpeg('b')] }, auth);
    expect([res.statusCode, res.json()]).toEqual([202, { runId: 'CAT-2' }]);
    const [a, b] = payload('POST /intake/products');
    expect(a.data).toEqual({ title: 'Rice', variant_family_id: expect.any(String), image_refs: [] });
    expect(b.data).toMatchObject({ weight: '250g', variant_family_id: a.data.variant_family_id });
    expect(a.message_id).not.toBe(b.message_id);
    expect(await (call('POST /intake/products')[0]!.body['media[1][1]'] as File).text()).toBe('b');
    expect(code(await form('POST', '/v1/products/variants', { items: [items[0], { ...items[1], photos: [9] }], photos: [jpeg()] }, auth))).toBe('VALIDATION_FAILED');
  });
});

describe('AI help', () => {
  it('claims, text and image; replies holding product data are not kept in Redis', async () => {
    const { seller, auth } = await login();
    const ai = (result: object) => ({ status: 200, body: { status: 'success', result } });
    dgCatalog['POST /intelligence/claim-extraction'] = ai({ claims: [{ claim_name: 'Low sugar', claim_category: 'Nutritional Claims' }] });
    expect((await form('POST', '/v1/catalog/ai/claims', { product: { title: 'A' }, photos: [jpeg()] }, auth)).json()).toEqual({ claims: [{ name: 'Low sugar', category: 'Nutritional Claims' }] });
    expect(dgCalls[0]!.body.product_data).toBe('{"title":"A"}');

    dgCatalog['POST /intelligence/text-enhancement'] = ai({ value: ['Fresh'] });
    expect((await post('/v1/catalog/ai/text', { field: 'bulletPoints', product: { title: 'A' } }, auth)).json()).toEqual({ value: ['Fresh'] });
    expect(dgCalls[1]!.body).toEqual({ input: { field: 'Bullet_Point', field_type: 'list', product: { title: 'A' } } });

    dgCatalog['POST /intelligence/image-enhancement'] = ai({ image_base64: 'AAAA', mime_type: 'image/png' });
    expect((await form('POST', '/v1/catalog/ai/image', { product: {}, photos: [jpeg()] }, auth)).json()).toEqual({ imageBase64: 'AAAA', mimeType: 'image/png' });
    expect(JSON.parse(dgCalls[2]!.body.request).input.image_ref).toBe((dgCalls[2]!.body.files as File).name);

    expect(await redis.keys(`idem:*${seller.id}*`)).toEqual([]);
  });

  it('photos never reach the logs', () => {
    expect(scrub({ photos: [{ type: 'image/jpeg', data: new Uint8Array(3) }], imageBase64: 'A'.repeat(5000) })).toEqual({
      photos: [{ type: 'image/jpeg', data: '[3 bytes]' }],
      imageBase64: `${'A'.repeat(100)}... [5000 chars]`,
    });
  });
});
