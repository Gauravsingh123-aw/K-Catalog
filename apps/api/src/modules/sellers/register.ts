import { and, eq, isNull } from 'drizzle-orm';
import type { RegisterSellerBody } from '@kisan/contracts';
import { db } from '../../db';
import { auditLog, outbox, sellers } from '../../db/schema';
import { AppError } from '../../errors';
import type { SellerAppSellerInput } from '../../integrations/cosbo';

type SellerRow = typeof sellers.$inferSelect;

// The one place that decides which seller fields go to the seller app. DigiCatalog already knows the
// seller from the OTP sign-in.
export const toSellerAppSeller = (s: SellerRow): SellerAppSellerInput => ({ name: s.name!, phone: s.phone, pincode: s.pincode });

// Saves the profile and queues the seller-app registration in one transaction; the outbox relay makes the call.
export async function registerSeller(sellerId: string, body: RegisterSellerBody) {
  return db.transaction(async (tx) => {
    const [seller] = await tx
      .update(sellers)
      .set({ ...body, registeredAt: new Date(), updatedAt: new Date() })
      .where(and(eq(sellers.id, sellerId), isNull(sellers.registeredAt)))
      .returning();
    if (!seller) throw new AppError('SELLER_ALREADY_REGISTERED');
    await tx.insert(outbox).values({ kind: 'cosbo.register_seller', idempotencyKey: sellerId, payload: { sellerId, input: toSellerAppSeller(seller) } });
    await tx.insert(auditLog).values({ actor: `seller:${sellerId}`, action: 'seller.registration_submitted', target: `seller:${sellerId}` });
    return seller;
  });
}
