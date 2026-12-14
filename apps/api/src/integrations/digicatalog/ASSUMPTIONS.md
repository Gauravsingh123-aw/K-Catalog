# DigiCatalog: contract and open points

Login follows the DigiCatalog "Registration & login API contract" (https://claude.ai/artifact/6QVNzUKXnhr44HoMWDYbMt), read 2026-12-11. Lines marked **assumed** are not in that contract.

## Confirmed by the contract

| Item | Value |
| --- | --- |
| Base URL | `https://dev-digicatalog.ondc.tech/catalog/api/v1` (dev) = `DIGICATALOG_BASE_URL`; paths below are relative to it |
| Envelope | `{ success, message, data }`; failure = non-2xx or `success: false`, with `errorCode` and `details` |
| Auth header | None on sign-in calls; refresh carries `Authorization: Bearer <access token>` (may be expired) |
| Send login OTP | `POST /auth/otp/start` `{ phone, purpose: "login", is_bypass? }` -> 200. No account for the phone -> 404 `GEN_404` |
| Verify login OTP | `POST /auth/otp/verify` `{ phone, purpose: "login", code }` -> 200 session payload. Wrong or expired -> 401 `AUTH_000` (one code for both) |
| Session payload | `data: { token, refresh_token, roles, permissions, user: { id, ... } }`. `user.id` = JWT `sub`; we store it as `sellers.dg_tenant_id` |
| Tokens | Access: JWT RS256, 2 h. Refresh: JWT HS256, 72 h. Lifetimes are not in the body: we read `exp` from the JWTs (not verified; we only need the time) |
| Refresh | `POST /auth/refresh` `{ refresh_token }` -> session payload with a new refresh token; the old one is dead (rotation) |
| Logout | `POST /users/logout`, bearer, no body. Not in the contract; given by the team on 2026-12-14. On dev a missing token gets 401 `AUTH_000`, a bad one 401 `AUTH_002`; without a `Content-Length` header the load balancer replies 411 (undici sends it). The 2xx reply is unseen |
| OTP | 6 digits, 150 s lifetime, at most 5 verify attempts, then blocked 5 min with message "too many attempts; try again in 5 minutes" |
| `is_bypass` | dev/uat only; no SMS is delivered and verify accepts `000000` (seen on dev, 2026-12-11). Sent when `DIGICATALOG_OTP_BYPASS=true` |

## Assumed or open

| Item | Assumption |
| --- | --- |
| Signup | Not used. DigiCatalog signup needs phone OTP + email OTP + password + role; farmers have no email and must not type. A phone-only signup is to be requested from DigiCatalog. Until then a phone with no account gets `PHONE_NOT_REGISTERED`. Role to use when signup comes: `seller` |
| Too many attempts | Status and `errorCode` not confirmed: we match the message text. If it comes as 429 it also counts as an outage in the circuit breaker |
| Dead refresh token | **assumed** 401 |
| Rate limit on send | None server-side on dev (client-side waits only); we apply our own per phone, device and IP |
| Logout scope | Unknown whether it ends only this session or all of the user's DigiCatalog sessions (web included), and whether it kills the refresh token |
| A new sign-in elsewhere | **assumed** not to invalidate the session our backend holds |

# Add product via images

Contract: `API contract add product via image journey.md` (repo root). Code: `catalog.ts`. Every call carries `Authorization: Bearer <dgAccessToken(sellerId)>`; `tenant_id` is `sellers.dg_tenant_id`.

## Seen on dev with read-only calls, 2026-12-14

| Item | What dev does |
| --- | --- |
| Categories (contract open point 3) | Readable by the account tested (role `brand`): only Electronics (10) and Grocery (20). No fallback ids needed |
| Envelopes | `/intake/jobs/*` and `/intake/quarantine*` reply bare; `/backoffice/*`, dedup and quality score under `data` |
| **Tenant isolation** | `GET /intake/quarantine` also returns other tenants' entries. We compare `tenant_id` ourselves before returning or saving a held product. **Raise with DigiCatalog** |
| Held product | `validation_errors` holds one summary (`cqi`); the per-field problems are in `cqi.failed`, returned to the app as `quality.failed` |
| Brand rows | The name is in `name`; `page_size=100` works |
| Bad product id | 400 `GEN_003`, not 404 |

## Assumed or open

| Item | Assumption |
| --- | --- |
| Writes | `/intake/brand`, `/intake/images`, `/intake/product(s)` and the multipart AI calls were **not** run against dev (they create data or cost money); only against `infra/mock-digicatalog.ts` |
| Passed product | `GET /backoffice/products/{id}` accepted bare or under `data`. We **assume** DigiCatalog refuses another tenant's product: the reply has no known owner field to check |
| Run id | `run_id`, `job_id` or `group_id`, or camelCase, top level or under `data` (open point 2) |
| Adhoc brand | Name only is accepted (open points 9 to 11) |
| Confirmed name, brand, sub-category | Not sent with the photos (open point 1). The app puts them in the first draft save |
| Retries | `message_id` is derived from the app's `Idempotency-Key`, which we also send as a header. **Assumed** harmless; whether DigiCatalog dedupes on either is unknown |
| Held submit without a run id | We return the held item's own run id (open point 5) |
| Variants of a passed product | May create the main product twice (open point 6) |
| Image URLs | Relative (`dgc-public-images/media/...`); the host the app should load them from is unknown |
| Seller language and session ID | CLAUDE.md wants them as product attributes; the attribute names are unknown, so they are not sent yet |
