import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyBaseLogger } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { errorHandler, notFoundHandler } from './errors';
import { idempotency } from './idempotency';
import { log, requestContext, scrub } from './log';
import { authRoutes } from './modules/auth/routes';
import { catalogRoutes } from './modules/catalog/routes';
import { sellerRoutes } from './modules/sellers/routes';

export function buildApp() {
  const app = Fastify({
    trustProxy: true, // behind the GCP load balancer; req.ip feeds OTP rate limits
    loggerInstance: log as FastifyBaseLogger, // keeps the app's type the plain FastifyInstance the modules take
    genReqId: () => randomUUID(), // unique across restarts, so reqId finds one request in Loki
  });
  // reqId goes back to the caller, and into requestContext so outgoing calls log under it.
  app.addHook('onRequest', (req, reply, done) => {
    reply.header('x-request-id', req.id);
    requestContext.run({ reqId: req.id }, done);
  });
  // Bodies at debug, scrubbed. Never for /v1/ai/* (audio, prompts).
  const logBodies = (url: string) => log.isLevelEnabled('debug') && !url.startsWith('/v1/ai/');
  app.addHook('preValidation', async (req) => {
    if (req.body !== undefined && logBodies(req.url)) req.log.debug({ body: scrub(req.body) }, 'request body');
  });
  app.addHook('preSerialization', async (req, _reply, payload) => {
    if (logBodies(req.url)) req.log.debug({ body: scrub(payload) }, 'response body');
    return payload;
  });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorateRequest('sellerId', '');
  app.decorateRequest('deviceId', '');
  app.decorateRequest('sid', '');
  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler(notFoundHandler);
  idempotency(app); // before routes, so every route gets the hooks

  app.get('/healthz', async () => ({ ok: true }));
  app.register(authRoutes);
  app.register(sellerRoutes);
  app.register(catalogRoutes);
  return app;
}
