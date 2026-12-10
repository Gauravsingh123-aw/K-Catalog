import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { Redis } from 'ioredis';

// Once per run, before any test file: migrate kisan_test and clear test Redis (db 1, never the dev db).
export default async function () {
  const pg = postgres(process.env.DATABASE_URL!, { onnotice: () => {} });
  await migrate(drizzle(pg), { migrationsFolder: './drizzle' });
  await pg.end();
  const redis = new Redis(process.env.REDIS_URL!);
  await redis.flushdb();
  redis.disconnect();
}
