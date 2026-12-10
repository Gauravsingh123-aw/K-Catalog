# Cosbo (seller app): assumed contract

Cosbo's API documents have been requested. Every guess lives here until confirmed.

| Call | Assumption |
| --- | --- |
| Auth | `Authorization: Bearer <COSBO_API_KEY>` (could turn out to be OAuth) |
| Register seller | `POST /v1/sellers` with `{ name, phone, pincode }`, `Idempotency-Key: <our seller id>`; replies 2xx `{ seller_id }`. We store `seller_id` as `sellers.seller_app_key` |
| KYC, item acks | Not modelled yet (B4) |
