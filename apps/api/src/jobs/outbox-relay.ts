import { and, asc, eq, lte, sql } from 'drizzle-orm';
import { db } from '../db';
import { auditLog, outbox, sellers } from '../db/schema';
import * as digicatalog from '../integrations/digicatalog';
import * as cosbo from '../integrations/cosbo';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
const MAX_ATTEMPTS = 8;
// Network errors (e.g. ECONNREFUSED) can have an empty message; fall back to name/code.
const errorText = (e: unknown) =>
  (e instanceof Error ? `${e.name}: ${e.message || (e as { code?: string }).code || ''}` : String(e)).slice(0, 500);
const backoffSec = (attempts: number) => Math.min(5 * 2 ** attempts, 3600);

async function setSellerKey(tx: Tx, sellerId: string, set: { dgKey: string } | { sellerAppKey: string }, action: string) {
  await tx.update(sellers).set({ ...set, updatedAt: new Date() }).where(eq(sellers.id, sellerId));
  await tx.insert(auditLog).values({ actor: 'system:outbox-relay', action, target: `seller:${sellerId}`, data: set });
}

const handlers: Record<string, (payload: any, idempotencyKey: string, tx: Tx) => Promise<void>> = {
  'digicatalog.register_seller': async ({ sellerId, input }, key, tx) =>
    setSellerKey(tx, sellerId, await digicatalog.registerSeller(input, key), 'seller.dg_key_set'),
  'cosbo.register_seller': async ({ sellerId, input }, key, tx) =>
    setSellerKey(tx, sellerId, await cosbo.registerSeller(input, key), 'seller.seller_app_key_set'),
};

// Claims due rows with SKIP LOCKED so several workers never send the same row twice.
// ponytail: row locks are held during the HTTP call; switch to a claim-with-lease column if calls get slow.
export async function relayOutbox(batch = 10): Promise<number> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(outbox)
      .where(and(eq(outbox.status, 'pending'), lte(outbox.nextAttemptAt, sql`now()`)))
      .orderBy(asc(outbox.createdAt))
      .limit(batch)
      .for('update', { skipLocked: true });

    for (const row of rows) {
      try {
        const handler = handlers[row.kind];
        if (!handler) throw new Error(`no handler for ${row.kind}`);
        await tx.transaction(async (sp) => handler(row.payload, row.idempotencyKey, sp)); // savepoint per row
        await tx.update(outbox).set({ status: 'done', attempts: row.attempts + 1, lastError: null }).where(eq(outbox.id, row.id));
      } catch (e) {
        const attempts = row.attempts + 1;
        await tx
          .update(outbox)
          .set({
            attempts,
            status: attempts >= MAX_ATTEMPTS ? 'dead' : 'pending',
            nextAttemptAt: new Date(Date.now() + backoffSec(attempts) * 1000),
            lastError: errorText(e),
          })
          .where(eq(outbox.id, row.id));
      }
    }
    return rows.length;
  });
}
