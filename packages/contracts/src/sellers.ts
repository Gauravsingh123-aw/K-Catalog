import { z } from 'zod';

// Per external system: not_started -> pending (queued in the outbox) -> registered (key received).
export const registrationStatus = z.enum(['not_started', 'pending', 'registered']);

export const sellerSchema = z.object({
  id: z.uuid(),
  phone: z.string(),
  language: z.string().nullable(),
  name: z.string().nullable(),
  pincode: z.string().nullable(),
  status: z.string(),
  // Keys themselves stay in the backend; the app only sees whether each system knows the seller.
  registration: z.object({ digicatalog: registrationStatus, sellerApp: registrationStatus }),
});
export type Seller = z.infer<typeof sellerSchema>;

export const registerSellerBody = z.object({
  name: z.string().trim().min(1).max(100),
  language: z.string().min(2).max(8).optional(),
  pincode: z.string().regex(/^[1-9]\d{5}$/, '6-digit PIN code').optional(),
});
export type RegisterSellerBody = z.infer<typeof registerSellerBody>;
