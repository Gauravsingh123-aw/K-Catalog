# DigiCatalog: assumed contract

Endpoints are not confirmed yet. Every guess lives here until the real docs arrive. Confirmed by the DigiCatalog team so far: OTP sign-in and registration API exists (phone + OTP only), access token lasts 72 h, there is a refresh token and refresh endpoint, the SMS sender is DLT-registered, PAN is sent separately before the first product.

| Call | Assumption |
| --- | --- |
| Auth on sign-in calls | `Authorization: Bearer <DIGICATALOG_API_KEY>` (programme key) on send, verify and refresh |
| Send OTP | `POST /v1/auth/otp/send` `{ phone }` (E.164) -> 2xx. OTP lives 5 min |
| Verify OTP | `POST /v1/auth/otp/verify` `{ phone, otp }` -> 2xx `{ tenant_id, access_token, refresh_token, expires_in, refresh_expires_in? }`. Creates the account for a new phone. Wrong OTP -> 4xx `{ code: OTP_INVALID \| OTP_EXPIRED \| OTP_ATTEMPTS_EXCEEDED }` |
| Refresh | `POST /v1/auth/token/refresh` `{ refresh_token }` -> 2xx same token shape; `refresh_token` may rotate (absent = keep the old one). Dead refresh token -> 401 |
| Refresh token lifetime | `refresh_expires_in` if sent, else 30 days |
| Seller calls (products, images, PAN) | `Authorization: Bearer <seller access token from dgAccessToken()>`; whether `tenant_id` also goes in the path or body is unknown |
| A new sign-in elsewhere | Does not invalidate the session our backend holds (unconfirmed) |
