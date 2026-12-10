import { eq } from 'drizzle-orm';
import type { Seller } from '@kisan/contracts';
import { db } from '../../db';
import { sellers } from '../../db/schema';

type SellerRow = typeof sellers.$inferSelect;

// Identification: one seller per phone, created on first verified sign-in.
export async function findOrCreateSeller(phone: string, language?: string) {
  const [created] = await db.insert(sellers).values({ phone, language }).onConflictDoNothing({ target: sellers.phone }).returning();
  if (created) return { seller: created, isNew: true };
  const [existing] = await db.select().from(sellers).where(eq(sellers.phone, phone));
  return { seller: existing!, isNew: false };
}

export async function getSeller(id: string) {
  const [row] = await db.select().from(sellers).where(eq(sellers.id, id));
  return row;
}

export function toSeller(s: SellerRow): Seller {
  const reg = (key: string | null) => (key ? 'registered' : s.registeredAt ? 'pending' : 'not_started');
  return {
    id: s.id,
    phone: s.phone,
    language: s.language,
    name: s.name,
    pincode: s.pincode,
    status: s.status,
    registration: { digicatalog: reg(s.dgKey), sellerApp: reg(s.sellerAppKey) },
  };
}
