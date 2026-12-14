# Kisan Catalog Assistant: backend

Backend for a voice-first Android app that helps farmers list products on the ONDC network. This repo holds the API (`apps/api`) and the shared request/response schemas (`packages/contracts`). The mobile app will live in `apps/mobile` (not started yet).

Read [CLAUDE.md](CLAUDE.md) before changing anything. It has the design rules (no credentials in the app, DigiCatalog is the only catalogue store, and so on), the agreed stack and the conventions. The full design is in [the architecture proposal](Kisan%20Catalog%20Assistant%20system%20architecture%20proposal.md).

## What works today

Phone OTP sign-in for sellers:

| Method | Path | Auth | What it does |
| --- | --- | --- | --- |
| GET | `/healthz` | none | Liveness check |
| POST | `/v1/auth/otp/send` | none | Sends a 6-digit OTP to `phone`, bound to `deviceId` |
| POST | `/v1/auth/otp/verify` | none | Checks the OTP, creates the seller on first sign-in, returns tokens |
| POST | `/v1/auth/refresh` | none | Swaps a refresh token for a new pair (each refresh token works once) |
| POST | `/v1/auth/logout` | Bearer | Ends this sign-in here and the seller's DigiCatalog session; no body, returns 204 |
| GET | `/v1/me` | Bearer | Returns the signed-in seller |

Add a product from photos. The app sends our access token; the backend calls DigiCatalog with the seller's own DigiCatalog token, which stays in Redis. In the order the app uses them:

| Method | Path | What it does |
| --- | --- | --- |
| POST | `/v1/catalog/ai/extract` | Reads name, brand, category and sub-category off `photos` |
| GET | `/v1/catalog/categories`, `/v1/catalog/categories/{id}/sub-categories` | Category lists |
| GET, POST | `/v1/brands?name=`, `/v1/brands` | Finds a brand by exact name (`null` if missing); creates one from its name |
| GET | `/v1/catalog/duplicates?title=&brand=&subCategory=` | Up to 5 similar products |
| POST | `/v1/products` | Uploads `photos` with `categoryId`, returns `runId` |
| GET | `/v1/products/runs/{runId}` | Poll every 2.5 s: `processing`, `ready` with `productId`, or `failed` |
| GET | `/v1/products/{id}` | Loads the product, its errors and its quality score |
| GET | `/v1/catalog/template?category=&subCategory=`, `/v1/catalog/claim-categories` | Form fields and claim options |
| POST | `/v1/catalog/ai/image-tags`, `/claims`, `/text`, `/image` | AI suggestions; nothing is saved |
| POST | `/v1/catalog/quality` | Quality score |
| PUT | `/v1/products/{id}/draft` | Saves a draft; needs `turn` |
| POST | `/v1/products/{id}/submit` | Submits for review; `PRODUCT_INCOMPLETE` lists missing fields |
| POST | `/v1/products/variants` | Submits a product with its variants |

Calls with files are `multipart/form-data`: repeat the `photos` part per photo (JPEG or PNG, at most 5, 15 MB per request) and send objects as JSON text. On `DIGICATALOG_SESSION_EXPIRED` the seller must sign in with OTP again; refreshing our token does not help.

Request and response shapes are in [packages/contracts/src](packages/contracts/src). Errors are `application/problem+json` with a stable `code` from [errors.ts](packages/contracts/src/errors.ts). When the failure came from DigiCatalog, its full reply is in `error`.

## Prerequisites

- Node.js LTS
- Docker (for Postgres and Redis)
- pnpm, enabled through corepack:
  ```sh
  corepack enable --install-directory ~/.local/bin pnpm
  ```

## Getting started

```sh
docker compose -f infra/docker-compose.yml up -d   # Postgres on :5433, Redis on :6380
cp apps/api/.env.example apps/api/.env
pnpm install
pnpm --filter api db:migrate
pnpm dev                                            # API on http://localhost:4000
```

DigiCatalog sends and checks OTPs. Local dev uses DigiCatalog dev (`https://dev-digicatalog.ondc.tech/catalog/api/v1`) with `DIGICATALOG_OTP_BYPASS=true`: no SMS is sent and the OTP is `000000`. Only phones that already have a DigiCatalog dev account can sign in. Offline, run `pnpm --filter api mock:digicatalog` and point `DIGICATALOG_BASE_URL` at `http://localhost:4100` (any phone, OTP `123456`; numbers ending `0000` act as unregistered). Remove `DIGICATALOG_API_KEY` from an older `.env` (sign-in needs no key). If your `.env` predates this, `DEV_FIXED_OTP` in it is now ignored.

```sh
curl -s localhost:4000/v1/auth/otp/send -H 'content-type: application/json' \
  -d '{"phone":"9876543210","deviceId":"my-test-device"}'

curl -s localhost:4000/v1/auth/otp/verify -H 'content-type: application/json' \
  -d '{"phone":"9876543210","deviceId":"my-test-device","otp":"000000","language":"hi"}'
```

## Commands

| Command | What it does |
| --- | --- |
| `pnpm dev` | Runs the API and restarts it on file changes |
| `pnpm test` | Runs the Vitest suite. Needs Docker up. Uses the `kisan_test` database and Redis db 1, never your dev data |
| `pnpm typecheck` | Type-checks every package |
| `pnpm --filter api db:generate` | Creates a migration after you edit `apps/api/src/db/schema.ts` |
| `pnpm --filter api db:migrate` | Applies migrations to the dev database |

## Configuration

All settings are environment variables, read and checked once in [apps/api/src/config.ts](apps/api/src/config.ts). The API won't start if one is missing or invalid. See [.env.example](apps/api/.env.example) for the full list. In staging and production they come from Secret Manager. Never commit real values.

## Layout

```
apps/api/
  src/
    app.ts              builds the Fastify app (plugins, error handler, routes)
    server.ts           starts it
    config.ts           environment variables, checked with zod
    errors.ts           AppError and the problem+json error handler
    redis.ts            Redis client and the rate-limit counter
    db/                 Drizzle client and table definitions
    modules/auth/       OTP, JWT access tokens, refresh tokens, requireSeller
    modules/sellers/    seller lookup and GET /v1/me
    integrations/sms/   SMS gateway adapter (stub for now)
  drizzle/              generated SQL migrations
  test/                 Vitest tests
packages/contracts/     zod schemas and error codes shared with the mobile app
infra/                  docker-compose for local Postgres and Redis
```

## Not built yet

- SMS gateway (waiting on DLT registration)
- Play Integrity check on OTP send
- Idempotency keys, outbox and BullMQ jobs
- Consent, audit log, KYC
- DigiCatalog, Cosbo and the AI gateway
- Turborepo, lint, CI/CD, mobile app

The build order is in [CLAUDE.md](CLAUDE.md#build-order).
