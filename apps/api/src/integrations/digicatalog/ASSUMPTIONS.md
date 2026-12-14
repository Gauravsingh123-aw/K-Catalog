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
| OTP | 6 digits, 150 s lifetime, at most 5 verify attempts, then blocked 5 min with message "too many attempts; try again in 5 minutes" |
| `is_bypass` | dev/uat only; no SMS is delivered and verify accepts `000000` (seen on dev, 2026-12-11). Sent when `DIGICATALOG_OTP_BYPASS=true` |

## Assumed or open

| Item | Assumption |
| --- | --- |
| Signup | Not used. DigiCatalog signup needs phone OTP + email OTP + password + role; farmers have no email and must not type. A phone-only signup is to be requested from DigiCatalog. Until then a phone with no account gets `PHONE_NOT_REGISTERED`. Role to use when signup comes: `seller` |
| Too many attempts | Status and `errorCode` not confirmed: we match the message text. If it comes as 429 it also counts as an outage in the circuit breaker |
| Dead refresh token | **assumed** 401 |
| Rate limit on send | None server-side on dev (client-side waits only); we apply our own per phone, device and IP |
| Seller calls (products, images, PAN) | **assumed** `Authorization: Bearer <seller access token from dgAccessToken()>`; whether the user ID also goes in the path or body is unknown |
| A new sign-in elsewhere | **assumed** not to invalidate the session our backend holds |
