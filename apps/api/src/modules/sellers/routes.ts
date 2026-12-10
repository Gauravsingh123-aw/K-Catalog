import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { registerSellerBody, sellerSchema } from '@kisan/contracts';
import { requireSeller } from '../auth/tokens';
import { AppError } from '../../errors';
import { getSeller, toSeller } from './repo';
import { registerSeller } from './register';

export const sellerRoutes: FastifyPluginAsyncZod = async (app) => {
  // onRequest, so sellerId is known before the idempotency preHandler scopes the key.
  app.addHook('onRequest', requireSeller);

  app.get('/v1/me', { schema: { response: { 200: sellerSchema } } }, async (req) => {
    const seller = await getSeller(req.sellerId);
    if (!seller) throw new AppError('UNAUTHORIZED');
    return toSeller(seller);
  });

  app.post('/v1/sellers/register', { schema: { body: registerSellerBody, response: { 202: sellerSchema } } }, async (req, reply) => {
    const seller = await registerSeller(req.sellerId, req.body);
    return reply.code(202).send(toSeller(seller));
  });
};
