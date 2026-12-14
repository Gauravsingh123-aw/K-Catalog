import { FormData } from 'undici'; // not the global one: undici's request() refuses it
import { z } from 'zod';
import type { ProductAttributes, Quality, UploadedFile } from '@kisan/contracts';
import { config } from '../../config';
import { circuitBreaker } from '../circuit-breaker';
import { getJson, postJson } from '../http';
import { dgAccessToken } from './session';

// Add-product calls, made as the seller with their DigiCatalog token from the token broker.
// Contract: "API contract add product via image journey.md"; what dev really returns is in ASSUMPTIONS.md.

const breaker = circuitBreaker('digicatalog-catalog');
const aiBreaker = circuitBreaker('digicatalog-intelligence'); // slow AI calls must not block the rest, or sign-in
const SLOW_MS = 60_000; // photo uploads and AI calls; below the idempotency lock (PENDING_TTL_SEC)

async function get<T extends z.ZodType>(sellerId: string, path: string, query: Record<string, string>, response: T) {
  const qs = new URLSearchParams(query).toString();
  return getJson(`${config.DIGICATALOG_BASE_URL}${path}${qs && `?${qs}`}`, { breaker, bearer: await dgAccessToken(sellerId), response });
}
async function send<T extends z.ZodType>(sellerId: string, path: string, body: object, response: T, idempotencyKey?: string) {
  const ai = path.startsWith('/intelligence/');
  const timeoutMs = ai || body instanceof FormData ? SLOW_MS : undefined;
  return postJson(`${config.DIGICATALOG_BASE_URL}${path}`, { breaker: ai ? aiBreaker : breaker, bearer: await dgAccessToken(sellerId), body, response, timeoutMs, idempotencyKey });
}

// Some replies are { success, data }, some are bare; the ids come under either (contract call 5).
const unwrap = <T extends z.ZodType>(schema: T) => z.preprocess((v: any) => (v?.data && typeof v.data === 'object' ? { ...v, ...v.data } : v), schema);
const id = z.union([z.string().min(1), z.number()]).transform(String);
const str = z.string().nullish().transform((v) => v ?? null);
const strings = z.array(z.string());
const list = <T extends z.ZodType>(item: T) => z.array(item).nullish().transform((v) => v ?? []);
const attributes = z.record(z.string(), z.unknown());
const imageRefs = list(z.object({ url: z.string(), role: z.string().nullish().transform((r) => r ?? 'secondary') }));

// Our own file names: DigiCatalog wants them unique, and the phone's may carry personal details.
const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'application/pdf': 'pdf' };
const addFile = (form: FormData, part: string, f: UploadedFile, name: string) =>
  form.append(part, new Blob([f.data as Uint8Array<ArrayBuffer>], { type: f.type }), `${name}.${EXT[f.type]}`);
const filesForm = (photos: UploadedFile[]) => {
  const form = new FormData();
  photos.forEach((p, i) => addFile(form, 'files', p, `photo-${i + 1}`));
  return form;
};

// --- 1. extract ---
const known = (v: unknown) => (typeof v === 'string' && v.trim() && v.trim().toLowerCase() !== 'not applicable' ? v.trim() : null);

export async function extractProduct(sellerId: string, photos: UploadedFile[]) {
  const res = await send(sellerId, '/intelligence/product-extract', filesForm(photos), z.object({ result: z.object({ product: attributes.nullish() }).nullish() }));
  const p = res.result?.product ?? {};
  const category = known(p.Category);
  const sub = p.Sub_Category;
  const branch = sub && typeof sub === 'object' ? Object.entries(sub).find(([k]) => k.toLowerCase() === category?.toLowerCase())?.[1] : sub;
  return { name: known(p.Product_Name), brand: known(p.Manufacturer) ?? known(p.Brand), category, subCategory: known(branch) };
}

// --- 2, 8. reference data ---
const categoryList = z.object({ data: list(z.object({ id, name: z.string() })) });
export const categories = async (sellerId: string) => (await get(sellerId, '/backoffice/categories', {}, categoryList)).data;
export const subCategories = async (sellerId: string, categoryId: string) =>
  (await get(sellerId, '/backoffice/categories/sub', { category_id: categoryId }, categoryList)).data;
export const template = async (sellerId: string, category: string, subCategory: string) =>
  (await send(sellerId, '/backoffice/category-templates', { category, sub_category: subCategory }, z.object({ data: attributes }))).data;
export const claimCategories = async (sellerId: string) =>
  (await get(sellerId, '/backoffice/claim-categories', {}, z.object({ data: z.record(z.string(), strings) }))).data;

// --- 3. brand ---
// The search is "contains"; only the same name, ignoring case, counts.
// ponytail: first 100 matches only; a very short name could miss its brand. Page through if that happens.
export async function findBrand(sellerId: string, name: string) {
  const row = z.object({ id, name: z.string().nullish(), brand_name: z.string().nullish() });
  const res = await get(sellerId, '/backoffice/brands', { page_size: '100', page_no: '1', search_key: 'title', search_value: name }, z.object({ data: list(row) }));
  for (const b of res.data) {
    const title = b.brand_name ?? b.name;
    if (title?.trim().toLowerCase() === name.toLowerCase()) return { id: b.id, name: title };
  }
  return null;
}

const brandCreated = unwrap(
  z.object({ brand_id: id.optional(), brandId: id.optional(), id: id.optional() }).transform((v) => v.brand_id ?? v.brandId ?? v.id).pipe(z.string()),
);
export async function createBrand(sellerId: string, name: string, idempotencyKey: string) {
  const form = new FormData();
  form.append('name', name);
  return { id: await send(sellerId, '/intake/brand', form, brandCreated, idempotencyKey), name };
}

// --- 4. duplicates ---
export async function findDuplicates(sellerId: string, { title, brand, subCategory }: { title: string; brand?: string; subCategory?: string }) {
  const body = { q: title, ...(brand && { brand }), ...(subCategory && { attributes: { sub_category: subCategory } }) };
  const hit = z.object({ product_id: id, mcr_id: str, title: str, brand_name: str, images: imageRefs, attributes: attributes.nullish() });
  const res = await send(sellerId, '/distribution/catalog/dedup', body, z.object({ data: list(hit) }));
  return res.data.slice(0, 5).map((h) => ({ productId: h.product_id, mcrId: h.mcr_id, title: h.title, brand: h.brand_name, images: h.images, attributes: h.attributes ?? {} }));
}

// --- 5, 6. intake run ---
const runIdKeys = unwrap(
  z
    .object({ run_id: id, runId: id, job_id: id, jobId: id, group_id: id, groupId: id })
    .partial()
    .transform((v) => v.run_id ?? v.runId ?? v.job_id ?? v.jobId ?? v.group_id ?? v.groupId ?? null),
);

export async function uploadPhotos(sellerId: string, tenantId: string, categoryId: string, photos: UploadedFile[], idempotencyKey: string) {
  const form = new FormData();
  form.append('tenant_id', tenantId);
  form.append('category_id', categoryId);
  photos.forEach((p, i) => addFile(form, `images[${i}]`, p, `photo-${i + 1}`));
  return send(sellerId, '/intake/images', form, runIdKeys.pipe(z.string()), idempotencyKey);
}

const FINISHED = ['completed', 'complete', 'done', 'success', 'succeeded'];
const FAILED = ['failed', 'error', 'cancelled', 'canceled'];
export async function jobState(sellerId: string, runId: string): Promise<'running' | 'finished' | 'failed'> {
  const job = await get(sellerId, `/intake/jobs/${runId}`, {}, unwrap(z.object({ state: z.string(), total_items: z.number().nullish(), done_items: z.number().nullish() })));
  const state = job.state.toLowerCase();
  if (FAILED.includes(state)) return 'failed';
  return FINISHED.includes(state) || (job.total_items && (job.done_items ?? 0) >= job.total_items) ? 'finished' : 'running';
}

// The one product a photo run made: first one that passed validation, then one held for fixes.
export async function productOfRun(sellerId: string, tenantId: string, runId: string) {
  const passed = await get(sellerId, '/backoffice/reconcile', { job_id: runId, pageno: '1', pagesize: '1' }, z.object({ data: list(z.object({ id })) }));
  if (passed.data[0]) return passed.data[0].id;
  const entry = z.object({ quarantine_id: z.string(), tenant_id: z.string() });
  const held = await get(sellerId, '/intake/quarantine', { run_id: runId, page_no: '1', page_size: '1' }, z.object({ entries: list(entry) }));
  return held.entries.find((e) => e.tenant_id === tenantId)?.quarantine_id ?? null;
}

// --- 10. quality ---
const ratio = z.object({ passed: z.number(), total: z.number(), ratio: z.number() });
const dgQuality = z.object({
  score: z.number(),
  completeness: ratio,
  correctness: ratio,
  compliance: ratio,
  hard_block: z.boolean().nullish(),
  failed: list(z.looseObject({ field: str, component: str, detail: str })),
});
type DgQuality = z.infer<typeof dgQuality>;

export const toQuality = (q: DgQuality): Quality => ({
  score: q.score,
  completeness: q.completeness,
  correctness: q.correctness,
  compliance: q.compliance,
  hardBlock: q.hard_block ?? false,
  failed: q.failed.map(({ field, component, detail }) => ({ field, component, detail })),
});
export const scoreProduct = async (sellerId: string, product: ProductAttributes) =>
  (await send(sellerId, '/intake/quality/score', product, z.object({ data: dgQuality }))).data;

// --- 7. load ---
export const isHeld = (productId: string) => productId.startsWith('q-');

const common = { image_refs: imageRefs, claim_fetch: z.boolean().nullish(), cqi: dgQuality.nullish().catch(null) };
const dgProduct = unwrap(
  z.object({ ...common, id, title: z.string().nullish(), attributes: attributes.nullish(), validation_errors: list(z.object({ field: str, code: str, message: str })) }),
);
const dgHeld = unwrap(
  z.object({
    ...common,
    quarantine_id: z.string(),
    tenant_id: z.string(),
    message_id: z.string(),
    run_id: z.string(),
    canonical: attributes.nullish(),
    validation_errors: list(z.object({ field: str, code: str, detail: str })),
  }),
);
export const getProduct = (sellerId: string, productId: string) => get(sellerId, `/backoffice/products/${productId}`, {}, dgProduct);
export const getHeldProduct = (sellerId: string, quarantineId: string) => get(sellerId, `/intake/quarantine/${quarantineId}`, {}, dgHeld);

// --- 9. AI help ---
const result = <T extends z.ZodRawShape>(shape: T) => z.object({ result: z.object(shape) });

export const imageTags = async (sellerId: string, photos: UploadedFile[]) =>
  (await send(sellerId, '/intelligence/image-tagging', filesForm(photos), result({ tags: list(z.string()) }))).result.tags;

export async function extractClaims(sellerId: string, product: ProductAttributes, photos: UploadedFile[]) {
  const form = filesForm(photos);
  form.append('product_data', JSON.stringify(product));
  const res = await send(sellerId, '/intelligence/claim-extraction', form, result({ claims: list(z.object({ claim_name: z.string(), claim_category: str })) }));
  return res.result.claims.map((c) => ({ name: c.claim_name, category: c.claim_category }));
}

const TEXT_FIELDS = { title: ['title', 'string'], description: ['Product_Description', 'string'], bulletPoints: ['Bullet_Point', 'list'] } as const;
export async function improveText(sellerId: string, field: keyof typeof TEXT_FIELDS, product: ProductAttributes) {
  const [dgField, field_type] = TEXT_FIELDS[field];
  const body = { input: { field: dgField, field_type, product } };
  return (await send(sellerId, '/intelligence/text-enhancement', body, result({ value: z.union([z.string(), strings]) }))).result.value;
}

export async function improveImage(sellerId: string, photo: UploadedFile, product: ProductAttributes) {
  const form = filesForm([photo]);
  const image_ref = (form.get('files') as File).name;
  form.append('request', JSON.stringify({ input: { image_ref, product } }));
  const image = z.object({ image_base64: z.string().min(1), mime_type: z.string() });
  const res = await send(sellerId, '/intelligence/image-enhancement', form, z.preprocess((v: any) => v?.result ?? v, image));
  return { imageBase64: res.image_base64, mimeType: res.mime_type };
}

// --- 11, 12. save and submit ---
export type Evidence = { documents: UploadedFile[]; claims: { name: string; category: string; document?: number }[] };
export type SaveItem = { envelope: { message_id: string; tenant_id: string; job_id?: string; data: ProductAttributes }; photos: UploadedFile[] };

// One product goes to /intake/product, a product with its variants to /intake/products. Returns the run id, if any.
export async function saveProducts(sellerId: string, items: SaveItem[], evidence: Evidence, idempotencyKey: string) {
  const form = new FormData();
  const envelopes = items.map(({ envelope }) => ({ envelope_version: 'intake.v1', ...envelope }));
  const single = envelopes.length === 1;
  form.append('payload', JSON.stringify(single ? envelopes[0] : envelopes));
  items.forEach(({ envelope, photos }, i) => {
    const stored = (envelope.data.image_refs as unknown[]).length;
    photos.forEach((p, j) => {
      addFile(form, `media[${i}][${j}]`, p, `photo-${i + 1}-${j + 1}`);
      form.append(`media[${i}][${j}].role`, j === 0 && stored === 0 ? 'primary' : 'secondary');
    });
    evidence.claims.forEach((c, j) => {
      const doc = c.document === undefined ? undefined : evidence.documents[c.document];
      if (doc) addFile(form, `documents[${i}][${j}]`, doc, `document-${j + 1}`);
      form.append(`documents[${i}][${j}].name`, c.name);
      form.append(`documents[${i}][${j}].category`, c.category);
    });
  });
  return send(sellerId, single ? '/intake/product' : '/intake/products', form, runIdKeys, idempotencyKey);
}
