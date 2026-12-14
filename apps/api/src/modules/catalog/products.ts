import { createHash } from 'node:crypto';
import { lte, sql } from 'drizzle-orm';
import type { ProductAttributes, ProductSave, VariantsSubmit } from '@kisan/contracts';
import { db } from '../../db';
import { auditLog, productRefs } from '../../db/schema';
import { AppError } from '../../errors';
import * as dg from '../../integrations/digicatalog/catalog';
import { log } from '../../log';
import { getSeller } from '../sellers/repo';

// DigiCatalog's tenant_id is the seller's DigiCatalog user id.
export async function tenantOf(sellerId: string) {
  const seller = await getSeller(sellerId);
  if (!seller?.dgTenantId) throw new AppError('DIGICATALOG_SESSION_EXPIRED');
  return seller.dgTenantId;
}

// DigiCatalog's quarantine endpoints also return other sellers' products (seen on dev), so ownership is checked here.
async function ownHeldProduct(sellerId: string, quarantineId: string) {
  const [tenantId, held] = await Promise.all([tenantOf(sellerId), dg.getHeldProduct(sellerId, quarantineId)]);
  if (held.tenant_id !== tenantId) throw new AppError('NOT_FOUND');
  return held;
}

export async function loadProduct(sellerId: string, productId: string) {
  const held = dg.isHeld(productId);
  const p = held
    ? await ownHeldProduct(sellerId, productId).then((h) => ({ ...h, product: h.canonical ?? {}, errors: h.validation_errors.map(({ detail, ...e }) => ({ ...e, message: detail })) }))
    : await dg.getProduct(sellerId, productId).then((r) => ({ ...r, product: { ...r.attributes, ...(r.title != null && { title: r.title }) }, errors: r.validation_errors }));
  return {
    id: productId,
    held,
    product: p.product,
    imageRefs: p.image_refs,
    errors: p.errors,
    quality: p.cqi ? dg.toQuality(p.cqi) : null,
    fetchClaims: p.claim_fetch === true,
  };
}

// ready: the run made a product. A finished run with no product yet is still processing; the app stops after about 60 s.
export async function runStatus(sellerId: string, runId: string) {
  const job = await dg.jobState(sellerId, runId);
  const productId = job === 'running' ? null : await dg.productOfRun(sellerId, await tenantOf(sellerId), runId);
  const state = productId ? ('ready' as const) : job === 'failed' ? ('failed' as const) : ('processing' as const);
  return { state, productId };
}

// The same request always gets the same message_id, so DigiCatalog can spot a 2G retry of a call that did get through.
function messageId(sellerId: string, idempotencyKey: string, item = 0) {
  const h = createHash('sha256').update(`${sellerId}:${idempotencyKey}:${item}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// Fields the backend sets itself, or that DigiCatalog must not get inside the product (contract calls 11 and 12).
function clean(product: ProductAttributes): ProductAttributes {
  const { op, product_id, tenant_id, message_id, job_id, images, image_refs, cqi, variant_of, variant_family_id, ...rest } = product;
  return rest;
}

// True when `turn` is not older than the last one saved. The same turn passes, so a save that failed at DigiCatalog can be retried.
// ponytail: two saves in flight at once can still land out of order at DigiCatalog; the app's outbox sends one at a time.
async function claimTurn(sellerId: string, dgProductId: string, turn: number) {
  const rows = await db
    .insert(productRefs)
    .values({ sellerId, dgProductId, lastTurn: turn })
    .onConflictDoUpdate({ target: [productRefs.sellerId, productRefs.dgProductId], set: { lastTurn: turn, updatedAt: sql`now()` }, setWhere: lte(productRefs.lastTurn, turn) })
    .returning({ turn: productRefs.lastTurn });
  return rows.length > 0;
}

type Save = ProductSave & { turn?: number }; // with a turn: save a draft; without: submit for review

// ponytail: called inline, not via the outbox. The outbox would have to store the product and its photos, which the
// backend must not do, and the app needs the run id back. The Idempotency-Key and message_id cover retries.
export async function saveProduct(sellerId: string, productId: string, { turn, ...body }: Save, idempotencyKey: string) {
  const submit = turn === undefined;
  const held = dg.isHeld(productId) ? await ownHeldProduct(sellerId, productId) : null;
  const tenantId = held?.tenant_id ?? (await tenantOf(sellerId));
  if (!submit && !(await claimTurn(sellerId, productId, turn))) throw new AppError('DRAFT_TURN_STALE');

  // Scoring is advisory: if it fails the product is still sent, without cqi.
  const quality = await dg.scoreProduct(sellerId, body.product).catch((err) => void log.warn({ err: String(err) }, 'quality score failed'));
  if (submit && quality && quality.score < 100 && quality.completeness.ratio < 1) {
    const fields = Object.fromEntries(quality.failed.filter((f) => f.field).map((f) => [f.field!, f.detail ?? 'missing']));
    throw new AppError('PRODUCT_INCOMPLETE', undefined, fields);
  }
  const { hard_block, failed, ...scores } = quality ?? {};

  const op = submit ? 'submit_for_review' : 'save';
  const data = {
    ...clean(body.product),
    ...(held ? !submit && { op } : { op, product_id: productId }), // a held product is submitted without op
    image_refs: body.imageRefs,
    ...(quality && { cqi: { ...scores, errors: failed } }),
  };
  const envelope = held ? { message_id: held.message_id, tenant_id: tenantId, job_id: held.run_id, data } : { message_id: messageId(sellerId, idempotencyKey), tenant_id: tenantId, data };
  const runId = (await dg.saveProducts(sellerId, [{ envelope, photos: body.photos }], body, idempotencyKey)) ?? held?.run_id ?? null;
  if (submit && !runId) throw new AppError('SUBMISSION_NOT_CONFIRMED');
  if (submit) await audit(sellerId, `product:${productId}`, { runId });
  return { runId };
}

export async function submitVariants(sellerId: string, body: VariantsSubmit, idempotencyKey: string) {
  const tenantId = await tenantOf(sellerId);
  const familyId = messageId(sellerId, idempotencyKey, -1); // stable on a retry, like the message ids
  const items = body.items.map((item, i) => ({
    envelope: { message_id: messageId(sellerId, idempotencyKey, i), tenant_id: tenantId, data: { ...clean(item.product), variant_family_id: familyId, image_refs: item.imageRefs } },
    photos: item.photos.map((p) => body.photos[p]!),
  }));
  const runId = await dg.saveProducts(sellerId, items, body, idempotencyKey);
  if (!runId) throw new AppError('SUBMISSION_NOT_CONFIRMED');
  await audit(sellerId, `run:${runId}`, { items: items.length });
  return { runId };
}

const audit = (sellerId: string, target: string, data: object) =>
  db.insert(auditLog).values({ actor: `seller:${sellerId}`, action: 'product.submitted', target, data });
