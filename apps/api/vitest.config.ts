import { defineConfig } from 'vitest/config';

// Set here (main process) so globalSetup and every test worker see the same env.
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://kisan@localhost:5433/kisan_test',
  REDIS_URL: 'redis://localhost:6380/1',
  JWT_SECRET: 'test-secret-test-secret-test-secret-123',
  DIGICATALOG_BASE_URL: 'http://digicatalog.test',
  DIGICATALOG_API_KEY: 'test',
  COSBO_BASE_URL: 'http://cosbo.test',
  COSBO_API_KEY: 'test',
});

// Files run one at a time: they share the outbox table and relayOutbox() drains all of it.
export default defineConfig({ test: { globalSetup: ['./test/global-setup.ts'], fileParallelism: false } });
