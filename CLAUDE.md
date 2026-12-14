# Kisan Catalog Assistant

Voice-first, multilingual Android app that takes a low-literacy farmer from first launch to a product live on the ONDC network. The farmer uses only the mic and camera. Pilot target: 200 products live from 100 farmers, each mapped to one Seller Network Participant (SNP), Cosbo.

- Epic and stories: Jira TECH-2617 (epic), TECH-2618 to TECH-2622 (B1 to B5) on ondc-issue-logging-cohort1.atlassian.net
- Architecture proposal: https://claude.ai/artifact/NSfsY1A2JWU2p2f4uc6tAi
- End-to-end technical flow (board): https://claude.ai/artifact/SejXUuhPTDvx6vXvs25EgE

## Non-negotiable design rules

Do not break these. If a task seems to need it, stop and ask.

1. **The app holds no credentials.** DigiCatalog, Cosbo, SMS, email and AI-provider keys live only in the backend (Secret Manager). Never put a key, token or secret in `apps/mobile`, in env files bundled into the app, or in app traffic.
2. **AI agents run in the app. The backend holds no conversation logic.** The backend's AI gateway only forwards ASR, TTS and chat calls, enforces quotas and logs usage. It stores no conversation state and makes no decisions.
3. **DigiCatalog is the only catalogue store.** The backend never stores products, attributes, images, brands or review comments. It stores only references to DigiCatalog IDs.
4. **The backend stores only:** seller profiles (including each seller's two external IDs: `dg_tenant_id` from DigiCatalog sign-in and `seller_app_key` from the seller app, Cosbo at pilot), the seller's DigiCatalog session (token broker only, never in Postgres; see Seller identification), consent, SNP mapping (append-only history), KYC submissions (encrypted), label versions, packaging orders, plus plumbing (idempotency keys, outbox, audit log, AI usage).
5. **A product is "live" only after** the seller is active on Cosbo AND Cosbo has acknowledged the item. Approved but unmapped = "approved, waiting for SNP".
6. **Every user-facing step must work by voice and camera alone** in the farmer's language. No step may require reading or typing.
7. **REST only.** No GraphQL, no gRPC between app and backend.

## Stack

| Area | Choice |
| --- | --- |
| Language | TypeScript everywhere, `strict: true` |
| Monorepo | pnpm workspaces + Turborepo |
| Mobile | React Native + Expo (development build), Android only for the pilot |
| Mobile state | XState (conversation), TanStack Query (server state), Zustand (UI only) |
| Mobile storage | expo-sqlite with an outbox table |
| Mobile media | react-native-vision-camera, ML Kit text recognition (on device), Silero VAD on ONNX Runtime |
| Backend | Node.js LTS, Fastify, zod (fastify-type-provider-zod), OpenAPI generated from zod |
| Database | PostgreSQL (Cloud SQL), Drizzle ORM (postgres.js driver), drizzle-kit migrations |
| Jobs | BullMQ on Redis (Memorystore); ioredis for direct Redis use (OTP device binding, rate limits, refresh tokens, local DigiCatalog sessions) |
| HTTP client | undici, with timeouts, retries and a circuit breaker per integration |
| Auth | Phone OTP sent and checked by DigiCatalog; our own JWT via jose (2 h access, 72 h rotating refresh bound to device; same lifetimes as the DigiCatalog session) |
| Tests | Vitest everywhere; MSW for network mocks; contract tests against DigiCatalog staging and the Cosbo sandbox |
| Infra | GCP asia-south1; Docker -> GHCR -> GKE via GitHub Actions; EAS Build -> Play internal track |
| Observability | pino, OpenTelemetry, Sentry, PostHog (never send personal data); local logs: Loki + Grafana Alloy + Grafana (docker compose profile `logs`) |

Do not add a library that is not in this table without asking first. When a new choice is agreed, add it here.

## Repository layout

```
apps/
  mobile/            React Native + Expo app
    src/agents/      one folder per agent: prompt, tool schemas, XState machine
    src/voice/       recording, VAD, playback, TTS streaming
    src/camera/      capture, on-device quality checks, OCR
    src/outbox/      SQLite outbox and replay
    src/screens/     one screen per step; mic button, camera button, captions
  api/               Fastify API and worker (same codebase, two entry points)
    src/modules/     auth, ai-gateway, sellers, snp, catalog, golive, compliance, packaging, media, notify
    src/integrations/ digicatalog, cosbo, sms, email, fcm, ai-providers (one adapter each)
    src/jobs/        BullMQ processors
    src/db/          Drizzle schema and migrations
packages/
  contracts/         zod schemas for every request, response and error code; single source of truth
  config/            shared tsconfig, eslint, prettier
infra/               Dockerfile, k8s manifests, docker-compose for local dev
```

Rules: `apps/mobile` and `apps/api` import from `packages/*` only, never from each other. A module in `apps/api/src/modules` talks to an outside system only through its adapter in `src/integrations`.

## Commands

pnpm comes from corepack (`corepack enable --install-directory ~/.local/bin pnpm`). Keep this list current.

```
docker compose -f infra/docker-compose.yml up -d   # postgres :5433 (dbs kisan, kisan_test), redis :6380
cp apps/api/.env.example apps/api/.env
pnpm install
pnpm --filter api db:migrate
pnpm dev                    # api on :4000 + outbox worker (tsx watch)
pnpm test                   # vitest; needs docker compose up; uses kisan_test + redis db 1
pnpm typecheck
pnpm --filter api db:generate   # after editing apps/api/src/db/schema.ts
docker compose -f infra/docker-compose.yml --profile logs up -d   # + Loki/Alloy/Grafana; logs at http://localhost:3300 (Explore, {job="kisan"})
```

With `LOG_DIR` set (see `.env.example`) the api and worker also write their pino JSON to `logs/server.log` and `logs/worker.log`, which Alloy ships to Loki. Every response carries `x-request-id`; search it in Grafana to see one request's logs, including its outgoing calls (`msg="outgoing call"`, logged in `integrations/http.ts`). Outbox relay calls log under `outbox:<row id>`. `LOG_LEVEL=debug` adds request, response and outgoing-call bodies, passed through `scrub()` in `src/log.ts` (secrets removed, phones masked); never for `/v1/ai/*`.

Local dev signs in against DigiCatalog dev (`https://dev-digicatalog.ondc.tech/catalog/api/v1`) with `DIGICATALOG_OTP_BYPASS=true`: no SMS, OTP `000000`, only phones with a DigiCatalog dev account. Offline: `pnpm --filter api mock:digicatalog` starts a mock on :4100 (`infra/mock-digicatalog.ts`, OTP `123456`; phones ending `0000` have no account).

Not set up yet: Turborepo, lint (eslint/prettier in packages/config), mock Cosbo server (tests use undici MockAgent for both).

Integration keys (DigiCatalog, Cosbo) are read only in `apps/api/src/config.ts`. Config refuses `NODE_ENV=production` until the Secret Manager session store exists.

## Backend conventions

- Every request and response body is a zod schema in `packages/contracts`. Never declare a shape inline in a route.
- Every POST, PUT and PATCH requires an `Idempotency-Key` header, sign-in included (a 2G retry of verify/refresh gets the same tokens back). Stored in Redis by the hook in `apps/api/src/idempotency.ts`: 2xx responses kept 24 hours, errors not kept. A POST whose reply holds product data or images sets `config: { transient: true }`, so its reply is never kept.
- Draft saves carry a `turn` number. Drop any write whose turn is older than the stored one (`product_refs.last_turn`).
- Bodies with files are multipart, parsed by `src/multipart.ts` (Node's own parser, no library) into the same zod schemas as JSON. Multipart sent to an integration must use undici's `FormData`; its `request()` refuses the global one.
- Errors use problem+json (RFC 9457) with a stable `code` from `packages/contracts/errors`. The app maps each code to a spoken question; never return free-text errors the app has to parse. When DigiCatalog refused or failed a call, its whole reply goes back untouched as `error` (`AppError`'s `cause`), for people and support; the app acts on `code` only.
- Every call to DigiCatalog, Cosbo, SMS or email goes through the outbox and a relay job. Never call them inline in a request handler when the call changes state outside our system. Three exceptions, all inline: logout (the outbox would have to store the DigiCatalog token in Postgres), OTP sends, and the add-product writes in `modules/catalog` (the outbox would have to store the product and photos, which rule 3 forbids; the `Idempotency-Key` and a `message_id` derived from it cover retries).
- Product status is a state machine in `modules/golive`: `draft -> in_review -> approved -> waiting_for_snp -> sending -> live`, plus `rejected` and `quarantined`. Only that module changes status.
- Log with pino. Never log PAN, bank account, phone numbers in full, OTPs, tokens or audio.

## Seller identification

Sign-in is phone + OTP, sent and checked by DigiCatalog's login endpoints through our backend (`modules/auth/otp.ts`; contract and gaps in `integrations/digicatalog/ASSUMPTIONS.md`). DigiCatalog's verify reply gives the seller's user ID (stored as `dg_tenant_id`) and a DigiCatalog session (2 h access token, 72 h rotating refresh token). Login works only for a phone that already has a DigiCatalog account; otherwise the app gets `PHONE_NOT_REGISTERED`. DigiCatalog signup is not wired (see Open decisions). The backend saves `sellers.dg_tenant_id`, hands the session to the token broker, and gives the app only our own tokens. Our ID (`sellers.id`) stays the primary key everywhere; `dg_tenant_id` is just a column.

**Token broker** (`integrations/digicatalog/session.ts`): `saveDgSession` / `dgAccessToken(sellerId)`. Every DigiCatalog call made for a seller gets its token from `dgAccessToken`, which refreshes it shortly before expiry (one caller at a time, Redis lock) and throws `DgSessionExpiredError` when the seller must sign in again. Sessions are never tied to our tokens, never sent to the app, never stored in Postgres. Local and test: Redis `dg:session:<sellerId>`. Staging and production: Secret Manager `dg-session-<sellerId>` (agreed, not built yet; needs `@google-cloud/secret-manager`).

**Logout** (`POST /v1/auth/logout`): ends the sign-in at once (each of our tokens carries its sign-in's `sid`; Redis `revoked:<sid>`), then calls DigiCatalog `POST /users/logout` and drops the session. It always succeeds here, even when DigiCatalog is down. There is one DigiCatalog session per seller, so a second phone stays signed in with us but gets `DIGICATALOG_SESSION_EXPIRED`.

After first sign-in the app calls `POST /v1/sellers/register`. It saves the profile and, in the same transaction, queues the seller-app registration. Which fields go to the seller app is decided only in `toSellerAppSeller` in `modules/sellers/register.ts`. The relay stores the returned ID as `sellers.seller_app_key` (Cosbo uses our backend key, no per-seller session). The IDs never go to the app; it sees only `registration.{digicatalog,sellerApp}`: `not_started | pending | registered`. PAN is collected later, before the first product.

## Mobile conventions

- One action per screen: a large mic button, a camera button, and captions for a helper who can read.
- All prompts and replies are spoken in the farmer's language. On-screen words are minimal and icon-led.
- Every number the farmer gives (phone, PAN, bank, quantity, price) is read back aloud for confirmation.
- Fixed prompts are pre-recorded audio per language, bundled with the app. Only dynamic replies use live TTS.
- Every backend write goes through the outbox with an idempotency key, and works offline.
- Images: resize to about 1600 px on the long edge, about 80% quality, chunked resumable upload to signed URLs.
- Design for 2 GB RAM Android phones on 2G. Test on the cheapest pilot phone, not an emulator alone.

## AI layer

- Agents: conversation, category, photo coach, interview, story, brand, label preview, review fix. Each lives in `apps/mobile/src/agents/<name>/` with its prompt, tool schemas and machine.
- Agents call models only through the backend: `POST /v1/ai/asr`, `/v1/ai/tts`, `/v1/ai/chat`. Streaming goes through the gateway as a WebSocket.
- Speech provider for the pilot: Sarvam AI (Saaras for speech-to-text, Bulbul for text-to-speech) is the proposed default, behind a provider adapter so Bhashini can be added. Not final: confirm before hard-coding anything provider-specific outside the adapter.
- Never send PAN, bank details or OTPs to any model.
- Every prompt change must pass the recorded-farmer-audio test set for each pilot language.

## Integrations

**DigiCatalog** (one tenant per programme, credentials in Secret Manager):

Add product via images is built: contract in `API contract add product via image journey.md`, our endpoints in `modules/catalog/routes.ts`, what dev really does in `integrations/digicatalog/ASSUMPTIONS.md`. DigiCatalog's quarantine endpoints return other tenants' products, so always check `tenant_id` before using one.

- `POST /v1/intake/brand`: create the farmer's brand, farmer as owner
- `POST /v1/intake/images`: all photos of one product as one batch, with a category hint
- `POST /v1/intake/product`: `op: save` on every turn, `op: submit_for_review` on confirmation
- `product.extract`, `product.verify`, `text.enhance`: pass through results
- `GET /categories`, category templates, `POST /v1/quality/score`
- `GET /v1/jobs/{job_id}/status`: poll with backoff; return quarantine reasons and review comments in structured form
- Every product carries the seller's language and the session ID as attributes

**Cosbo (SNP):** API not yet specified; documents have been requested. Build against a mock in `infra/` from an assumed contract (seller create with idempotency key = our seller ID, KYC status webhook, per-item catalogue ack). Keep every assumption in `apps/api/src/integrations/cosbo/ASSUMPTIONS.md`.

**SMS:** none of our own for now: DigiCatalog sends the sign-in OTP from its DLT-registered sender. **Email:** one structured email per packaging order to the Amazing India team. **Push:** FCM.

## Security

- PAN and bank fields: per-field envelope encryption with Cloud KMS. KYC images in a separate bucket with customer-managed keys.
- OTP: expiry and attempts enforced by DigiCatalog; we add rate limits per phone, device and IP, bind the OTP to the device that asked for it, and require a Play Integrity token.
- Inbound webhooks: verify HMAC signature and reject outside the replay window.
- Audit log every consent, KYC submission, SNP mapping change and product status change, with actor and timestamp.
- Consent is spoken, per purpose, stored with terms version and audio hash (DPDP Act, 2023).

## Open decisions: ask, don't pick

- DigiCatalog signup for farmers: it needs a verified email and a password, which breaks voice-only. Ask DigiCatalog for a phone-only signup; role will be `seller`
- Pilot languages (decides whether Sarvam's TTS language list is enough)
- LLM provider (Claude vs Gemini bake-off)
- Speech provider final choice (Sarvam proposed; Bhashini access being explored)
- Whether prompts ship in the app bundle or as versioned config from the backend
- Cosbo API contract, KYC fields and the DigiCatalog -> Cosbo connector
- Whether DigiCatalog offers webhooks for job status
- Buyer orders, fulfilment and payouts (not in the tickets yet)
- Packaging payment at pilot, and how the Amazing India team updates order status

When one is decided, move it into the right section above and delete it here.

## Build order

1. Foundations: monorepo, CI/CD, local docker compose, staging on GKE, auth with OTP, consent
2. Voice shell, AI gateway, speech provider adapter
3. DigiCatalog adapter and capture flow up to a saved draft
4. Quality, compliance, label preview, submit, review loop
5. Cosbo onboarding, go-live gate, Distribution (once Cosbo docs arrive)
6. Packaging orders
7. Pilot hardening: dashboards, alerts, load test, security review, Play internal track
