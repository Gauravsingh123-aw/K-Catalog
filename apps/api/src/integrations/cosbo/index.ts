import { z } from 'zod';
import { config } from '../../config';
import { postJson } from '../http';

// Cosbo is the pilot seller app (SNP). Assumed contract; see ASSUMPTIONS.md.
export type SellerAppSellerInput = { name: string; phone: string; pincode: string | null };

export async function registerSeller(input: SellerAppSellerInput, idempotencyKey: string) {
  const res = await postJson(`${config.COSBO_BASE_URL}/v1/sellers`, {
    apiKey: config.COSBO_API_KEY,
    idempotencyKey,
    body: input,
    response: z.object({ seller_id: z.string().min(1) }),
  });
  return { sellerAppKey: res.seller_id };
}
