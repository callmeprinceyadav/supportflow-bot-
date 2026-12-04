# Technical decision record

| ID | Decision | Why | Revisit when |
|---|---|---|---|
| ADR-001 | npm workspaces (not pnpm) | Already installed; zero global tooling | Install times/disk become painful |
| ADR-002 | Native PostgreSQL 16 + pgvector 0.6.0 via apt, not Docker | No Docker on the 2-CPU shared dev server; compose file kept for other machines | Moving to Docker/RDS. NB pgvector 0.6 lacks iterative scans (0.8+); measure filtered HNSW recall in Phase 4 |
| ADR-003 | Dedicated Redis on :6380 | Existing :6379 instance belongs to other apps | n/a |
| ADR-004 | Ports web 3100 / api 4100 | 3000/4000 used by PM2 apps | n/a |
| ADR-005 | Prisma pinned 7.10.1 (not 8 RC); driver adapter `@prisma/adapter-pg`; config in `prisma.config.ts` | Stable line; v7 requires adapter + explicit generator output | Prisma 8 GA |
| ADR-006 | TypeScript 5.9, not 7.x | 7.x is a new native rewrite; toolchain support unproven | Next/Prisma/Vitest officially support 7 |
| ADR-007 | ioredis 5, not 6 | BullMQ is built against ioredis 5 | BullMQ moves to 6 |
| ADR-008 | Next proxies /api to Express | Same-site cookies, no CORS | n/a |
| ADR-009 | Run TS via tsx (no build step) in dev/start | Simplicity; revisit for production images (Phase 9) | Phase 9 |

## Known / accepted
- `npm audit`: 3 high, all `effect` ReDoS inside the Prisma **CLI** (dev tooling, not in app runtime). npm's suggested "fix" is a downgrade to Prisma 6, so it is not applied.
- shadcn/ui is deferred to Phase 3, when real components are first needed.

## Phase 2 decisions
| ID | Decision | Why | Revisit when |
|---|---|---|---|
| ADR-010 | Embedding column `vector(768)` | Gemini embedding models can return reduced dimensions; 768 keeps storage/index small and is under pgvector's 2000-dim HNSW limit. **Verify the exact model + `outputDimensionality` in Phase 4** before relying on it | Phase 4 model choice |
| ADR-011 | Composite FKs `(parentId, organisationId)` everywhere | The database rejects cross-tenant rows even if app code has a bug (proved in `db-isolation.test.ts`) | Never: this is the core guarantee |
| ADR-012 | Role lives on `OrganisationMembership`, memberships are soft-removed (`status=REMOVED`) | One user, many orgs; history (tickets, comments) keeps valid references | n/a |
| ADR-013 | Server-side sessions: random 256-bit token in httpOnly SameSite=Lax cookie; only its SHA-256 stored | Revocable (logout / password reset kill sessions); XSS cannot read it; no JWT in localStorage | Mobile/3rd-party API clients |
| ADR-014 | Redis read-through cache in front of Postgres for session, role, profile, memberships; Postgres is the source of truth | Auth path costs 0 DB queries when warm (tested). Redis loss = slower, never logged-out or wrong | Real load: then measure and cache more reads |
| ADR-015 | Cache invalidation is explicit on every membership/session write, plus a 60 s TTL as a backstop | A removed/demoted user must lose access on the next request (tested) | n/a |
| ADR-016 | Rate limits in Redis (fixed window) fail **open** if Redis is down | Personal-site availability over brute-force protection that depends on a cache | Scaling / higher-value accounts: fail closed or add a fallback |
| ADR-017 | argon2id via `@node-rs/argon2` (OWASP-minimum params, library defaults) | Recommended algorithm, prebuilt for linux-arm64, no hand-rolled crypto | Raise cost when hardware allows |
| ADR-018 | Keep the Next.js `/api` proxy; browser never calls :4100 | Same-origin cookie, no CORS, port 4100 stays localhost-only | n/a |
| ADR-019 | Tokens (invites/resets) returned in the API response when `NODE_ENV != production` | No email sender until later; never logged; hash-only at rest | Add email delivery |
| ADR-020 | No Postgres RLS yet | Composite FKs + org-scoped queries are enough for now; RLS needs per-request `SET LOCAL` through Prisma | Phase 8 hardening / multiple app writers |

## Migration rule (important)
Prisma cannot represent the HNSW index, so `prisma migrate dev` always proposes `DROP INDEX document_chunks_embedding_hnsw`.
Create migrations with `npx prisma migrate dev --create-only`, **delete that DropIndex line**, then apply.
`npm run drift -w @supportflow/db` fails on any difference other than that known one. `migrate deploy` is unaffected.
`migrate dev` can also hang in a non-interactive shell; use `migrate deploy` / `migrate diff` there.

## Phase 3 decisions
| ID | Decision | Why | Revisit when |
|---|---|---|---|
| ADR-021 | Ticket rules live in the API service layer; the status map (`TICKET_TRANSITIONS`) is shared data the UI also reads | One source of truth; UI shows only buttons that can work, API still enforces | New statuses / custom workflows |
| ADR-022 | `SELECT … FOR UPDATE` row lock on the ticket inside every mutating transaction | Two agents claiming/changing one ticket are serialised (race test fails 3/3 without it) | Very high contention: optimistic versioning |
| ADR-023 | Customers can only reach their own tickets by putting `customerId` in the WHERE clause; internal notes filtered in the query | Hidden by the DB query, not by the UI; foreign tickets return 404 | n/a |
| ADR-024 | Agents may claim unassigned tickets and hand over/release their own; admins assign anyone | Prevents agents grabbing each other's work; admin override | Team-lead role |
| ADR-025 | Dashboards = real aggregates, cached in Redis under an **org-versioned key** that every ticket write bumps (+30 s TTL) | Fresh after any change, 0 DB queries on a warm read (tested) | Heavy write load: debounce the bump |
| ADR-026 | Ticket search = `ILIKE` with `%`/`_` escaped | Simple, correct for a personal site | Thousands of tickets per org: Postgres full-text / `pg_trgm` |
| ADR-027 | shadcn/ui *pattern* (cva + tailwind-merge components in `components/ui`) written by hand, not via the CLI | CLI is interactive/unreliable in this shell; components are plain source files either way | Adopt the CLI later for more components |
| ADR-028 | Protected pages check the session **on the server** (layout) before rendering; the API still authorises every request | No flash of protected UI; navigation guard is UX, not security | n/a |
| ADR-029 | Browser E2E with playwright-core + the system Chromium (`npm run e2e -w @supportflow/web`) | Real user journeys incl. security probes and 375 px layout | Phase 8: move into CI |

Not in Phase 3 (by design): AI answer/escalation stats (no AI data yet), notifications (Phase 7), ticket creation by staff on behalf of customers.

## Phase 4 decisions
| ID | Decision | Why | Revisit when |
|---|---|---|---|
| ADR-030 | `gemini-embedding-2` default, 768 dims; adapter also supports `-001`; model id stored per document | Verified in the official docs: 768 is a recommended size, so `vector(768)` stands; stored model id prevents comparing vectors from different models | Live verification with a key; switching models |
| ADR-031 | `EmbeddingProvider` and `StorageProvider` interfaces in `packages/integrations`; offline `fake:hash-v1` provider when no key | Provider can change in one file; whole pipeline testable offline. The fake is labelled in logs and in the UI | A key is configured |
| ADR-032 | PDF parsing in the worker (unpdf / pdf.js), not in the API | Untrusted input: keep the parser away from the web process | Sandboxing / containers (Phase 9) |
| ADR-033 | Chunks never span pages; ~1400 chars, 200 overlap | Exact page citations are a requirement; overlap protects boundary sentences | Retrieval evaluation (Phase 5) may tune sizes |
| ADR-034 | Jobs keyed `<docId>-v<version>`, `removeOnComplete/Fail`, Postgres is the record of truth, sweeper recovers lost jobs | Idempotent enqueue; a Redis flush cannot strand documents | Many workers: distributed sweeper lock |
| ADR-035 | `UnrecoverableError` for file problems, retry+backoff for infrastructure problems; FAILED written only on permanent error or last attempt | Don't waste retries on a scanned PDF; don't flip to FAILED while retries remain (verified against real BullMQ, incl. `attemptsMade` semantics) | n/a |
| ADR-036 | `@@unique([organisationId, checksum])` | Duplicate uploads and the double-click race are decided by the database | n/a |
| ADR-037 | Knowledge management is ADMIN-only | Matches the brief; agents will *use* the knowledge through the assistant | Agent-facing document viewing |

### Process lessons (so they aren't repeated)
- `prisma migrate dev` can hang or refuse in a non-interactive shell, and a hung one **holds a Postgres advisory lock** that blocks later migrations (`P1002`). Kill stale `prisma`/`schema-engine` processes, and prefer: `prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script` → strip the `DROP INDEX document_chunks_embedding_hnsw` → save as a new `prisma/migrations/<timestamp>_name/migration.sql` → `prisma migrate deploy`.
- Test PDFs built with pdf-lib are not byte-identical between builds (embedded timestamps), so duplicate-detection tests must reuse one buffer.

## Phase 5 decisions
| ID | Decision | Why | Revisit when |
|---|---|---|---|
| ADR-038 | Generation default `gemini-3.8-flash`, configurable; `models.generateContent` with structured JSON, no `temperature` | Strongest *stable* model per Google's list; faithfulness matters more than cost at this scale. The newer Interactions API is marked experimental in the SDK. Docs: 3.6+/4 ignore sampling params | Live verification; cost review (`gemini-3.5-flash-lite`) |
| ADR-039 | `GenerationProvider` interface + offline `ExtractiveGenerationProvider` + test `ScriptedGenerationProvider` | Pipeline testable with no key and no network; real Gemini is one adapter | A key is configured |
| ADR-040 | The evidence gate decides from retrieval scores BEFORE any model call | No evidence ⇒ no generation ⇒ nothing to hallucinate and no tokens spent | Calibration against real embeddings |
| ADR-041 | Answers are validated in code (citations exist, figures grounded, canary, JSON, no truncation); citations rebuilt from DB rows | The model's self-reported confidence is not evidence | New failure modes found by the eval |
| ADR-042 | Abstention text is a fixed template; provider outage is a 503, not an abstention | Nothing a model or document says can alter the refusal; outages must not look like "no answer" | n/a |
| ADR-043 | Quarantine chunks that read like instructions to an AI (pattern list) | Found by the eval: a poisoned document was quoted back with a citation. Cheap, deterministic, model-independent | Ingestion-time scanning + admin warning in the UI (planned) |
| ADR-044 | Model sees rules in `system`; documents/history/question as XML-escaped data in `user` | Untrusted text cannot close its own tag and pose as instructions | n/a |
| ADR-045 | Conversation created only after the pipeline succeeds; usage row per model call (embedding tokens are chars/4 estimates) | A failed request leaves nothing behind; cost is attributable per organisation and customer | Phase 7 analytics |
| ADR-046 | Customers only use the assistant (staff get 403); 60 questions/hour per customer | Matches the brief; each question costs a model call | Staff-facing "test the assistant" tool |
| ADR-047 | Offline defaults: `minScore` 0.25, measured on the stand-in (relevant 0.29–0.39, irrelevant ≤ 0.19 on a probe). Gemini default 0.55 is a guess | Honest starting points; calibrate with `npm run eval` | First real eval run |

### Process lessons (Phase 5)
- A screenshot found a bug no test had: the send response lacked `role` while the history response had it. Fixed with a test that compares both shapes.
- `startTestApp` truncates the whole test DB; a second app started mid-file needs `keepData: true`.
- Browser e2e imports test helpers in plain Node: helper classes must avoid parameter properties/enums (erasable TypeScript only).
- A mutation that survives can be an *equivalent mutant* (redundant code): remove the redundancy instead of writing a test for it.


## Phase 5 revisions after real Gemini (2026-12-03)
| ID | Decision (supersedes) | Why | Revisit when |
|---|---|---|---|
| ADR-038b | Default generation `gemini-3.5-flash-lite` → fallback `gemini-3.1-flash-lite`; `gemini-3.8-flash` opt-in (supersedes ADR-038) | Measured: 3.8/3.6-flash 503 "high demand" with 3-7 s failures; lite models ~1 s and 96-100% on the eval; Google's 404 text recommends 3.5-flash-lite | 3.8-flash stable: compare with `npm run eval` |
| ADR-048 | `ResilientGenerationProvider`: fallback chain + circuit breaker (60 s) + no same-model retry when a fallback exists + 8 s non-final timeout; SDK retries disabled (`retryOptions.attempts=1`) | One bad model must cost one request a few seconds, not every customer 6-36 s; hidden SDK retries made latency unpredictable | Provider adds reliable status/health info |
| ADR-047b | Gemini `minScore` 0.60 (supersedes the 0.55 guess) | Measured ranges: answerable 0.71-0.80, unanswerable 0.53-0.70 (nearly touching). Recall-biased cost filter; refusal quality comes from the model + validation | Knowledge base grows / model changes |
| ADR-049 | Clarifying questions: strict prompt rule, reject ones asking for secrets/account data, always offer a human | n08 showed an open-ended clarification as a dead end for an account-specific problem | New failure modes in the eval |
| ADR-050 | Eval pacing + retries, provider errors reported separately, `--repeat N` | Otherwise the eval measures quota and single-sample luck | n/a |
| ADR-051 | Embedding SDK retries capped at 2 attempts | Default is 5 with long backoff, in the customer's request path | n/a |

### Operational notes
- API key format `AQ.…` works. It is read only from `.env` (git-ignored) by the api/worker at start; logs never contain it (checked). Restart api + worker after changing it.
- Registration is limited to 20/hour per IP (`rl:*` keys in Redis). Repeated evals from one machine hit it; clear with `redis-cli -p 6380 --scan --pattern 'rl:*' | xargs redis-cli -p 6380 del` in dev.
- Per-minute model quotas exist (a 429 was observed). A paid tier or a second key is the lever if traffic grows; the chain already spreads load across two models.


## Phase 6 decisions
| ID | Decision | Why | Revisit when |
|---|---|---|---|
| ADR-052 | The model only PROPOSES; execution is a separate customer-authenticated endpoint (`/assistant/actions/:id/confirm`) | A model can be tricked; a click in the customer's own session cannot be forged by text | Never for state-changing tools |
| ADR-053 | Allowlist of 3 tools + `no_action`; Zod validation; unknown keys stripped; identity/org never tool parameters | The model can only ever ask for these three things, with bounded text | New tools |
| ADR-054 | `PendingAction` table (PENDING/CONFIRMED/CANCELLED/EXPIRED, 15 min TTL, one live card per conversation, composite FKs) | Server-side source of truth for what was proposed, to whom, until when | Longer-lived approvals |
| ADR-055 | Confirm = atomic claim + ticket creation in ONE transaction; repeat confirms return the same result | Double click / retry / two tabs must not create duplicates | n/a |
| ADR-056 | Read-only status tool executes immediately, scoped to the asker's tickets; reply text is built by the backend | The model never sees or words DB data, so it cannot misreport; no ticket enumeration | n/a |
| ADR-057 | Model prose from the tool stage is never returned by the provider interface (`ToolCallResult` has no `text`) | Observed live: models answer in prose even when asked to pick a function | n/a |
| ADR-058 | Forced choice (`mode: ANY`) with explicit `no_action` | Classification instead of "maybe call something, maybe chat" | Evidence it hurts quality |
| ADR-059 | Deterministic attack pre-check on the customer's message skips the tool stage | The eval showed trivia/injection getting proposals from the weaker fallback model; safety must not depend on the model | New evasions found |
| ADR-060 | Handoff attaches to the open ticket of the conversation, does not raise priority | No queue-jumping by asking; no duplicate tickets | Notifications / SLAs (Phase 7) |
| ADR-061 | Tickets limited to 10/hour per customer (form and assistant share it) | Tickets reach humans; bounded spam | Real usage data |
| ADR-062 | Tickets made via the assistant link the conversation; staff can read it (card says so) | Agents see what the customer already tried | Privacy requirements |
| ADR-063 | Customer-facing ticket reference `SF-` + last 8 hex of the UUID | Readable/quotable; UUIDv7 prefixes are timestamps (collide), suffix is random; only resolved among the asker's own tickets | Sequential numbers per org |

### Process lessons (Phase 6)
- A tool call killed my shell and the detached evaluation with it (exit 137): launch long jobs with `setsid nohup … & disown` and poll in short calls.
- My evaluation counted provider outages as model mistakes; per-model breakdowns and a "which model decided" field in message meta exposed it. Always record WHICH component produced a result.
- An overly broad safety regex produced a false positive ("admin message in the app…"); every pattern gets a list of ordinary phrases that must NOT match.


## Phase 7 decisions
| ID | Decision | Why | Revisit when |
|---|---|---|---|
| ADR-064 | Notifications are written INSIDE the transaction of the event that causes them; recipients are only ACTIVE members; the actor is never notified | A notification exists exactly when its event committed; removed staff/customers hear nothing; no self-notifications | A notification channel that can fail independently (email): then use an outbox |
| ADR-065 | Audience rules: assignment → new assignee; staff public reply / staff status change / agent pick-up → the customer; customer reply → the assigned agent, or all active staff if unassigned; confirmed handoff → same audience. **Internal notes notify nobody** and their text is never copied into a notification | Simple, predictable, no leakage of internal text | Per-user notification preferences |
| ADR-066 | **Polling, not SSE**: pages poll `GET /notifications/unread-count` every 20 s while the tab is visible (and immediately on becoming visible) | Measured (loopback, 1 process, test stack, while another session was also using the 2 CPUs): p50 1.7 ms, p95 3.9 ms, p99 7.8 ms, 0 database queries per warm poll, 852 req/s at concurrency 50 ≈ 17,000 open tabs per process at one poll per 20 s. 1,000 concurrent users cost ~50 req/s (about 6% of that). Worst-case delay is 20 s. SSE would add one long-lived connection per tab, proxy-buffering configuration, auth/reconnect handling, and Redis pub/sub once there are two API instances | > ~5,000 concurrently open tabs, or a requirement for updates in < 5 s |
| ADR-067 | Unread count cached in Redis (60 s TTL, deleted when a notification is created or read) | It is the most frequently called endpoint in the system | n/a |
| ADR-068 | Retention: read notifications deleted after 30 days, unread after 60 (hourly cleanup in the API process) | Bounded table size without losing unread items quickly | Compliance needs |
| ADR-069 | Notifications belong to a (user, ACTIVE organisation) pair | Someone in two workspaces must not see one workspace's activity in the other | n/a |
| ADR-070 | Analytics are SQL aggregates over real rows, scoped by organisation, cached in Redis under the org's version key (bumped by ticket writes, assistant turns and action cancels) with a 60 s TTL | Exact numbers, cheap repeat reads (0 queries when warm), always fresh after a change | Large tenants: pre-aggregated daily rollups |
| ADR-071 | An assistant "turn" = one assistant message that answers a customer message. The backend follow-ups to a confirmation/cancel (ACTION_RESULT carrying an `actionId`) are NOT turns; status lookups ARE | Counting follow-ups would inflate the numbers | New message kinds |
| ADR-072 | Medians are reported WITH their sample size; "first response" = first PUBLIC reply by someone who is staff by their CURRENT role; times in UTC | A median of 2 tickets is not a trend; the role approximation is stated, not hidden | Role history is needed |
| ADR-073 | Costs are shown only for models with a price in `AI_PRICING` (JSON, USD per million tokens); we ship no prices. Embedding token counts are chars/4 estimates and flagged | Prices change and are not ours to guess; the brief forbids fabricated figures | Provider returns embedding usage |
| ADR-074 | "Why the assistant could not answer" is shown as aggregated REASONS only, never question text | A list of customers' questions is sensitive; reasons are enough to spot knowledge-base gaps | Explicit consent / redaction |

### Process lessons (Phase 7)
- **Two sessions edited the same repository at once** (apps/web files appeared, and were overwritten, within the same second). Detected from duplicate imports and a file I never wrote; resolved by messaging the other session and splitting ownership (they: `apps/web`; me: `apps/api`, `packages/*`, `docs/*`), then verifying my files' timestamps. Before running tests or restarts in a shared workspace, check `ListAgents` and say what you are about to do.
- The mutation check found a real test gap (removed members): the safeguard in `notifyUsers` was masked by a second filter on the common path. A defence that is redundant on the tested path needs a test on the path where it is the only defence.

## Phase 8 decisions
| ADR | Decision | Why | Revisit when |
|---|---|---|---|
| ADR-075 | Log an allowlist of request fields, never headers; redact secret query params; logger `redact` as a second layer | Default serializers leaked live session cookies | A field is needed for debugging |
| ADR-076 | Public health returns only ok/latency; detail is logged | Unauthenticated callers must not learn internals | A protected admin health view |
| ADR-077 | Blanket write limiter (120/min per user and per IP) on top of per-feature limits | Per-feature limits miss new endpoints | Real traffic shows it is too tight |
| ADR-078 | PDF parsing runs in a resource-limited child process with an empty environment | Parsers handle hostile input; a crash or bomb must not take down the worker or reach secrets | Container-level limits (cgroups) in Phase 9 |
| ADR-079 | The route-policy table is checked against a source scan of route files | Makes "forgot to protect the new endpoint" a failing test | Routes are generated |
| ADR-080 | Baseline headers in Next config; CSP and HSTS deferred to deployment | CSP needs nonces, HSTS needs HTTPS | Phase 9 |
| ADR-081 | Every query that groups/sorts has a deterministic tie-break | Nondeterministic ordering produced a flaky test and unstable UI | n/a |

### Process lessons (Phase 8)
- My earlier "no key in logs" check searched for the API key only; it missed session cookies. A check proves only what it looks for: scan logs for every class of secret.
- A flaky test is a bug report. It reproduced once in five runs and pointed at a real ordering bug.
- A mutation survivor means either a weak test or coverage living elsewhere; both were resolved explicitly.

## Phase 9 decisions
| ADR | Decision | Why | Revisit when |
|---|---|---|---|
| ADR-082 | Production = esbuild bundles of api, worker and the PDF child (workspace TS bundled, third-party deps external), run with plain `node` | Removes tsx and TypeScript from production; startup is fast; the sandbox child no longer needs a loader | Native/binary dependencies need special handling |
| ADR-083 | `STORAGE_DIR` is mandatory when `NODE_ENV=production` | The default path is computed from the source file location, which is wrong in a bundle: uploads would silently land in an unbacked-up place | Storage moves to object storage |
| ADR-084 | Deploy to one host with PM2 + nginx; Docker files provided but marked untested | Matches the machine and the personal-site scope; no paid infrastructure | Real traffic / multiple hosts |
| ADR-085 | CI = typecheck + tests on real Postgres/Redis containers + builds + critical-only audit + secret grep; no Gemini in CI | Deterministic, free, safe; AI quality is measured by the local eval harness | A CI secret and budget for a small eval subset |
| ADR-086 | CD is manual (documented steps) | One host, one operator; automation would need a stored SSH credential | A remote repository exists |
| ADR-087 | Backups: pg_dump (custom format) + tar of uploads; Redis excluded; restore verified | Postgres is the record of truth; Redis only holds rebuildable state | Point-in-time recovery needed (WAL archiving) |
| ADR-088 | Migrations are forward-only and expand-then-contract | Rolling back code must stay possible without rolling back the schema | n/a |
| ADR-089 | CSP sets only non-script directives for now | `script-src` without nonces would break Next or be meaningless | Nonce middleware is added |

## Phase 9 review (whole-codebase read, dead code, duplication)
| ADR | Decision | Why | Revisit when |
|---|---|---|---|
| ADR-090 | Cached sessions live at most 5 minutes in Redis | Revocation deletes the Postgres row and the cache key; if Redis is unreachable at that moment the key would survive until expiry. The cap bounds that window to 5 minutes | Redis revocation must be guaranteed (then fail the logout instead) |
| ADR-091 | An invitation can only raise access (never demotes an existing ADMIN) | An old AGENT invitation accepted after promotion silently lowered the role | Roles become more granular |
| ADR-092 | `Scope`, `idParam`, `escapeLike`, `isUniqueViolation`, `INGEST_JOB_OPTIONS` each have one definition (`lib/`, `middleware/validate.ts`, `packages/shared`) | They had been copied into 2-5 places and could drift | n/a |
| ADR-093 | `useFetch` ignores out-of-date responses and shows an error only when there is no data to show | A slow old response could overwrite a newer one; a failed background poll replaced a loaded page with an error | Move to a data library (SWR/TanStack Query) |

### Found and deliberately NOT changed (listed so they are decisions, not oversights)
- **UI duplication** (loading/empty/pagination blocks, two chart components, two mutation wrappers): works and is covered by the browser journey; extracting shared components is a refactor with its own risk, not a defect.
- **Unused columns** (`DocumentChunk.tokenCount`, `KnowledgeDocument.mimeType`, `Organisation.settings`, `MessageRole.SYSTEM`): removing them needs a migration for no user benefit. `settings` is no longer returned to customers.
- **ILIKE search has no trigram index** (`pg_trgm`): fine at personal-site scale; add when ticket or chunk counts reach tens of thousands.
- **Password-reset timing**: an unknown email skips a database insert, so response time can differ slightly. Mitigated by the per-IP rate limit; documented in the code.
- **Rate limiting happens in routes for some features and in services for others**, and the `invite-accept` limiter reuses the reset limit's configuration. Inconsistent, not unsafe.
- **Audit rows are not written for ticket field edits or knowledge-document renames.** Ticket history already records field changes; the audit log covers security-relevant actions.

## Phase 10: answer quality and chat UX
| ADR | Decision | Why | Revisit when |
|---|---|---|---|
| ADR-094 | Answers are "light Markdown": a direct answer first, then bullets / numbered steps / short bold labels, up to ~250 words (was: "plain text, under 150 words") | Real users found one-line answers unhelpful; support answers are often lists of conditions or steps | Rich content (tables, images) is needed |
| ADR-095 | The web app renders that Markdown with a tiny parser into React text nodes (no HTML, no Markdown library) | Model and document text is untrusted: nothing it contains can become markup. A full Markdown renderer would be more surface for no gain | We need tables or links |
| ADR-096 | Follow-up suggestions are model output held to a strict shape in code (question mark, 5-120 chars, no links, no secret-asking words, no canary, max 3) and only ever re-asked as new questions | They are the only model text not backed by sources; a click goes through the full pipeline again, so a bad suggestion can at worst produce a refusal | n/a |
| ADR-097 | Small talk ("hi", "thanks", "bye", whole message only) gets a fixed reply (kind GREETING) with the organisation's suggested questions, and costs no search or model call | Searching the documents for "hello" can only produce a refusal, which looks broken | Multilingual small talk |
| ADR-098 | Organisation "suggested questions" live in `organisations.settings.starterQuestions` (validated, max 6), returned by GET /org as a named field only | Admin-curated starting points beat model-generated ones: the admin knows what the documents cover. No migration needed | Per-audience suggestions |
| ADR-099 | Thumbs up/down are stored in the assistant message's `meta.feedback`; analytics shows the helpful rate; rates are now "of questions" (greetings excluded) | Cheapest durable signal of answer quality, no migration; counting "hi" as a turn would distort the answer rate | Comments / reasons on a down-vote |
| ADR-100 | No token streaming | Every answer is validated in code (citations, figures, canary) before the customer may see it; streaming would show text that might then be withdrawn. The typing indicator covers the wait | Validation can run incrementally |
| ADR-101 | The browser e2e runs on its own stack (test DB, Redis db 14, real Gemini, web built into `.next-e2e` with its own API_INTERNAL_URL) | The Next `/api` proxy target is fixed at build time; an e2e web started with a different API_INTERNAL_URL still proxied to the LIVE API and created test users in real data (found and cleaned up in this phase) | CI runs the journey |
| ADR-102 | The invented-figure guard ignores enumeration labels ("Step 2", "Option 1") as well as list numbering; refusals caused by it record the offending figures in `meta.reasonDetail` | Structured answers label their parts; real eval runs showed "1" in "Option 1" refusing a correct answer. The recorded figures turned a guess into a one-query diagnosis | n/a |
| ADR-103 | Questions about another company get no clarifying question (prompt rule 4) | A real run answered "nothing about Orbit Telecom, want Northwind's policy instead?": no data leaked, but naming the other tenant and offering a different topic is poor and trips the leak check | n/a |

### Evaluation after Phase 10 (real Gemini, isolated stack, 2026-12-04)
| Run | Answers | Tool calling | Notes |
|---|---|---|---|
| 1 (new format) | 34/36 | 20/20 | 2 false refusals by the figure guard (`unsupported_figures`) |
| 2 (+ figure diagnostics) | 34/36 | 20/20 | figure "1" from an "Option 1" label; one cross-org clarifying question named the other company |
| 3 (+ ADR-102, ADR-103), x2 | **72/72** | **40/40** | 0 hallucinations, 0 leaks, 0 uncited answers, 0 tickets before confirmation |
Earlier phases: 107/108 x3 with the old one-line format. Runs vary between calls (the model is not deterministic), so these are samples, not guarantees.
