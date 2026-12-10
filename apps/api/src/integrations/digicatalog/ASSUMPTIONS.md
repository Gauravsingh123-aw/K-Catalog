# DigiCatalog: assumed contract

Endpoints beyond B3 are not specified yet. Every guess lives here until confirmed.

| Call | Assumption |
| --- | --- |
| Auth | `Authorization: Bearer <DIGICATALOG_API_KEY>`, one key per programme tenant |
| Register seller | `POST /v1/sellers` with `{ name, phone, language, pincode }`, `Idempotency-Key: dg-seller-<our seller id>`; replies 2xx `{ seller_id }`. We store `seller_id` as `sellers.dg_key` |
