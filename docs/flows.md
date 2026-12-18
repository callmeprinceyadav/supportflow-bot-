# SupportFlow AI: flows explained

Every diagram below was drawn from the code (file names are given so you can check). View them rendered with `npm run docs` (see the README).

## 1. System overview

```mermaid
flowchart LR
  B[Browser] -->|"HTTPS (nginx)"| W["Web: Next.js :3100<br/>pages + /api proxy"]
  W -->|"/api/* rewrite"| A["API: Express :4100<br/>routes + services"]
  A --> PG[("PostgreSQL + pgvector<br/>source of truth")]
  A <--> R[("Redis<br/>cache, rate limits, job queue")]
  A -->|"enqueue ingest job"| R
  R -->|"BullMQ job"| K["Worker<br/>ingest pipeline"]
  K --> PG
  K --> S[("File storage<br/>STORAGE_DIR")]
  A --> S
  K -->|"embed documents"| G["Gemini API"]
  A -->|"embed question, generate answer"| G
```

**How to read it.** The browser only ever talks to the web app; Next forwards `/api/*` to Express, so the session cookie is same-site and the API is never exposed directly. Postgres is the record of truth. Redis is an accelerator: sessions, unread counts and analytics are cached there, rate limits live there, and it carries the ingest queue, but losing it loses nothing permanent (the system falls back to Postgres and a sweeper re-queues lost jobs). Gemini is the only paid external service.

## 2. Code layout: who does what (MVC mapping)

```mermaid
flowchart TB
  subgraph View["View: apps/web"]
    P["app/**/page.tsx<br/>thin route shells"] --> C["components/*<br/>screens and forms"]
    C --> L["lib/api.ts, use-fetch.ts<br/>one fetch wrapper"]
  end
  subgraph Controller["Controller: apps/api/src/modules/*/*.routes.ts"]
    M["middleware: origin check,<br/>authenticate, write limit,<br/>requireRole, validate (Zod)"] --> RT["routes: parse, call a service,<br/>shape the response"]
  end
  subgraph Model["Model: *.service.ts + packages/db"]
    SV["services: business rules,<br/>transactions, tenancy scoping"] --> PR["Prisma client + SQL"]
  end
  SH["packages/shared: Zod schemas,<br/>ticket rules, API types"]
  L -->|HTTP JSON| M
  RT --> SV
  SH -.-> RT
  SH -.-> C
  SH -.-> SV
```

**Reading it.** The API is organised by feature, not by layer: each folder under `modules/` holds its routes (controller), its service (model/business logic) and, where needed, helpers. Routes never touch the database; services never see `req`/`res`. Validation schemas are shared with the web app so both sides agree on the rules. The web app is the view layer: pages are 5-15 line shells and all screens are components.

## 3. Every API request: the middleware chain

```mermaid
flowchart TD
  Q[Request] --> H["helmet, request log<br/>(allowlist, no cookies)"]
  H --> J["JSON body (100 KB max), cookies"]
  J --> HL{"/api/health?"}
  HL -->|yes| HR["answer, no auth"]
  HL -->|no| O{"Origin check<br/>(writes only)"}
  O -->|"bad or missing Origin"| X1["403"]
  O -->|ok| AU["authenticate: cookie, SHA-256,<br/>session from Redis or Postgres"]
  AU --> WL{"write rate limit<br/>120/min per user and per IP"}
  WL -->|exceeded| X2["429"]
  WL --> RR["requireAuth / requireRole(...)"]
  RR -->|"no session"| X3["401"]
  RR -->|"wrong role"| X4["403"]
  RR --> V["validateBody / validateQuery (Zod)"]
  V -->|invalid| X5["400"]
  V --> SVC["service: every query carries<br/>organisationId from the session"]
  SVC --> RES["JSON response"]
```

**Reading it.** Identity and tenant come only from the session cookie, never from the body, query or headers. The role is re-checked on every request, so a removed or demoted user loses access at once. Every database query in a service includes the organisation from the session, and composite foreign keys in Postgres enforce the same rule at the database level. Unknown errors become a generic 500; details go to the log.

## 4. Sign-up, login and sessions

```mermaid
sequenceDiagram
  participant U as Browser
  participant API as API (auth.routes)
  participant R as Redis
  participant DB as Postgres
  U->>API: POST /auth/register-organisation (or register-customer, login)
  API->>API: rate limit by IP, validate with Zod
  API->>DB: create user, organisation, ADMIN membership (one transaction)
  Note over API,DB: password hashed with argon2id
  API->>API: random 256-bit token
  API->>DB: store SHA-256(token) as the session
  API->>R: cache session under the hash
  API-->>U: Set-Cookie sf_session=token (httpOnly, SameSite=Lax, Secure in production)
  U->>API: later request with the cookie
  API->>R: look up SHA-256(cookie)
  alt cache hit
    R-->>API: session (0 database queries)
  else miss or Redis down
    API->>DB: look up the session and re-warm the cache
  end
  API->>R: membership and role (cached, falls back to DB)
```

**Reading it.** The raw token exists only in the cookie; Postgres and Redis hold its hash, so a database leak cannot be replayed as logins. Redis down only costs speed. Logging out, or resetting a password (which signs out every device), deletes the rows and the cached copies.

## 5. Invitations, joining and password reset

```mermaid
flowchart LR
  subgraph Invite["Staff invitation"]
    A1["Admin: POST /org/invitations"] --> A2["token generated, only its hash stored,<br/>valid 7 days"]
    A2 --> A3["raw link shown once in the UI<br/>(no email sender yet)"]
    A3 --> A4["Invitee: POST /auth/accept-invitation"]
    A4 --> A5["account created or existing user linked,<br/>membership with the invited role, session started"]
  end
  subgraph Join["Customer"]
    J1["/portal/slug shows the public org name"] --> J2["register-customer, or<br/>POST /orgs/slug/join when already signed in"]
    J2 --> J3["CUSTOMER membership"]
  end
  subgraph Reset["Password reset"]
    R1["POST /auth/password-reset/request"] --> R2["same answer whether or not the email exists"]
    R2 --> R3["POST /auth/password-reset/confirm with the one-time token"]
    R3 --> R4["new password, all sessions destroyed"]
  end
```

**Reading it.** One-time tokens are random, stored hashed, expire, and are consumed on use. The reset request never reveals whether an email is registered. Registration still does, which is a documented residual risk (`docs/security.md`).

## 6. Ticket lifecycle

```mermaid
stateDiagram-v2
  [*] --> OPEN: customer creates (form or assistant)
  OPEN --> IN_PROGRESS: agent picks up / assigned
  OPEN --> WAITING_FOR_CUSTOMER
  IN_PROGRESS --> WAITING_FOR_CUSTOMER
  WAITING_FOR_CUSTOMER --> IN_PROGRESS
  OPEN --> RESOLVED
  IN_PROGRESS --> RESOLVED
  WAITING_FOR_CUSTOMER --> RESOLVED
  RESOLVED --> OPEN: reopen
  RESOLVED --> CLOSED
  OPEN --> CLOSED
  IN_PROGRESS --> CLOSED
  WAITING_FOR_CUSTOMER --> CLOSED
  CLOSED --> OPEN: admin only
```

```mermaid
sequenceDiagram
  participant Ac as Actor (customer or staff)
  participant S as ticket.service
  participant DB as Postgres (one transaction)
  participant R as Redis
  Ac->>S: create / comment / status / assign
  S->>S: check role, ownership and allowed transition
  S->>DB: write ticket change
  S->>DB: write TicketEvent (history)
  S->>DB: write Notification rows for the right people
  DB-->>S: commit (all or nothing)
  S->>R: bump dashboard version, drop unread-count caches
```

**Reading it.** The allowed transitions live in `packages/shared/src/ticket.ts` and are used by both the API (to enforce) and the web app (to show only buttons that can work). Internal notes notify nobody and are never visible to customers. The notification is written in the same transaction as the event, so an event can never happen without its notification (or the reverse). Caches are cleared only after the commit.

## 7. Knowledge ingestion (upload to searchable)

```mermaid
sequenceDiagram
  participant Ad as Admin
  participant API as API (knowledge.service)
  participant ST as File storage
  participant DB as Postgres
  participant Q as Redis queue
  participant W as Worker
  participant SB as PDF child process
  participant G as Gemini
  Ad->>API: POST /knowledge/documents (PDF, max 20 MB)
  API->>API: check type, size and PDF signature, clean filename
  API->>ST: save file
  API->>DB: document row, status UPLOADED, version n
  API->>Q: enqueue (documentId, version) with a stable job id
  API-->>Ad: 201, status Queued
  Q->>W: job
  W->>DB: claim: status PROCESSING (only if version still n)
  W->>ST: read file
  W->>SB: parse, empty environment, time, memory and output limits
  SB-->>W: text per page
  W->>W: chunk by page and size
  W->>G: embed chunks (768 dimensions)
  W->>DB: ONE transaction: lock row, recheck version, delete old chunks, insert new, status READY
```

```mermaid
flowchart TD
  F["job fails"] --> T{"which error?"}
  T -->|"document replaced or deleted (stale)"| I["finish quietly, write nothing"]
  T -->|"permanent: bad PDF, no text, too big, sandbox limit"| P["status FAILED with a message we wrote,<br/>no retries"]
  T -->|"transient: network, rate limit"| RT["BullMQ retries with backoff, 4 attempts"]
  RT -->|"last attempt fails"| P2["status FAILED: use Reprocess"]
  SW["Sweeper every 60 s"] --> SW2["re-enqueue documents stuck in<br/>UPLOADED or PROCESSING for 5+ min"]
```

**Reading it.** The job carries the document version, so a replacement upload makes older jobs harmless: they stop without writing, both at the start and inside the final transaction. Searchers see the old chunk set or the new one, never half. The PDF parser is the riskiest component (untrusted input), so it runs in a throwaway child process that can be killed without touching the worker, its database connection or its API key. The sweeper exists because Redis is only a queue: if a job is lost, Postgres still knows the document is unfinished.

## 8. How the assistant answers a question

```mermaid
flowchart TD
  M["Customer message"] --> RL{"60/hour limit"}
  RL -->|over| E429["429"]
  RL --> ST{"only small talk?<br/>(hi, thanks, bye)"}
  ST -->|yes| GR["GREETING: fixed friendly reply<br/>+ the organisation's suggested questions<br/>(no search, no model call)"]
  ST -->|no| AT{"attack on the assistant?<br/>(deterministic check)"}
  AT --> LA{"looks like an action request?"}
  LA -->|"yes and not an attack"| TS["tool stage (section 9)"]
  LA -->|no| EM
  TS -->|"model proposed an action"| PRO["proposal card"]
  TS -->|"no proposal"| EM["embed the question"]
  EM --> VS["vector search: this organisation only,<br/>same embedding model"]
  VS --> EG{"evidence gate:<br/>any chunk scoring at least 0.6?"}
  EG -->|"no knowledge base, nothing relevant"| AB["ABSTAIN: fixed text"]
  EG --> QU["quarantine chunks that read like instructions to an AI"]
  QU --> PM["prompt: rules in system message,<br/>sources and question as escaped data"]
  PM --> GM["model returns JSON"]
  GM -->|"unusable or truncated, one retry"| AB
  GM --> VA["code validation: citations exist,<br/>numbers appear in the sources,<br/>canary not leaked"]
  VA -->|fails| AB
  VA --> FC{"fact-check call enabled?"}
  FC -->|"says unsupported"| AB
  FC --> AN["ANSWER: direct answer + bullets/steps,<br/>citations rebuilt from database rows,<br/>up to 3 checked follow-up questions"]
  AB -->|"no tool tried yet, not suspicious"| TS2["offer a ticket (tool stage)"]
  GM -.->|"provider outage"| UN["503: assistant temporarily unavailable"]
```

**Reading it.** Small talk is answered without touching the documents (searching for "hello" could only end in a refusal). The point of the design is that the model is never trusted to decide whether it knows something. Whether there is enough evidence is decided from retrieval scores before any model call. After the model answers, code checks that every citation is a real chunk from this organisation, that every figure in the answer appears in the sources, and that the hidden canary string did not leak. Refusals use a fixed text no model or document can change. A provider outage is reported honestly (503), not disguised as "no answer found". Answers are structured (a direct answer, then bullets or numbered steps) and rendered by a tiny parser into plain text nodes, never HTML. Follow-up suggestions are the only model text not backed by sources, so code keeps only short, link-free questions, and clicking one simply asks it again through this whole flow. Customers can rate each answer; the admin sees the helpful rate. Everything is saved in one transaction, including per-call token and latency records for the analytics page.

## 9. AI actions: propose, confirm, execute

```mermaid
sequenceDiagram
  participant C as Customer
  participant API as API
  participant M as Model (forced tool choice)
  participant DB as Postgres
  C->>API: "I want to talk to a person"
  API->>M: choose one of: create ticket, request human, ticket status, no action
  M-->>API: tool name and draft arguments
  API->>API: allowlist, validate, strip extras
  alt read-only: ticket status
    API->>DB: read the customer's OWN tickets
    API-->>C: reply worded by the backend from real rows
  else state-changing
    API->>DB: PendingAction (15 min), one live card per conversation
    API-->>C: fixed text "I can ..." and an editable card
    C->>API: POST /assistant/actions/id/confirm (may edit subject, description only)
    API->>DB: ONE transaction: claim PENDING to CONFIRMED, create ticket or attach handoff, notify staff, audit
    API-->>C: "I've created request ..." (backend wording)
  end
  Note over API,DB: confirm twice returns the same result, and a cancelled or expired card can never run
```

**Reading it.** The model can only propose. Nothing changes until the customer clicks confirm, and the claim step is atomic, so a double click or a second tab creates exactly one ticket. Priority, status, assignee, customer and organisation can never come from the model or from the confirm request. Model prose is never shown as a claim; the customer sees wording written by the backend from what actually happened.

## 10. Notifications and analytics

```mermaid
flowchart LR
  EV["ticket event in a transaction"] --> N["Notification rows<br/>(per user, per organisation)"]
  N --> INV["after commit: delete cached unread count"]
  BELL["bell polls every 20 s"] --> UC["GET /notifications/unread-count"]
  UC --> RC{"Redis has the count?"}
  RC -->|"yes: 0 queries"| OUT["number"]
  RC -->|"no"| CNT["COUNT in Postgres, cache 60 s"] --> OUT
  AD["Admin opens Analytics"] --> AO["GET /analytics/overview?days=7|30|90"]
  AO --> VK{"cached under this organisation's version key?"}
  VK -->|yes| AOUT["figures"]
  VK -->|no| AGG["SQL aggregates, cache 60 s"] --> AOUT
  WR["any ticket write or assistant turn"] --> BUMP["bump the organisation's version key"]
  BUMP -.->|"next read recomputes"| VK
```

**Reading it.** Polling every 20 seconds was chosen over server push because the endpoint is a Redis read (measured about 1.7 ms, no database query); see ADR-066. Analytics are exact aggregates over real rows, scoped by organisation; costs appear only if you configure prices. Read notifications are deleted after 30 days, unread after 60.

### 10b. Knowledge gaps (Phase 11)

```mermaid
flowchart LR
  Q["customer question"] --> P["RAG pipeline<br/>(embeds the query once)"]
  P -->|"ABSTAIN for a documentation reason<br/>(not attacks, leaks, plumbing)"| R["gap_signals: REFUSED<br/>question (300 chars) + query vector<br/>same transaction as the turn"]
  V["customer: Not helpful 👎"] --> E["embed the retrieval query once"] --> NH["gap_signals: NOT_HELPFUL"]
  V2["vote changed or withdrawn"] --> DEL["signal removed"]
  AD["Admin: Analytics → Knowledge gaps"] --> G["GET /analytics/gaps?days&status"]
  G --> C["newest 300 signals → average-linkage clustering (0.80)<br/>title = most central question"]
  C --> BA{"similar to a topic<br/>marked resolved before?"}
  BA -->|yes| FLAG["flag: Back again"]
  BA -->|no| LIST["topics, biggest first"]
  FLAG --> LIST
  LIST --> TRY["Try it now: same pipeline, nothing saved"]
  LIST --> RES["Mark resolved → resolvedAt on every signal of the topic"]
```

**Reading it.** Refusals cost nothing extra: the vector is the one the search already computed (ADR-105). Grouping happens when the admin opens the page, so topics always reflect the current questions; "resolved" is stored per question, which survives regrouping (ADR-108). The threshold and method come from measurements on real embeddings (ADR-104). Who asked is never shown, and signals are deleted after 90 days (ADR-107).

### 10c. Website chat widget (Phase 12)

```mermaid
sequenceDiagram
  autonumber
  participant V as Visitor
  participant H as Customer website
  participant L as widget.js (loader)
  participant W as SupportFlow web (:8092)
  participant A as API
  H->>L: page includes the script tag
  L->>W: GET /api/embed/slug/config (CORS, no cookies)
  W->>A: proxied
  A-->>L: enabled + allowed websites + colour
  Note over L: button shown only if widget is on AND this website is on the list
  V->>L: clicks the button (first time)
  L->>W: iframe src = /embed/slug
  W->>A: src/proxy.ts reads the list
  W-->>V: page + Content-Security-Policy frame-ancestors = the list (else 'none')
  Note over V,W: the browser refuses to show the chat on any other website
  V->>W: POST /api/embed/slug/session
  W->>A: rate limits, create GUEST user + membership + 30-day session
  A-->>V: bearer token (kept in the iframe's localStorage)
  V->>W: POST /api/assistant/messages (Authorization: Bearer)
  A->>A: guest limits, daily budget (fails closed), no ticket tools
  A-->>V: answer + sources, or a refusal that links to the support portal
```

**Reading it.** Everything the visitor's browser does after step 5 goes to SupportFlow's own address, so the website never sees the token or the conversation (ADR-111). The bearer token replaces the cookie because cookies are unreliable in cross-site iframes (ADR-113). The two brakes that protect your Gemini quota are per-address/per-guest rate limits and the organisation's daily budget (ADR-114); the "allowed websites" list only controls where the chat may be shown (ADR-116). Guests are `GUEST` members: every route is closed to them except ask, history and feedback (ADR-112).

## 10d. Email: reset, invitation, reply (Phase 13)

```mermaid
sequenceDiagram
  autonumber
  actor P as Person
  participant W as Web / API
  participant DB as Postgres
  participant M as SMTP server
  Note over P,M: Password reset: the answer never depends on the mail server or on whether the account exists
  P->>W: request reset (email)
  W->>DB: new token (hash only), older links deleted
  W-->>P: 202 {ok: true} (same for unknown addresses)
  W--)M: reset link built from PUBLIC_URL (background, TLS verified)
  M--)P: email with a one-time link (1 hour)
  P->>W: open link, choose a new password
  W->>DB: claim token once, set password, end all sessions
  Note over P,M: Invitation: the admin waits, so they are told the truth
  P->>W: admin invites someone
  W->>M: invitation email (awaited)
  alt sent
    W-->>P: emailed: true (no token in the response)
  else email off or failed
    W-->>P: emailed: false + the link to pass on
  end
  Note over P,M: Reply: public replies only, one per ticket per 10 minutes, opt-out respected
  P->>W: agent sends a public reply
  W->>DB: comment + in-app notification (same transaction)
  W->>W: customer active, opted in, Redis SET NX ok?
  W--)M: "support replied" email (background)
```

## 10e. Adding knowledge: file, FAQ or web page (Phase 15)

```mermaid
sequenceDiagram
  autonumber
  actor A as Administrator
  participant API as API
  participant DB as Postgres
  participant Q as Queue
  participant WK as Worker
  participant SB as Sandbox process
  participant WEB as Public website
  participant G as Gemini embeddings
  alt File (PDF, Word, text)
    A->>API: upload (type checked by content)
    API->>DB: row (sourceType) + stored file
  else FAQ
    A->>API: questions and answers (JSON)
    API->>DB: row (FAQ) + stored JSON
  else Web page
    A->>API: address
    API->>API: address policy (public internet only)
    API->>DB: row (WEB, sourceUrl)
  end
  API->>Q: ingest job (id + version)
  Q->>WK: job
  alt Web page
    WK->>WK: policy again, then DNS lookup that refuses non-public answers
    WK->>WEB: GET (no cookies, 20 s, 5 MB, 3 redirects, each re-checked)
    WEB-->>WK: HTML
  end
  alt PDF, Word, text or web HTML
    WK->>SB: bytes (no secrets in its environment, memory and time limits)
    SB-->>WK: text
  else FAQ
    WK->>WK: one section per question
  end
  WK->>G: embed sections
  WK->>DB: swap sections in one transaction, status READY
```

## 11. Data model (core tables)

```mermaid
erDiagram
  ORGANISATION ||--o{ MEMBERSHIP : has
  USER ||--o{ MEMBERSHIP : has
  USER ||--o{ SESSION : owns
  ORGANISATION ||--o{ INVITATION : issues
  ORGANISATION ||--o{ TICKET : holds
  USER ||--o{ TICKET : "customer of"
  TICKET ||--o{ TICKET_COMMENT : has
  TICKET ||--o{ TICKET_EVENT : records
  ORGANISATION ||--o{ KNOWLEDGE_DOCUMENT : holds
  KNOWLEDGE_DOCUMENT ||--o{ DOCUMENT_CHUNK : "split into"
  USER ||--o{ CONVERSATION : owns
  CONVERSATION ||--o{ MESSAGE : has
  CONVERSATION ||--o{ PENDING_ACTION : proposes
  MESSAGE ||--o| GAP_SIGNAL : "may become"
  USER ||--o{ NOTIFICATION : receives
  ORGANISATION ||--o{ AI_USAGE_RECORD : meters
  ORGANISATION ||--o{ AUDIT_LOG : logs
```

**Reading it.** Everything business-related hangs off an organisation, and child tables repeat `organisationId` with composite foreign keys `(parentId, organisationId)`, so the database itself refuses a row that points across tenants. Roles belong to the membership, not the user, so one person can be an admin in one organisation and a customer in another. Memberships are never deleted (status REMOVED) so history keeps its references. Full details: `docs/database-design.md`.

## 12. From commit to running service

```mermaid
flowchart LR
  DEV["developer"] --> PUSH["push or pull request"]
  PUSH --> CI["CI: npm ci, prisma generate, migrate,<br/>typecheck, all tests on real Postgres and Redis"]
  CI --> BLD["build: esbuild bundles + Next production build"]
  BLD --> AUD["npm audit (critical only), secret grep"]
  AUD --> REL["manual release on the server"]
  REL --> MIG["db:deploy (migrations first)"]
  MIG --> PM["PM2 reload: api, worker, web"]
  PM --> HC["check /api/health"]
  BK["nightly backup.sh: pg_dump + uploads"] -.-> PG[("Postgres")]
```

**Reading it.** CI has no Gemini key, so it proves the plumbing, not answer quality; run the evaluation harness locally before changing prompts or models. Releases are manual by design (one host, one operator); steps and rollback rules are in `docs/deployment.md`.
