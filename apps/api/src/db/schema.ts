import { index, integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const sellers = pgTable('sellers', {
  id: uuid('id').primaryKey().defaultRandom(),
  phone: text('phone').notNull().unique(), // E.164
  language: text('language'),
  name: text('name'),
  pincode: text('pincode'),
  status: text('status').notNull().default('active'),
  // The seller's ID in each external system. Not secrets: the DigiCatalog session lives in the token broker.
  dgTenantId: text('dg_tenant_id').unique(), // from DigiCatalog's OTP verify, at sign-in
  sellerAppKey: text('seller_app_key').unique(), // from Cosbo, set by the outbox relay
  registeredAt: timestamp('registered_at', { withTimezone: true }), // registration submitted
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// References to DigiCatalog products, never their content.
// ponytail: only the draft turn for now; status, run id and cosbo_ack_at come with modules/golive.
export const productRefs = pgTable(
  'product_refs',
  {
    sellerId: uuid('seller_id').notNull().references(() => sellers.id),
    dgProductId: text('dg_product_id').notNull(), // a product id, or a quarantine id (q-...)
    lastTurn: integer('last_turn').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.sellerId, t.dgProductId] })],
);

// Calls that change state outside our system. Written in the same transaction as our own change.
export const outbox = pgTable(
  'outbox',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind').notNull(),
    payload: jsonb('payload').notNull(),
    idempotencyKey: text('idempotency_key').notNull().unique(), // sent downstream
    status: text('status').notNull().default('pending'), // pending | done | dead
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    lastError: text('last_error'),
    createdAt: createdAt(),
  },
  (t) => [index('outbox_due_idx').on(t.status, t.nextAttemptAt)],
);

// Insert-only.
export const auditLog = pgTable('audit_log', {
  id: uuid('id').primaryKey().defaultRandom(),
  actor: text('actor').notNull(), // seller:<id> | system:<job>
  action: text('action').notNull(),
  target: text('target').notNull(),
  data: jsonb('data'),
  at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
});
