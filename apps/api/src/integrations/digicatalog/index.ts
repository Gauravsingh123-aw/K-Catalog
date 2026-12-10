import { z } from 'zod';
import { config } from '../../config';
import { postJson } from '../http';

// Assumed contract; see ASSUMPTIONS.md. More DigiCatalog calls (brand, images, product, jobs) land here.
export type DgSellerInput = { name: string; phone: string; language: string | null; pincode: string | null };

export async function registerSeller(input: DgSellerInput, idempotencyKey: string) {
  const res = await postJson(`${config.DIGICATALOG_BASE_URL}/v1/sellers`, {
    apiKey: config.DIGICATALOG_API_KEY,
    idempotencyKey,
    body: input,
    response: z.object({ seller_id: z.string().min(1) }),
  });
  return { dgKey: res.seller_id };
}
