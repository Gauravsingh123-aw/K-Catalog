import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { config } from './config';
import { errorHandler, notFoundHandler } from './errors';
import { idempotency } from './idempotency';
import { authRoutes } from './modules/auth/routes';
import { sellerRoutes } from './modules/sellers/routes';

export function buildApp() {
  const app = Fastify({
    trustProxy: true, // behind the GCP load balancer; req.ip feeds OTP rate limits
    logger: config.NODE_ENV !== 'test' && {
      redact: ['req.headers.authorization', '*.phone', '*.otp', '*.refreshToken', '*.accessToken', '*.pan'],
    },
  });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorateRequest('sellerId', '');
  app.decorateRequest('deviceId', '');
  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler(notFoundHandler);
  idempotency(app); // before routes, so every route gets the hooks

  app.get('/healthz', async () => ({ ok: true }));
  app.register(authRoutes);
  app.register(sellerRoutes);
  return app;
}
