import { index, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const sellers = pgTable('sellers', {
  id: uuid('id').primaryKey().defaultRandom(),
  phone: text('phone').notNull().unique(), // E.164
  language: text('language'),
  name: text('name'),
  pincode: text('pincode'),
  status: text('status').notNull().default('active'),
  // Identification keys in the two external systems, filled by the outbox relay after registration.
  dgKey: text('dg_key').unique(),
  sellerAppKey: text('seller_app_key').unique(),
  registeredAt: timestamp('registered_at', { withTimezone: true }), // registration submitted
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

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
