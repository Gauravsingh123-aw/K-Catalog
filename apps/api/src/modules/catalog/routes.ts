import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import * as c from '@kisan/contracts';
import type { ErrorCode } from '@kisan/contracts';
import { AppError } from '../../errors';
import { CircuitOpenError } from '../../integrations/circuit-breaker';
import * as dg from '../../integrations/digicatalog/catalog';
import { DgSessionExpiredError } from '../../integrations/digicatalog/session';
import { HttpStatusError, isOutage } from '../../integrations/http';
import { multipart } from '../../multipart';
import { requireSeller } from '../auth/tokens';
import { loadProduct, runStatus, saveProduct, submitVariants, tenantOf } from './products';

const MAX_BODY_BYTES = 15 * 1024 * 1024;
const transient = { config: { transient: true } };

// DigiCatalog failures become codes the app can speak, with DigiCatalog's own reply as `error`. A reply we cannot parse stays a 500: our contract is wrong.
function fromDigicatalog(e: Error): Error {
  const as = (code: ErrorCode, detail?: string) => new AppError(code, detail, undefined, e);
  if (e instanceof DgSessionExpiredError) return as('DIGICATALOG_SESSION_EXPIRED');
  if (e instanceof HttpStatusError && !isOutage(e)) {
    if (e.status === 401) return as('DIGICATALOG_SESSION_EXPIRED');
    if (e.status === 404) return as('NOT_FOUND');
    if (e.status === 413) return as('PAYLOAD_TOO_LARGE');
    return as('CATALOG_REJECTED', e.upstreamMessage);
  }
  // undici's network errors and timeouts carry a code (UND_ERR_*, ECONNREFUSED, ...); UND_ERR_INVALID_ARG is our bug.
  // One with a statusCode is Fastify's: the app's own upload broke off (ECONNRESET), DigiCatalog was never called.
  const network = !(e instanceof AppError) && !('statusCode' in e) && /^(UND_ERR_(?!INVALID_ARG)|E[A-Z]+$)/.test(String((e as { code?: string }).code ?? ''));
  return e instanceof HttpStatusError || e instanceof CircuitOpenError || network ? as('UPSTREAM_UNAVAILABLE') : e;
}

// Add a product from photos. The app calls these with our token; each one calls DigiCatalog with the seller's own
// DigiCatalog token from the token broker. Nothing about the product is stored here except its draft turn.
export const catalogRoutes: FastifyPluginAsyncZod = async (app) => {
  multipart(app, MAX_BODY_BYTES);
  app.addHook('onRequest', requireSeller);
  const parentHandler = app.errorHandler;
  app.setErrorHandler((err: Error, req, reply) => parentHandler.call(app, fromDigicatalog(err) as never, req, reply));
  const key = (req: { headers: Record<string, unknown> }) => String(req.headers['idempotency-key']); // checked by the idempotency hook

  // --- reference data ---
  app.get('/v1/catalog/categories', { schema: { response: { 200: c.categoriesResponse } } }, async (req) => ({ categories: await dg.categories(req.sellerId) }));
  app.get('/v1/catalog/categories/:categoryId/sub-categories', { schema: { params: c.categoryParams, response: { 200: c.categoriesResponse } } }, async (req) => ({
    categories: await dg.subCategories(req.sellerId, req.params.categoryId),
  }));
  app.get('/v1/catalog/template', { schema: { querystring: c.templateQuery, response: { 200: c.templateResponse } } }, async (req) => ({
    template: await dg.template(req.sellerId, req.query.category, req.query.subCategory),
  }));
  app.get('/v1/catalog/claim-categories', { schema: { response: { 200: c.claimCategoriesResponse } } }, async (req) => ({ claims: await dg.claimCategories(req.sellerId) }));
  app.get('/v1/catalog/duplicates', { schema: { querystring: c.duplicatesQuery, response: { 200: c.duplicatesResponse } } }, async (req) => ({
    matches: await dg.findDuplicates(req.sellerId, req.query),
  }));

  // --- AI help and scoring: nothing changes in DigiCatalog, nothing is kept ---
  app.post('/v1/catalog/ai/extract', { ...transient, schema: { body: c.extractBody, response: { 200: c.extractResponse } } }, async (req) =>
    dg.extractProduct(req.sellerId, req.body.photos),
  );
  app.post('/v1/catalog/ai/image-tags', { ...transient, schema: { body: c.imageTagsBody, response: { 200: c.imageTagsResponse } } }, async (req) => ({
    tags: await dg.imageTags(req.sellerId, req.body.photos),
  }));
  app.post('/v1/catalog/ai/claims', { ...transient, schema: { body: c.claimsBody, response: { 200: c.claimsResponse } } }, async (req) => ({
    claims: await dg.extractClaims(req.sellerId, req.body.product, req.body.photos),
  }));
  app.post('/v1/catalog/ai/text', { ...transient, schema: { body: c.improveTextBody, response: { 200: c.improveTextResponse } } }, async (req) => ({
    value: await dg.improveText(req.sellerId, req.body.field, req.body.product),
  }));
  app.post('/v1/catalog/ai/image', { ...transient, schema: { body: c.improveImageBody, response: { 200: c.improveImageResponse } } }, async (req) =>
    dg.improveImage(req.sellerId, req.body.photos[0]!, req.body.product),
  );
  app.post('/v1/catalog/quality', { ...transient, schema: { body: c.qualityBody, response: { 200: c.qualitySchema } } }, async (req) =>
    dg.toQuality(await dg.scoreProduct(req.sellerId, req.body.product)),
  );

  // --- brand ---
  app.get('/v1/brands', { schema: { querystring: c.brandQuery, response: { 200: c.brandLookupResponse } } }, async (req) => ({ brand: await dg.findBrand(req.sellerId, req.query.name) }));
  app.post('/v1/brands', { schema: { body: c.createBrandBody, response: { 201: c.brandSchema } } }, async (req, reply) =>
    reply.code(201).send(await dg.createBrand(req.sellerId, req.body.name, key(req))),
  );

  // --- product ---
  app.post('/v1/products', { schema: { body: c.createProductBody, response: { 202: c.createProductResponse } } }, async (req, reply) => {
    const runId = await dg.uploadPhotos(req.sellerId, await tenantOf(req.sellerId), req.body.categoryId, req.body.photos, key(req));
    return reply.code(202).send({ runId });
  });
  app.get('/v1/products/runs/:runId', { schema: { params: c.runParams, response: { 200: c.runResponse } } }, async (req) => runStatus(req.sellerId, req.params.runId));
  app.get('/v1/products/:productId', { schema: { params: c.productParams, response: { 200: c.productResponse } } }, async (req) => loadProduct(req.sellerId, req.params.productId));
  app.put('/v1/products/:productId/draft', { schema: { params: c.productParams, body: c.saveDraftBody, response: { 200: c.saveProductResponse } } }, async (req) =>
    saveProduct(req.sellerId, req.params.productId, req.body, key(req)),
  );
  app.post('/v1/products/:productId/submit', { schema: { params: c.productParams, body: c.submitProductBody, response: { 202: c.saveProductResponse } } }, async (req, reply) =>
    reply.code(202).send(await saveProduct(req.sellerId, req.params.productId, req.body, key(req))),
  );
  app.post('/v1/products/variants', { schema: { body: c.submitVariantsBody, response: { 202: c.createProductResponse } } }, async (req, reply) =>
    reply.code(202).send(await submitVariants(req.sellerId, req.body, key(req))),
  );
};
