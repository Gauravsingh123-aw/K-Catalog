# Kisan Catalog Assistant: system architecture proposal

Dec 9, 2026 · @Gaurav

## Summary

We propose an Android-first React Native (Expo) app that runs the AI agents on the phone, a thin Node.js + TypeScript backend on GKE that holds every key and business rule, and DigiCatalog and Cosbo as the systems of record for catalogue and seller. The pilot target from the epic is 200 products live from 100 farmers, each mapped to an SNP (here, Cosbo).

Design rules carried over from TECH-2617 to TECH-2622:

- The farmer uses only the mic and camera, in their own language, at every step.
- The AI agents run in the app. The backend holds no conversation logic.
- The app holds no credentials. DigiCatalog, Cosbo and model-provider keys stay in the backend.
- DigiCatalog is the only catalogue store. The backend stores only sellers, consent, SNP mapping, label versions and packaging orders.
- A product shows as live only after Cosbo has an active seller and acknowledges the item.

Headline choices, all open in **Decisions to make**: React Native + Expo; Node.js + TypeScript with Fastify; PostgreSQL and Redis; GCP Mumbai on GKE, reusing DigiCatalog's Docker → GHCR → GKE pipeline; and a pass-through AI gateway so speech and LLM calls never need a key on the phone.

## Architecture overview

The system has three layers: the farmer's phone, the Kisan backend in Google Cloud, and outside services. The phone talks only to the backend, and only the backend talks out.

&#91;embedded content: System architecture · phone, Google Cloud, external services\]

Requests pass through the edge to the API. Workers in the same codebase handle polling, retries and sends. DigiCatalog Distribution carries approved items on to Cosbo, which is not drawn as a line because that connector is still to be confirmed. The step-by-step flow is on the team's [Kisan × Cosbo technical flow](https://claude.ai/artifact/SejXUuhPTDvx6vXvs25EgE) board.

## Mobile app

The app is Android-only for the pilot, written in TypeScript with React Native and Expo, and built for low-end phones on 2G and 3G networks. It has four parts: a voice shell, the agent runtime, on-device ML and an offline outbox.

| Concern | Choice | Why |
| --- | --- | --- |
| Framework | React Native + Expo (development build), TypeScript | Same language as the backend and DigiCatalog web; shared zod contracts; EAS Update ships JavaScript fixes without a Play release |
| Conversation state | XState state machine | The flow branches and loops (KYC retry, fix loops), so a machine is easier to test than nested screens |
| Server state | TanStack Query | Matches DigiCatalog's choice; handles polling and cache |
| Local storage | SQLite (expo-sqlite) with an outbox table | Drafts, photos and pending calls survive no network and app kills |
| Audio | 16 kHz mono recording; on-device voice activity detection (Silero VAD on ONNX Runtime) | Sends only speech, which cuts upload size and speech-to-text cost |
| Camera | react-native-vision-camera with a frame processor for blur and brightness | Coaches the farmer before the shot, not after the upload |
| Document OCR | Google ML Kit text recognition, on device | Reads PAN and bank documents offline; the digits are read back aloud before anything is sent |
| OTP | Android SMS Retriever API | Reads the OTP without asking for SMS permission |
| Push | Firebase Cloud Messaging | Review results and go-live news, spoken when opened |
| Uploads | Resize to about 1600 px on the long edge, about 80% JPEG quality, chunked upload to signed Cloud Storage URLs | Works on 2G and resumes after drops |
| App attestation | Play Integrity API token at sign-in | Stops scripted abuse of OTP and AI quotas |
| Crashes and analytics | Sentry; PostHog with no personal data | Find failures; measure the funnel to live |

Rules the app follows:

- Every write to the backend carries an idempotency key. Every draft save also carries a turn number, so a late write never overwrites a newer one.
- The outbox replays calls in order when the network returns, and tells the farmer by voice what is still waiting.
- Screens show one action at a time: a big mic button, a camera button, and captions for a helper who can read.
- Spoken prompts and replies come in the farmer's chosen language; the few on-screen words are icon-led.

## AI layer

The agents run in the app as one XState orchestrator, with a system prompt and a tool set for each agent. Every model call goes through a stateless AI gateway in the backend, so no provider key ships in the app and the backend still holds no conversation logic.

One conversational turn:

1. On-device voice detection cuts the recording to the farmer's speech.
2. The app sends the audio to `POST /v1/ai/asr` and gets text back.
3. The app sends the active agent's prompt, the conversation so far and its tool schemas to `POST /v1/ai/chat`.
4. The model's tool calls run in the app, against the backend's REST API (save draft, fetch template, submit).
5. The reply text goes to `POST /v1/ai/tts`; audio streams back so playback starts before the whole reply is ready.

| Agent | What it does | What it calls |
| --- | --- | --- |
| Conversation | Greets, detects intent, hands over to the right agent | No tools |
| Category | Picks the category from speech and photos | Categories and category templates |
| Photo coach | Guides framing and light, rejects blurred shots on device | On-device checks; image batch upload |
| Interview | Speaks back extracted facts and fills the template turn by turn | Extraction result; draft save |
| Story | Writes the product description in the farmer's language | DigiCatalog text.enhance, through the backend |
| Brand | Name by voice, clash check, a template logo from the name | Brand intake |
| Label preview | Builds the label and checks it against the compliance rules | Compliance rules; label version |
| Review fix | Turns each review comment into a spoken question, then resubmits | Review comments; submit |

What the AI gateway does, and only this:

- Forwards ASR, TTS and chat calls to the chosen provider, with keys from Secret Manager.
- Enforces per-seller quotas and rate limits.
- Records usage (seconds of audio, tokens, cost in INR) per seller and per product.
- Keeps personal data out of logs and turns off provider data retention where the provider allows it.
- Stores nothing about the conversation and makes no decisions.

Providers are chosen by a bake-off, not up front. For speech, compare Bhashini, Sarvam AI and Google Cloud Speech-to-Text on recorded farmer audio in the pilot languages. For the LLM, compare Claude and Gemini on tool calling in Hindi and the pilot's regional languages. The gateway's adapters make either choice swappable later.

Targets to agree before build: time from the end of the farmer's speech to the start of the spoken reply, AI cost per product taken live, and a test set of real farmer recordings per language that every prompt change must pass.

## Backend

The backend is one Node.js LTS + TypeScript codebase that runs as two deployments, an API and a worker. It is REST only, as DigiCatalog is, and every request and response is a zod schema shared with the app.

| Layer | Choice |
| --- | --- |
| Runtime and framework | Node.js LTS, Fastify |
| Contracts | zod schemas in a shared package; OpenAPI generated from them |
| Database access | Drizzle ORM and drizzle-kit migrations on PostgreSQL |
| Jobs | BullMQ on Redis |
| Outbound HTTP | undici with timeouts, retries and a circuit breaker per integration |
| Auth tokens | JWT via jose |
| Logs and traces | pino, OpenTelemetry |
| Tests | Vitest; contract tests against DigiCatalog staging and the Cosbo sandbox |

| Module | Owns | Ticket |
| --- | --- | --- |
| Auth | OTP send and verify, sessions, refresh rotation, Play Integrity check | B1 |
| AI gateway | Pass-through to speech and LLM providers | B1 |
| Sellers | Profile, consent records, find-or-create by phone | B2 |
| SNP | Mapping and its history, Cosbo seller onboarding, KYC status | B2, B4 |
| Catalog | DigiCatalog adapter: brand, images, draft, submit, quality, jobs, review | B3 |
| Go-live | Product status: draft, in review, approved, waiting for SNP, sending, live, rejected | B4 |
| Compliance | Versioned rule sets per category; label checklist | B6 |
| Packaging | Orders, email to Amazing India, status updates | B5 |
| Media | Signed upload URLs for photos, KYC documents and label previews | B3 |
| Notifications | FCM push with the text the app speaks | B5 |

API for the app:

| Method and path | Purpose |
| --- | --- |
| `POST /v1/auth/otp/send` | Send OTP |
| `POST /v1/auth/otp/verify` | Verify OTP; returns tokens |
| `POST /v1/auth/refresh` | Rotate tokens |
| `POST /v1/consents` | Record voice consent |
| `GET` / `PATCH /v1/me` | Seller profile |
| `POST /v1/onboarding/cosbo` | Submit fields and KYC documents for Cosbo |
| `GET /v1/onboarding/status` | KYC and mapping status |
| `POST /v1/media/upload-urls` | Signed upload URLs |
| `GET /v1/catalog/categories` | Category list |
| `GET /v1/catalog/categories/{id}/template` | Category template |
| `POST /v1/brands` | Create brand |
| `POST /v1/products` | Start a product |
| `POST /v1/products/{id}/images` | Submit the photo batch |
| `PUT /v1/products/{id}/draft` | Save a draft turn |
| `POST /v1/products/{id}/quality` | Quality score |
| `POST /v1/products/{id}/submit` | Submit for review |
| `GET /v1/products/{id}` | Status, review comments, go-live state |
| `GET /v1/compliance/rules` | Rules for a category |
| `POST /v1/labels` | Save a label version |
| `POST /v1/packaging-orders` | Place a packaging order |
| `GET /v1/packaging-orders/{id}` | Order status |
| `POST /v1/ai/asr`, `/tts`, `/chat` | AI gateway |

Inbound webhooks: `POST /hooks/cosbo` (KYC result, item acks) and `POST /hooks/email-inbound` (Amazing India replies), each signature-checked.

Rules across all modules:

- Every POST and PUT takes an `Idempotency-Key` header; keys are kept for 24 hours.
- Errors use the problem+json format (RFC 9457) with a stable `code`; the app maps each code to a spoken question in the farmer's language.
- Calls to DigiCatalog, Cosbo, SMS and email go through an outbox table and a relay job, so a crash never loses or doubles a call.
- Workers poll DigiCatalog job status with backoff, retry failed sends, trigger Distribution, send packaging emails and push notifications.

## Integrations

Only the backend talks to outside systems, each through its own adapter. Cosbo's side is not specified yet; it waits on the documents requested from them.

| System | How we connect | Credentials | Notes |
| --- | --- | --- | --- |
| DigiCatalog | REST, the endpoints listed in B3 | One service credential per programme tenant, in Secret Manager | Poll `GET /v1/jobs/{job_id}/status` with backoff unless DigiCatalog offers webhooks |
| Cosbo (SNP) | REST and webhooks, assumed | To confirm: API key or OAuth | Seller creation, KYC result, per-item acks; idempotency key = our seller ID |
| DigiCatalog Distribution → Cosbo | Connector to confirm | Held by DigiCatalog | The backend triggers it per seller and records Cosbo's ack per item |
| SMS gateway (MSG91 or Gupshup) | REST | API key | Sender ID and OTP template must be registered on DLT, as TRAI requires; start registration now |
| Email (SendGrid or Amazon SES) | Outbound email; inbound parse webhook | API key | One email per packaging order; replies parsed for status keywords |
| Firebase Cloud Messaging | HTTP v1 API | Service account | Push only; the text to speak travels in the payload |
| Speech and LLM providers | Through the AI gateway | Keys in Secret Manager | Chosen by bake-off; swappable adapters |

## Data model

The backend's PostgreSQL holds only what B1 allows, plus references to DigiCatalog IDs. Products, attributes, images, brands and review comments stay in DigiCatalog.

| Table | Key fields | Notes |
| --- | --- | --- |
| `sellers` | id, phone (E.164, unique), language, name, status | One row per farmer, found by phone |
| `consents` | seller\_id, terms\_version, audio\_object, audio\_sha256, locale, device\_id, accepted\_at | Voice consent; audio kept in Cloud Storage |
| `snp_mappings` | seller\_id, snp, cosbo\_seller\_id, status, actor, created\_at | Append-only history, as B4 asks |
| `kyc_submissions` | seller\_id, encrypted fields, document objects, cosbo\_status, reason\_code | PAN and bank fields encrypted per field |
| `brand_refs` | seller\_id, digicatalog\_brand\_id | Reference only |
| `product_refs` | seller\_id, digicatalog\_product\_id, last\_turn, status, distribution\_status, cosbo\_ack\_at | Drives the go-live state |
| `label_versions` | product\_ref\_id, rules\_version, preview\_object, approved\_at | Which rule set the label passed |
| `compliance_rule_sets` | version, category, rules (jsonb), active\_from | Versioned, never edited in place |
| `packaging_orders` | seller\_id, product\_ref\_id, pack\_format, quantity, address, status | Status history in `packaging_order_events` |
| `ai_usage` | seller\_id, product\_ref\_id, provider, model, units, cost\_inr | Cost per product live |
| `idempotency_keys`, `outbox`, `audit_log` | — | Plumbing for safe retries and the audit trail |

## Security and compliance

KYC and bank data make this a personal-data system under India's DPDP Act, 2023, so consent, encryption and audit are built in from the first sprint.

- **Consent:** spoken consent per purpose (selling, sharing with Cosbo, KYC), stored with the terms version and an audio hash. The farmer can withdraw by voice.
- **Personal data:** PAN and bank fields encrypted per field with Cloud KMS envelope encryption, masked in logs and traces. KYC images sit in a separate Cloud Storage bucket with customer-managed keys; the retention period is to be agreed with Cosbo.
- **Secrets:** all keys in Secret Manager, read through Workload Identity. None in the repository or the app.
- **Sessions:** 15-minute access JWT; 30-day rotating refresh token bound to the device; revocation list in Redis.
- **OTP:** 6 digits, 5-minute expiry, 3 attempts, rate limits per phone, device and IP; a Play Integrity token is required to send one.
- **Edge:** Cloud Armor rules and rate limits in front of the load balancer; TLS everywhere.
- **Webhooks:** HMAC signature and a replay window on every inbound call.
- **Audit:** every consent, KYC submission, SNP mapping change and status change logged with actor and time.
- **AI:** prompts carry only what the turn needs; no PAN or bank data is ever sent to a model.

## Infrastructure and delivery

Everything runs in Google Cloud's Mumbai region (asia-south1) and ships through the same Docker → GHCR → GKE pipeline DigiCatalog already uses.

| Piece | Choice |
| --- | --- |
| Compute | GKE: API deployment (2 replicas to start) and worker deployment, with autoscaling |
| Database | Cloud SQL for PostgreSQL; high availability in production |
| Cache and queues | Memorystore for Redis |
| Files | Cloud Storage: photos in transit, KYC documents, consent audio, label previews |
| Keys | Secret Manager and Cloud KMS |
| Edge | Cloud Load Balancing with Cloud Armor |
| Repository | One monorepo (pnpm workspaces + Turborepo): `apps/mobile`, `apps/api`, `packages/contracts` |
| Backend CI/CD | GitHub Actions: lint, typecheck, Vitest, Docker build → GHCR → GKE; migrations run as a pre-deploy job |
| App CI/CD | EAS Build → Google Play internal testing track for the pilot; EAS Update for JavaScript-only fixes |
| Observability | OpenTelemetry traces into Cloud Trace and Cloud Logging; Sentry for app and API; PostHog funnel with no personal data |

Three environments:

- **Local:** Docker Compose with Postgres, Redis and mock DigiCatalog and Cosbo servers built from their contracts.
- **Staging:** DigiCatalog staging and the Cosbo sandbox; the pilot team's test phones.
- **Production:** the pilot.

Dashboards from day one: time from sign-in to live, speech-recognition failures, AI cost per product, KYC turnaround, Cosbo ack failures and outbox backlog. Each has an alert.

## Decisions to make

Nine choices shape the build. The first three matter most because they are the hardest to reverse.

| # | Decision | Options | Recommendation | Why |
| --- | --- | --- | --- | --- |
| 1 | Where model calls run | App calls a backend AI gateway; on-device models; agents in the backend | AI gateway | Keeps keys off the phone and the backend free of conversation logic. On-device models are too weak in Indian languages on low-end phones; backend agents break the epic's rule |
| 2 | Mobile framework | React Native + Expo; Flutter; native Kotlin | React Native + Expo | TypeScript across the team and shared contracts. Flutter runs smoother on low-end phones but adds a language; Kotlin is fastest at runtime and slowest to build |
| 3 | Speech provider | Bhashini; Sarvam AI; Google Cloud Speech-to-Text | Decide by bake-off | Accuracy on real farmer audio in the pilot languages is the only test that counts |
| 4 | LLM | Claude; Gemini; others | Decide by bake-off | Tool calling in Hindi and regional languages, latency and cost per product |
| 5 | Where prompts live | In the app bundle; versioned config served by the backend | Versioned config | Prompts change without a Play release; the backend serves them but runs no logic |
| 6 | Runtime | GKE; Cloud Run | GKE | Reuses DigiCatalog's pipeline. Cloud Run needs less ops work if the team prefers |
| 7 | ORM | Drizzle; Prisma | Drizzle | Close to SQL, light at runtime, simple migrations |
| 8 | DigiCatalog status updates | Polling; webhooks | Poll now, switch if webhooks exist | Works today with the B3 endpoints |
| 9 | SNP choice at pilot | One assigned SNP; farmer picks from a list | One assigned SNP (Cosbo) | Removes a screen and a branch; the epic leaves this open |

## Risks and build order

The biggest risk is Cosbo: its seller API, catalogue format and the DigiCatalog → Cosbo connector are unconfirmed, and go-live depends on all three.

| Risk | Effect | Mitigation |
| --- | --- | --- |
| Cosbo API not specified | Onboarding and go-live blocked | Build against a mock from our assumed contract; swap when their docs arrive |
| No DigiCatalog → Cosbo connector | Products never reach the network | Ask DigiCatalog now; fallback is a backend push to Cosbo |
| DLT registration lead time | No OTP SMS in production | Start sender ID and template registration this week |
| Speech accuracy in dialects | Farmers repeat themselves and drop off | Bake-off on real audio; read back every number |
| Low-end phone performance | Slow, crashing app | Test on the cheapest pilot phone from sprint one |
| AI cost | Cost per product too high | Usage tracked per product; cheaper model for routine turns |
| Buyer orders, fulfilment and payouts not designed | A live product cannot be sold | Write those stories before pilot launch |

Suggested build order:

1. Foundations: monorepo, CI/CD, staging on GKE, auth with OTP, consent.
2. Voice shell, AI gateway and the speech bake-off.
3. DigiCatalog adapter and the capture flow up to a saved draft.
4. Quality, compliance, label preview, submit and the review loop.
5. Cosbo onboarding, the go-live gate and Distribution, once Cosbo's docs arrive.
6. Packaging orders through the Amazing India team.
7. Pilot hardening: dashboards and alerts, load test, security review, Play internal track.
