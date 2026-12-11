import { z } from 'zod';

// Every secret the backend holds is read here, once. Locally from .env; in GKE from
// Secret Manager mounted as env. Nothing else reads process.env.
const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().default(4000),
    DATABASE_URL: z.url(),
    REDIS_URL: z.url(),
    JWT_SECRET: z.string().min(32),
    DIGICATALOG_BASE_URL: z.url(),
    DIGICATALOG_API_KEY: z.string().min(1),
    COSBO_BASE_URL: z.url(),
    COSBO_API_KEY: z.string().min(1),
  })
  .refine((c) => c.NODE_ENV !== 'production', {
    message: 'DigiCatalog sessions are kept in Redis, which is local-only; build the Secret Manager store before production',
  });

export const config = schema.parse(process.env);
