# Security (as implemented through Phase 2)

## Authentication (who are you?)
- Passwords: argon2id; min 10 / max 128 chars; login timing equalised for unknown emails; identical error for wrong password vs unknown email.
- Session: 256-bit random token → `sf_session` cookie (`HttpOnly`, `SameSite=Lax`, `Secure` when `COOKIE_SECURE=true`). Only SHA-256(token) is stored (Postgres + Redis key).
- Logout deletes the session server-side. Password reset deletes **all** the user's sessions.
- Rate limits (Redis): login per IP and per email, registration, reset, invitation-accept → 429 + `Retry-After`.

## Authorisation (what may you do?)
- Identity and tenant come **only** from `req.auth` (session → verified active membership, re-checked every request via cache). Request bodies/headers/queries cannot set org or role (tested with spoofed headers).
- `/api/org/*` routes have no organisation id in the URL; queries use the session's organisation.
- Roles per organisation: ADMIN / AGENT / CUSTOMER; `requireRole` guards every route. Cross-tenant lookups return **404**, not 403.
- Last-admin protection under a row lock (tested with concurrent demotions).

## Tenant isolation, in three layers
1. Session-derived org scope in every query. 2. Composite foreign keys reject cross-tenant rows in the DB (tested by writing bad rows directly). 3. (Planned, Phase 8) Postgres RLS as defence in depth.

## Other controls
- CSRF: SameSite=Lax + Origin allow-list on non-GET + JSON-only bodies.
- Zod validation on every body; 100 kb body limit; helmet headers; no stack traces to clients.
- Invitations / reset tokens: hash-only at rest, single-use enforced atomically, expiring, generic errors. Holding an invite token cannot take over an existing account.
- Audit log for org/member/invitation/password events (transactional with the action, no secrets).

## Known limitations (deliberate for now)
- A flood of random cookies causes one DB lookup each (unknown tokens can't be cached); add IP-level limits at nginx when exposed.
- Rate limiting fails open if Redis is down.
- Registration reveals whether an email exists (409). Login and reset do not.
- No email sending: tokens are returned in dev only; production needs an email provider.
- Behind HTTPS set `COOKIE_SECURE=true`, `WEB_ORIGINS`, and `TRUST_PROXY_HOPS` correctly.

## Phase 4 additions: uploads and documents
- **Upload validation by content**: ≤ 20 MB, `.pdf`, and the first bytes must be `%PDF-`. Claimed MIME type is ignored. Tested with text-as-PDF, wrong extension, empty, oversized, wrong field name, HTML containing `%PDF-`.
- **Authorise before buffering**: role check runs before multer, so anonymous callers can't make the API buffer a 20 MB body. Uploads are rate-limited per user.
- **Private storage**: files live under `<root>/<orgId>/<uuid>.pdf` with generated names; the storage layer rejects any key that could escape its root (`..`, absolute, NUL, odd characters). The original filename is cleaned and used for display only. Storage keys and checksums are never sent to the browser. There is no download endpoint.
- **Tenant isolation**: every knowledge query carries the session's `organisationId`; other organisations' documents answer 404 (read, edit, replace, reprocess, delete all tested). Chunks are protected by the composite foreign key.
- **PDF parsing runs in the worker**, not the API; limits: 500 pages, 5,000 chunks, 2-minute extraction timeout. Password-protected / corrupt files fail cleanly.
- Errors shown to admins are authored by us; raw provider/parser errors stay in logs. The Gemini key lives only in the worker/API environment (never in the browser or in git).
- **Not yet addressed**: prompt injection via document text (Phase 5: retrieved text is treated as data, not instructions); malware scanning of uploads (not planned for a personal site).

## Phase 5 additions: the AI assistant
- **Tenant isolation in retrieval**: the vector query is `WHERE organisationId = <from the session>`; the model only ever receives that organisation's chunks (tested with a second organisation holding look-alike and secret documents, and by inspecting the exact prompts sent to the model).
- **Prompt injection, layered**: (1) chunks that read like instructions to an AI are quarantined before use; (2) rules live only in the `system` message and everything else is escaped data; (3) the model has **no tools** and can only return a fixed JSON shape; (4) code validates citations and figures; (5) a canary in the system prompt catches instruction leaks; (6) an evaluation set (incl. an attack hidden in a document) measures what still gets through. No filter is perfect; Phase 6 tools stay behind backend confirmation.
- **No unsupported claims**: uncited or number-inventing answers are replaced by a fixed abstention; the model's own confidence is ignored.
- **Cost control**: per-customer rate limit (60/h), bounded history (6 turns), bounded context (9,000 chars), bounded output tokens, evidence gate before any model call, every call recorded in `ai_usage_records`.
- **Privacy**: conversations are readable only by their customer (404 otherwise, tested); scores, retrieved chunk ids and timings are stored in `messages.meta` and never returned to customers; provider errors and internals never reach the browser.
- **Honest outages**: provider failure → 503 `AI_UNAVAILABLE` with a path to contact support, never a fake answer.
- **Not addressed yet**: scanning documents for injection at upload time with an admin warning; GDPR-style deletion of conversations; per-organisation spend caps.

## API key handling (real Gemini, 2026-12-03)
- The key lives only in `.env` (git-ignored, never staged; verified) and is read by the api and worker processes at start. It is never sent to the browser, never logged (grepped logs: 0 occurrences), never placed in error messages (provider errors shown to users are generic; raw errors are logged without the key).
- Scripts that call Gemini redact `AQ.…`/`AIza…` patterns from any error text they print.
- Cost/abuse controls: per-customer limit 60 questions/hour, bounded context/history/output tokens, evidence gate before any model call, upload and registration rate limits, and a usage row per model call.

## Phase 6 additions: AI actions
- **No action without the customer.** The assistant can only create a stored proposal. The confirm/cancel endpoints require a CUSTOMER session and the action's own owner (org + customer in every query; others get 404, staff 403, anonymous 401).
- **Exactly once.** The claim `PENDING→CONFIRMED` happens in the same transaction as the ticket; concurrent confirms cannot create two. Cards expire after 15 minutes and a newer proposal supersedes an older one.
- **The model's output is untrusted.** Allowlisted names only; arguments validated and cleaned; extras stripped; the customer sees and may edit the draft; priority, status, assignee, customer and organisation can never be set by a model or by the confirm request.
- **No false claims.** Proposal text is fixed ("I can…"); results are worded by the backend from the real database row; provider prose is discarded.
- **Own data only.** Status lookups see only the asker's tickets; a reference belonging to someone else, to another organisation, or to nobody gets the identical answer.
- **Abuse limits.** 10 tickets/hour per customer across form and assistant; assistant questions 60/hour; confirm is rate-limited without losing the card.
- **Attacks on the assistant** never reach the tool stage (deterministic check) and are refused by the knowledge-base flow.
- **Known gaps:** the pre-check and the injection patterns are heuristics; staff are not yet notified of handoffs (Phase 7); the conversation shared with staff on confirmation is not yet redactable by the customer; no spend cap per organisation.

## Phase 7 additions: notifications and analytics
- **Notifications are private to a person and a workspace.** Every query carries the session's user AND active organisation; another person's notification id answers 404 (read and mark-read); a person in two organisations only sees the current one's.
- **No leakage through notifications.** Internal notes create no notification and their text appears in none; previews of public replies go only to the ticket's own customer, and previews of customer replies only to staff of that organisation.
- **Removed members hear nothing**, even for tickets still assigned to them or owned by them (only ACTIVE members are notified).
- **Analytics are administrator-only** and exact aggregates scoped by organisation in every query. They contain counts, durations, token totals and refusal reasons, never customer names or question text.
- **No invented numbers:** costs appear only from configured prices; medians come with sample sizes; embedding tokens are flagged as estimates.
- **Bounded polling load:** the polled endpoint is a Redis read (0 queries when warm) behind the normal session check.

## Phase 8 additions: hardening (2026-12-03)
Method: write attack tests first, run them, fix what fails, then mutation-test the fixes (break the line, confirm a test fails).

**Real vulnerabilities found and fixed**
| Finding | Fix | Guard |
|---|---|---|
| **Session cookies were written to the logs** (pino-http logs all headers; 689 live `sf_session=` tokens found) | Allowlist request serializer (method, redacted URL, IP, user agent only); logger `redact` paths; old logs truncated | `hardening.test.ts` log scan |
| Public `/api/health` returned raw dependency error text (hostnames, driver internals) | Returns `ok` + latency only; detail goes to the log | health leak test |
| No blanket limit on write requests | `writeRateLimit`: 120/min per user and per IP (configurable) | per-user and per-IP tests |
| Malicious PDF could exhaust the worker (decompression/memory bomb) | Parse in a child process: 90 s timeout, ~768 MB RSS ceiling, 32 MB output cap, empty environment (no keys/DB URL), every failure a permanent error | `pdf-sandbox.test.ts`, `pipeline-sandbox.test.ts` |
| Dashboard category ties returned in nondeterministic order (flaky test exposed a real bug) | Deterministic tie-breaks in 4 queries | regression test |
| Web pages lacked baseline headers | `nosniff`, `X-Frame-Options: DENY`, strict referrer policy, permissions policy, no `X-Powered-By` | browser journey step |

**Systematic checks added**
- Authorisation matrix: every route is scanned from source and must have a policy row (a new route without one fails the suite); anonymous/customer/agent/admin are exercised on each; org-A ids are replayed as org-B users (404/403, never data); list endpoints are swept for leaked markers.
- CSRF: `Origin: null`, cross-origin and form-encoded bodies refused. Session fixation and cookie tampering refused.
- Production mode: `Secure` cookie, no dev tokens returned. argon2id parameters pinned by a test.
- Failure scenarios: Redis down (requests still served, limits fail open), generic 500 with no stack/SQL.
- XSS: hostile HTML in subjects, descriptions, replies and chat questions renders as inert text (browser journey, customer and agent views).

**Residual risks (accepted, stated)**
- A script-restricting `Content-Security-Policy` is not set (needs nonce handling in Next); only the non-script directives are (Phase 9). HSTS lives in the nginx example (`deploy/nginx.conf.example`) and is only active once HTTPS is actually in front.
- 3 "high" `npm audit` findings (`effect` ReDoS inside Prisma's CLI/config chain); not on the request path.
- Registration reveals whether an email exists (rate-limited; fixing it needs email-verified sign-up).
- Injection/attack detection is heuristic. Rate limits fail open when Redis is down.
- Sandbox RSS polling every 50 ms can overshoot on a single huge allocation; memory checks are Linux-only (`/proc`); the production build now runs the child as compiled JS (Phase 9); dev/tests still use `tsx`.
- Real-Gemini evaluation was not re-run in Phase 8 (AI behaviour unchanged).

## Phase 9 review additions
- A concurrent double "join organisation" is a 409, not a 500; invitations cannot lower an administrator's role; asking for a second password reset invalidates the first link; `GET /org` no longer returns the raw `settings` column to customers.
- Cached sessions are capped at 5 minutes in Redis, so a logout or password reset still takes effect within 5 minutes even if Redis could not be reached to delete the cache entry (ADR-090).
- Backups are written to a temporary name and renamed on success; a failed dump exits non-zero and leaves nothing that looks like a backup. The Docker build context excludes `.env`, `.data` and `.git` (`.dockerignore`).
- The PM2 worker has a 120 s kill timeout so a graceful stop lets an in-flight PDF job finish instead of orphaning its child process.
- Still open: registration reveals whether an email exists; password-reset response time differs slightly for unknown emails (rate-limited).

## Phase 10 additions
- Answers now contain light Markdown. It is parsed by `apps/web/src/lib/rich-text.ts` into React text nodes only: no `dangerouslySetInnerHTML`, no HTML, links are not supported; the XSS journey step still passes.
- Follow-up suggestions (model text not backed by sources) are filtered in code: short questions only, no URLs or angle brackets, no requests for secrets, no canary, de-duplicated, max 3 (`cleanSuggestions`, unit-tested). A click re-asks the question through the whole pipeline.
- Answer feedback can only be set by the customer who owns the conversation, only on assistant messages (others get 404); the authorisation matrix covers the new route.
- Organisation suggested questions are admin-only to change, validated (max 6, 5-120 chars), and returned as a named field; the raw `settings` column is still never returned.
- Incident: an e2e run reached the live API through a mis-pointed proxy and created two test organisations in the development database. Detected the same hour, removed with a transaction scoped by slug and email, and prevented by ADR-101.
