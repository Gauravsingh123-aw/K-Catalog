---
name: kisan-backend
description: Recipes for building the Kisan Catalog Assistant backend (apps/api, packages/contracts): adding an endpoint, a module, an integration adapter, an outbox/relay job, a DB table, an error code, or a product-status transition. Use before writing or changing any backend code in this repo, including Fastify routes, zod contracts, Drizzle schema, BullMQ jobs, DigiCatalog/Cosbo/SMS/email/FCM adapters, the AI gateway, auth/OTP, consent, KYC, or webhooks.
---

# Kisan backend: how to build it

CLAUDE.md holds the rules (what may be stored, no credentials in the app, no conversation logic, REST only, the stack table). This skill is the *how*. If a recipe here conflicts with CLAUDE.md, CLAUDE.md wins. If it conflicts with an "Open decision", stop and ask.

## Before you write anything

1. **Is it allowed to exist?** The backend stores only: sellers, consents, snp_mappings (append-only), kyc_submissions (encrypted), brand_refs/product_refs (DigiCatalog IDs only), label_versions, compliance_rule_sets, packaging_orders (+events), ai_usage, idempotency_keys, outbox, audit_log. Anything else, such as product attributes, images, review comments or conversation turns, belongs in DigiCatalog or the app. Don't add it.
2. **Is it in the API list?** The app API is fixed in the proposal (`/v1/auth/*`, `/v1/me`, `/v1/consents`, `/v1/onboarding/*`, `/v1/media/upload-urls`, `/v1/catalog/*`, `/v1/brands`, `/v1/products/*`, `/v1/compliance/rules`, `/v1/labels`, `/v1/packaging-orders*`, `/v1/ai/{asr,tts,chat}`, `/hooks/cosbo`, `/hooks/email-inbound`). A new path needs a reason. Say it, don't silently add it.
3. **Does it touch an open decision?** That covers the LLM/speech provider, the Cosbo contract, DigiCatalog webhooks, where prompts live, and payments. Code it behind the adapter and record the assumption. Never hard-code a choice outside the adapter.
4. **Is the library in the CLAUDE.md stack table?** If not, ask first.

## Recipe: new endpoint

Order: contract → route → service → test.

1. **Contract** in `packages/contracts/src/<module>.ts`: request body, params, query and response as zod schemas, exported with inferred types. No inline shapes in routes.
2. **Error codes**: add any new code to `packages/contracts/src/errors.ts` (stable `SCREAMING_SNAKE` string, never renamed once shipped). The app maps each code to a spoken prompt, so a code means one thing the farmer can act on, e.g. `OTP_EXPIRED`, `OTP_ATTEMPTS_EXCEEDED`, `DRAFT_TURN_STALE`, `SNP_NOT_ACTIVE`.
3. **Route** in `apps/api/src/modules/<module>/routes.ts` using `fastify-type-provider-zod`. Attach the contract schemas so OpenAPI is generated from them.
4. **POST / PUT / PATCH**: the global hook in `src/idempotency.ts` already requires `Idempotency-Key` on every route, sign-in included (Redis, 2xx kept 24h; same key with a different body → 422 `IDEMPOTENCY_KEY_REUSED`). Nothing to add per route.
5. **Auth**: every `/v1/*` route except `otp/send`, `otp/verify` and `refresh` requires the access JWT: add `requireSeller` as an **onRequest** hook (so the idempotency key is scoped per seller). Take `sellerId` from the token, never from the body.
6. **Errors**: throw a typed error carrying a contract code. A single error handler renders `application/problem+json` (`type`, `title`, `status`, `code`, optional `detail`, optional `fields`). Never return free text the app must parse.
7. **Test** (Vitest): use `fastify.inject` for the happy path plus each error code the route can return. MSW for any outside HTTP.

## Recipe: a state change in an outside system (DigiCatalog, Cosbo, SMS, email, FCM)

Never call the outside system inline from a handler when the call changes state there.

1. In the **same DB transaction** as your own write, insert an `outbox` row: `{ id, kind, payload, idempotency_key, status: 'pending', attempts: 0, next_attempt_at }`.
2. Return to the app straight away (202 or the current state).
3. Add a handler for the new `kind` in `apps/api/src/jobs/outbox-relay.ts`. The **relay job** claims pending rows with `FOR UPDATE SKIP LOCKED`, calls the adapter, and marks the row `done`, or bumps `attempts` and `next_attempt_at` with backoff. After N attempts it goes to `dead` and raises an alert (outbox backlog is a day-one dashboard).
4. The adapter call passes the outbox `idempotency_key` downstream where the API supports it (Cosbo: our seller ID).

Reads (`GET /categories`, templates, job status, quality score) may be called inline through the adapter.

## Recipe: integration adapter

One folder per system: `apps/api/src/integrations/<system>/`.

- Call out through `postJson` in `integrations/http.ts` (undici, 10s timeouts) with the adapter's own `const breaker = circuitBreaker('<system>')` from `integrations/circuit-breaker.ts`. Only network errors, timeouts, 5xx and 429 trip it; an open circuit throws `CircuitOpenError`, which the outbox relay reschedules without spending an attempt. Credentials come from `config.ts`, never from a literal.
- It exports plain functions that take and return zod-validated types. Parse every response; an unexpected shape is an error, not a pass-through.
- Modules import the adapter only, never `undici` directly.
- Mock: a matching mock server in `infra/` for docker compose, plus MSW handlers for tests.
- **Cosbo**: the contract is assumed. Every assumption (endpoint, field, auth scheme, webhook shape, status values) goes in `integrations/cosbo/ASSUMPTIONS.md` when you make it.
- **AI providers**: one adapter per provider behind a common `asr` / `tts` / `chat` signature. Sarvam is the proposed default, not final.

## Recipe: inbound webhook (`/hooks/*`)

1. Verify the HMAC over the raw body (keep the raw body for that route) with a constant-time compare.
2. Reject if the timestamp is outside the replay window. Dedupe by the event ID using `idempotency_keys`.
3. Write the state change, the `audit_log` row and any follow-up `outbox` row in one transaction. Return 2xx fast.

## Recipe: DB table or column

1. Check it against the allow-list above.
2. Edit the Drizzle schema in `apps/api/src/db/schema/*.ts`, then run `pnpm --filter api db:generate` and commit the migration. Never hand-edit applied migrations.
3. Phone numbers are E.164. PAN and bank fields are per-field envelope-encrypted (KMS) columns and are never indexed in plaintext.
4. `snp_mappings`, `compliance_rule_sets`, `audit_log` and `packaging_order_events` are insert-only. No UPDATE or DELETE in code; add a new row.

## Recipe: product status (go-live)

Only `modules/golive` writes `product_refs.status`. Allowed transitions:

```
draft -> in_review            (submit_for_review accepted by DigiCatalog)
in_review -> approved | rejected | quarantined   (from job status poll)
rejected | quarantined -> draft                  (review-fix loop resubmits)
approved -> waiting_for_snp   (seller not active on Cosbo yet)
approved | waiting_for_snp -> sending            (seller active; Distribution triggered)
sending -> live               (Cosbo acked this item; set cosbo_ack_at)
```

Implement it as one `transition(productRefId, to, actor)` function with a transition table. It writes the `audit_log` in the same transaction and rejects anything else with `INVALID_STATUS_TRANSITION`. "live" requires both an active seller and the item ack. Never infer it.

## Recipe: draft save (`PUT /v1/products/{id}/draft`)

The body carries `turn`. In one statement, update `product_refs.last_turn` only when `turn > last_turn`. If no row is updated, return the current state with code `DRAFT_TURN_STALE` (the app drops it quietly). Then queue the DigiCatalog `op: save` through the outbox. The seller's language and session ID go as product attributes.

## Recipe: AI gateway (`/v1/ai/*`)

Pass-through only.

- Check the per-seller quota and rate limit in Redis.
- Forward to the provider adapter and stream TTS/chat back (the WebSocket for streaming).
- Write one `ai_usage` row (provider, model, units, cost_inr, seller, product).
- Store no prompt or conversation. Make no decisions based on content. Never log request or response bodies.
- Reject a request when the app sends something that looks like PAN, bank or OTP data to `chat`. Treat it as a bug and return `PII_IN_PROMPT`.

## Logging and audit checklist

- pino with redaction paths for `phone`, `pan`, `bank*`, `otp`, `authorization`, `*token*` and audio buffers. Log phones masked (`+91******1234`).
- Write an `audit_log` row (actor, action, target, at) for every consent, KYC submission, SNP mapping change and status change, in the same transaction.
- PostHog events carry no personal data.

## Done means

- `pnpm lint && pnpm typecheck && pnpm test` pass.
- The contract exists in `packages/contracts` and OpenAPI regenerates.
- Every new error code is in `errors.ts` and has a test.
- No secret, plaintext PII or conversation content is in code, logs or tables.
- CLAUDE.md is updated if you added a command, a stack choice, or settled an open decision.
