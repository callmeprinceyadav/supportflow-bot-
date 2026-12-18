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

## Phase 11: knowledge-gaps report
Admins see the questions the documentation did not serve well, grouped by topic, can re-test one ("Try it now") and mark a topic resolved.

| ID | Decision | Why | Revisit when |
|---|---|---|---|
| ADR-104 | Group questions with **average-linkage** clustering of the retrieval-query embeddings, threshold **0.80**, over the newest 300 signals; show at most 50 topics | Measured on real `gemini-embedding-2` vectors, two labelled sets (8 and 10 topics, the second held out). Pairwise similarity overlaps (paraphrases as low as 0.74, different topics as high as 0.83), so no single cut-off separates them. Greedy "nearest centroid" wrongly merged topics at every threshold that kept paraphrases together; average linkage at 0.80 gave **0 wrong merges** on both sets, with 1 paraphrase left as its own topic in each. A split topic is the safer error (shown twice) than a merged one (hidden) | Thousands of signals per org: cluster in SQL / incrementally; another embedding model: re-measure |
| ADR-105 | Signals are written **when they happen**: a refusal in the same transaction as the turn, reusing the query vector the search already computed; a "not helpful" vote embeds the retrieval query once (counted in AI usage) | No extra model call for refusals; votes are the only moment a down-vote is known, and storing a vector for every answer "just in case" costs more than one embedding per down-vote. If that embedding fails, the vote still succeeds and the row is shown ungrouped | Down-votes become frequent: keep query vectors for answers |
| ADR-106 | Only refusals that point at the **documents** count (no documents, low relevance, model declined, failed citation/figure/verification checks); attack-looking messages, leaks, provider blocks and unusable model output do not | Those are not missing content; including them would bury the real gaps under noise and attackers' text | n/a |
| ADR-107 | Admin-only; the report never contains who asked; question text copied (whitespace-collapsed, max 300 chars); rows deleted after 90 days and with their message (composite FK, cascade) | Customer questions can contain personal details; admins need the topic, not the person. The composite FK makes a cross-tenant row impossible in the database | Agents need it: add a role-scoped view |
| ADR-108 | "Resolved" is a timestamp on each signal; a topic's identity is computed, not stored. An open topic similar (>= 0.80) to a resolved signal is flagged **"Back again"** | Groups change as questions arrive, so storing them would go stale; per-signal state survives regrouping. The flag closes the loop: it shows when a new document did not actually fix the topic | n/a |
| ADR-109 | "Try it now" runs the customer pipeline (same gate, validation and refusal rules) with no history and saves nothing but usage records; rate-limited with the assistant's per-user limit | The admin must see what a customer would get NOW, not a special admin answer; not saving keeps conversations and gaps free of test traffic | n/a |
| ADR-110 | The e2e stack is started by `scripts/e2e-stack.sh`, which sets every variable for build **and** start and proves isolation (a tagged request reaches the test API, never the live one). `next.config.ts` refuses a non-default `NEXT_DIST_DIR` without an explicit `API_INTERNAL_URL` | In this phase the test web was started without `API_INTERNAL_URL`: its server-side session checks went to the live API (read-only "who am I" calls with test cookies, all refused; nothing written, live DB verified unchanged). ADR-101 covered the build-time half only; a script plus a hard failure removes the manual step | CI runs the journey |

## Phase 12: website chat widget
A chat button for the customer's own website. Visitors are anonymous; they can ask, read their history and rate answers.

| ID | Decision | Why | Revisit when |
|---|---|---|---|
| ADR-111 | The widget is a ~3 KB loader (`/widget.js`) that adds a button, plus the chat itself in an **iframe** served by SupportFlow (`/embed/<slug>`), created only when the visitor first clicks | The host page cannot read the chat or its token, and the chat's CSS/JS cannot collide with the host's. Pages that include the loader make no AI requests until someone opens the chat | You need deeper page integration (then a signed-token handshake) |
| ADR-112 | A visitor is a real user with a **`GUEST` membership role**; the only routes that name `GUEST` are ask, history and feedback. The authorisation matrix has a guest actor and checks every route | Deny by default: a route added later is closed to guests unless someone writes `GUEST` into it, and the matrix test fails if the route has no policy row. Reusing users/memberships/conversations means answers, citations, feedback, gap signals and analytics all work unchanged. Rejected: an `isGuest` flag + an allow-list gate (a forgotten route would be OPEN to guests), and a separate guest table (would duplicate the assistant's persistence) | Guests need ticket access (ADR-115) |
| ADR-113 | Guests authenticate with a **bearer token** (kept in the iframe's own `localStorage`), never a cookie. A bearer header is honoured only for GUEST sessions and a GUEST token is ignored in a cookie; when the header is present the cookie is ignored | An iframe on another website cannot rely on cookies (SameSite=Lax cookies are not sent in cross-site frames; browsers are also blocking third-party cookies). The browser journey runs the widget on a genuinely cross-site page (`localhost` vs `127.0.0.1`) and checks no session cookie exists. A token in `localStorage` is readable by script on the chat's own origin only, and it is worth one anonymous chat history | Third-party storage partitioning breaks it in a browser you care about |
| ADR-114 | Cost brakes, each independent: new guests per address (10/h) and per organisation (60/h), questions per guest (15/h) and per address (40/h), thumbs ratings per guest (30/h), and a per-organisation **daily budget** of AI work (admin-set, default 200, 10-2000): every question that reaches the AI, and every thumbs-down (it is embedded once for the gaps report) draws one unit. A thumbs-down with no budget left still succeeds, stored ungrouped. The budget **fails closed** if Redis cannot be read; the other limiters fail open as before | Anonymous strangers spend your Gemini quota. The budget is the ceiling that holds whatever else is bypassed (many addresses, many guests): one organisation's daily spend is at most `dailyLimit` questions. "hi"/"thanks" are free | You see real abuse: add a challenge (CAPTCHA) or signed host-page tokens |
| ADR-115 | Guests **never reach the ticket tools**; a refusal says so and links to the support portal (new tab) | A ticket from a nameless visitor has no way to be answered (there is no email sender yet) and would clutter the queue. Signed-in customers keep the full flow | Phase 13 (email): let a guest leave an address and open a request |
| ADR-116 | Which websites may show the chat is enforced by the browser: `/embed/<slug>` is the only frameable page, its `Content-Security-Policy: frame-ancestors` is the organisation's list, set per request by `src/proxy.ts`; origins are validated with a strict pattern when saved and again when used; **everything fails closed** (off, unknown company, API down). The loader also shows no button on an unlisted website | Per-organisation framing cannot be a static header. A saved value that reaches a header must not be able to add a directive (`;`, spaces, quotes, wildcards are rejected, not escaped). The list controls EMBEDDING; it is not what protects your quota (the API can be called without a browser: ADR-114 does that) | HTTPS: https websites cannot frame an http chat |
| ADR-117 | Guests, their conversations, gap signals and pending rows are deleted 90 days after creation (hourly, 500 at a time); their session lasts 30 days; usage records stay (user link cleared) | Matches the longest analytics range and the gaps retention; anonymous people never agreed to a long-lived profile. A test plants an old customer and admin to prove the purge only touches guests | Different retention policy |
| ADR-118 | The accent colour is a CSS variable (`--primary`) the widget overrides; text on it is white or near-black by WCAG contrast. `widget.js` uses the same rule and a test runs the real file against a stub page to prove they agree | The theme used `@theme inline`, which copies the colour into every class, so overriding a variable did nothing. Any admin-picked colour must stay readable | A logo upload (needs asset storage) |
| ADR-119 | The loader reads the company's public config cross-origin (`Access-Control-Allow-Origin: *`, no credentials, only what the admin published), and "off" looks the same as "no such company" | The button must not appear on a website that cannot show the chat, and the host page cannot be given secrets. The endpoint reveals nothing the page itself would not show | n/a |

## Phase 13: email (SMTP)
Password reset links, invitations and "support replied" notices go out by email. HTTPS and a domain were planned for this phase and were skipped by the owner's choice (nothing here needs them; HTTPS is still open).

| ID | Decision | Why | Revisit when |
|---|---|---|---|
| ADR-120 | **Tokens are returned in a response only when `EXPOSE_DEV_TOKENS=true`** (default off, refused when `NODE_ENV=production`). Before this, "not production" was enough, and the live server's `.env` says `development`, so the password-reset endpoint handed the reset token to anyone who typed an existing email: an account takeover from the internet. A reset token is never returned otherwise. An **invitation** link is returned to the inviting admin only when it could not be emailed (email off or the send failed), so a server without email can still invite people | The old rule tied a security-critical behaviour to a variable that means something else. An explicit switch cannot be on by accident. The invite exception exists because the admin is authorised to invite and otherwise nobody could be invited without email | Email is mandatory (then drop the invite fallback) |
| ADR-121 | One SMTP configuration (`SMTP_HOST`, port, `SMTP_TLS` = `starttls` (default, upgrade REQUIRED) / `tls` / `none` (this machine only), user and password, `MAIL_FROM`). **Certificates are always verified**: there is no setting to turn that off. Blank lines in `.env` mean "unset"; half-configured email (host without sender or public address, user without password, credentials without host) fails at startup | SMTP works with every provider and can be tested for real against a local server. A switch for "ignore bad certificates" is how encrypted email quietly becomes readable. Failing loudly at startup beats silently not sending | We need a provider-only feature (bounces, templates) |
| ADR-122 | Every link in an email is built from **`PUBLIC_URL`**, never from the request's `Host` or `X-Forwarded-Host` | A reset email whose link points at a host the attacker chose (host-header poisoning) hands them the token when the victim clicks. A test sends a hostile Host header and checks the email | The site gets several public addresses |
| ADR-123 | **Password reset is sent in the background; invitations are sent while the admin waits.** Reset: the HTTP answer and its timing must not depend on whether the address has an account (otherwise a slow mail server reveals which addresses exist). Invitation: the admin is authorised and is told honestly (`emailed: true/false`; on false they get the link) | Different callers, different secrets to protect. Both fail without failing the request | Reset delivery needs to be guaranteed (then a queue) |
| ADR-124 | **No retry queue.** A failed email is logged (kind, user id, SMTP code; never the address, link or body) and dropped. A reset can be requested again; a reply is also an in-app notification | A queue means storing tokens in Redis or re-creating them, more moving parts for a courtesy message at this scale | Delivery must be guaranteed or volume grows |
| ADR-125 | "Support replied" emails: only **public** replies (never internal notes), only to the customer, only if they are an active member and have not switched it off (`users.emailNotifications`, default on), at most **one per ticket per 10 minutes** (Redis `SET NX`), no email to staff. Footer says where to turn them off; password and invitation emails are always sent | Notifications are useful until they flood. Staff already live in the app. An opt-out and a rate brake are the minimum for mail people did not ask for each time | Staff digests or one-click unsubscribe headers are wanted |
| ADR-126 | `npm run reset-link -- person@example.com` prints a one-hour, single-use reset link (audit-logged without the token) for servers without email | Without email and without exposed tokens, a forgotten password would otherwise need hand-edited SQL. It requires shell access to `.env`: the same trust as the database | Email is on everywhere |

## Phase 14: hybrid search (vectors + exact words)
Measured first, built second: `apps/api/eval/retrieval-bench.ts` (report in `eval/reports/retrieval-bench-gemini.md`) compares vector-only with hybrid on real `gemini-embedding-2` vectors.

| ID | Decision | Why | Revisit when |
|---|---|---|---|
| ADR-127 | Add a keyword search **for distinctive words only: words that contain a digit** (error codes, versions, part numbers, `E-2205`, `v7.2.4`, `HX-3302`). Everyday words are left to the vectors | On a 229-chunk benchmark (180 look-alike codes and part numbers) the vector search put the right chunk first for 94% of identifier questions; with the keyword side it is 100% (and in the top three 96% to 100%), paraphrases and mixed questions are unharmed in the top three, and no more unanswerable questions reach the model. **Variants that let every matching word, or every rare word, count were tried and rejected**: paraphrase first-place accuracy fell from 100% to 58-75%, because generic words ("hub", "device") outvoted the meaning | A corpus with many product names or plain-word rare terms shows vectors failing there too (then widen the trusted words and re-measure) |
| ADR-128 | The keyword score is **how rare the matched words are** (inverse document frequency, counted live per question over this organisation's chunks), and a chunk is a keyword match only if it holds **at least half** of the question's distinctive-word weight. The two rankings are blended by **reciprocal rank fusion** (k = 60); ties go to the keyword match, then to the closer vector | Postgres' own ranking has no notion of rarity, so one common word could outweigh a code. RRF needs no tuning of incomparable scores. At this scale (thousands of chunks) the per-question counting is a handful of GIN lookups | The knowledge base grows to hundreds of thousands of chunks (precompute frequencies) |
| ADR-129 | **The evidence gate is unchanged and still looks only at the cosine score**, also for chunks found by keyword. A keyword match alone never becomes evidence | Lowering the threshold for keyword hits was measured: it let more unanswerable questions through and found nothing extra. The abstention rule stays one rule, calibrated once | A measured case where an exact identifier match sits below the cosine threshold |
| ADR-130 | Text is searched through a **database-generated column** `document_chunks.search_tsv` (`to_tsvector('simple', ...)` of the content with every run of non-letters/digits replaced by a space) plus a GIN index; the 'simple' configuration does no stemming and no stop-word removal. The API splits the question the same way | Stored + generated: it can never disagree with the text and the worker needs no change. Postgres' default parser would store `ERR-4012` as `err` and `-4012`, so a bare `4012` would never match; normalising first makes codes, versions and addresses plain words. 'simple' keeps codes and names exactly as written, in any language | Stemming is wanted for one language (then add a second column) |
| ADR-131 | `RAG_HYBRID=off` returns to vector-only without a code change; every retrieved chunk's `meta` records whether it was a keyword match | A retrieval change must be reversible and inspectable in production | Never needed for a month: remove the switch |

## Phase 15: more knowledge sources (Word, text, FAQ, web pages)
The pipeline after text extraction (chunk, embed, swap, hybrid search, grounding) is unchanged. A document now has a `sourceType` (PDF, DOCX, TEXT, FAQ, WEB); only "how bytes become text" differs.

| ID | Decision | Why | Revisit when |
|---|---|---|---|
| ADR-132 | **Every untrusted file is parsed in the same disposable child process** (memory, time and output limits, no secrets in its environment). The child takes the kind as an argument; Word, web pages and text go through it exactly like PDFs | One containment story instead of one per format. A parser bug in `.docx` or HTML handling can only kill a throw-away process | A format needs a native library the sandbox cannot run |
| ADR-133 | **.docx is read with `fflate` and `htmlparser2` (no Word library): only `word/document.xml` is ever inflated**, and only if its declared size is under 80 MB; at most 5000 zip entries; XML entities are not expanded beyond the five built-in ones. Macros, embedded files, images, headers and footnotes are never touched. `.doc` (old format) is refused with "save as .docx" | A zip is the classic bomb. `fflate` sizes its output by the declared size, so a header that lies cannot make it inflate more (a test pins this: if a future version changes it, the test fails). A full Word library parses far more than we need. Cost: text boxes, headers and footnotes are not indexed | Customers need tables of contents, headers or footnotes searchable |
| ADR-134 | **A web page is added by address and fetched by the WORKER, never by the API request.** The API only checks the address and stores it; the page is read after the HTTP answer | The API process must not be steerable into making outbound requests while a person waits, and a slow site must not hold a request open | Pages must be previewed before saving |
| ADR-135 | **Public internet only** (the SSRF rule). http/https, ports 80/443, no `user:password@`, no `localhost`/`.local`/`.internal`/single-label names, and every IP the name resolves to must be public. The check runs **inside the DNS lookup the socket uses** (so there is no gap to rebind in), **again on every redirect** (at most 3), and a name with even one private answer is refused whole. Blocked: private, loopback, link-local (cloud metadata `169.254.169.254`), CGNAT, documentation, multicast, reserved, and every IPv6 range that embeds an IPv4 address (mapped, compatible, NAT64, 6to4, Teredo). The API repeats the cheap part so a bad address is refused at once, but the worker enforces it again (defence in depth: a bad row cannot become a request) | Fetching a user-supplied address is how a server gets turned into a reader of its own internal network. The only test hook (`testOnly`) is a parameter no production code path passes; there is **no environment switch** that relaxes the rule | A customer must import from an intranet: that needs an explicit allow-list per organisation, set by the platform owner, never by the tenant |
| ADR-136 | Limits on a fetched page: 20 s overall, 5 MB **after** decompression (gzip, deflate and brotli are decoded with a hard output cap, because a 50 MB bomb is a few KB on the wire), HTML and plain text only, no cookies or credentials ever sent, a fixed `SupportFlowBot` user agent, no connection reuse. Every failure becomes one plain sentence for the administrator | Each limit closes one abuse path (hang, memory, file download, identity leak) | |
| ADR-137 | Hidden page content (`hidden`, `display:none`, `visibility:hidden`), navigation, footers, forms, scripts and styles are **dropped before indexing**; if the page has `<main>` or `<article>` with real content only that is kept | Hidden text is where instructions aimed at the AI are planted. Not indexing them is the first defence; the existing injection scan and grounding checks remain the second | Pages that put real content in `<nav>` or `<aside>` (rare for help articles) |
| ADR-138 | Web pages are **not rendered**: pages that build their text with JavaScript give "No readable text was found" with that hint. No robots.txt handling and no crawling (one address = one page) | A headless browser is a large attack surface and a large dependency, and a crawler needs politeness rules. The administrator names pages on their own site | A customer's help centre is a single-page app: add a rendering service, behind the same address policy |
| ADR-139 | **A web page is re-read only when the administrator presses Refresh** (the existing "reprocess" action); the old text stays searchable until the new text is ready. At most 100 web pages per organisation; the same address (any spelling) is one page | Automatic re-fetching means a schedule, politeness and alerts for pages that changed or vanished. A stale page is visible (it says when it was read) | Staleness is a real complaint: add a weekly refresh with a failure notice |
| ADR-140 | **A FAQ is its own source: one searchable section per question, never split or merged** ("Question: ...\nAnswer: ..."), up to 200 questions of 4000 characters. Stored as JSON, edited as a whole (a new version swaps in atomically like a replaced file). Entries can be typed or pasted as "Q: / A:" blocks; a block that is not a complete pair is reported, never dropped | A question and its answer must stay together to be retrieved and cited as one thing, and a FAQ is the most common help content. Splitting a 4000-character answer would orphan its question | Answers regularly exceed 4000 characters |
| ADR-141 | **Sources without real pages carry no page number** (`pageNumber` is NULL, the citation says only the title) for Word, text, FAQ and web pages | Telling a customer "page 1" of a document that has no pages is a small lie that costs trust. The prompt and the UI already omit the page when it is empty | |

## Phase 15b: false refusals by the "figures" check
| ID | Decision | Why | Revisit when |
|---|---|---|---|
| ADR-142 | **The "every number must be in a cited source or the question" check no longer counts three things that are not figures:** multi-citation markers (`[1, 3]`, `[1-3]`), a numbered list written on one line (only when each marker follows a sentence end or colon and they run 1, 2, 3... in order, at least two), and `one` used as a pronoun (`one of the`, `no one`, `each one`). `one year`, `one free month` and every invented figure are still refused | The real-Gemini eval (3 runs, `eval/reports`) showed 5 of 108 correct answers refused, each with the flagged figures 1, 2 or 3. The eval now records `reasonDetail`, and a temporary log of the rejected text showed those three causes. After the fix: 108/108, and the safety categories (not covered, injection, other organisation) stayed at 100% with 0 leaks. Mutation tests cover each rule, including "a run that does not start at 1 is not a list" and "a marker in the middle of a sentence is not a list marker" | A new false refusal appears in the eval: read its `reasonDetail` first. Never widen the rule without a test that an invented figure next to it is still caught |

