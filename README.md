# SupportFlow AI

A multi-tenant customer-support platform. Each company gets a private workspace where customers raise requests, agents work them, and an AI assistant answers customers **only from the company's own documentation (PDFs, Word files, FAQs, web pages)**, with sources. It refuses instead of guessing, and it can propose a ticket or a hand-off to a person, which happens only after the customer confirms.

**What is in it**
- Ticketing with roles (admin, agent, customer), a status workflow, comments, internal notes, assignment, history.
- Knowledge base: PDF, Word (.docx), text/Markdown, hand-written FAQs and public web pages (all parsed in a sandboxed process; web addresses restricted to the public internet), background indexing, hybrid vector + keyword search (pgvector).
- RAG assistant (Gemini): structured answers (steps, bullet points) with clickable citations, follow-up suggestions, answer ratings, admin-curated suggested questions; evidence threshold, validated citations, prompt-injection defences, honest outages.
- Confirmed AI actions: create ticket, request a person, check ticket status.
- **Hybrid search**: answers find exact codes, versions and part numbers (`E-2205`, `v7.2.4`) as well as paraphrases; measured against vector-only in `apps/api/eval/retrieval-bench.ts`.
- **Website chat widget**: paste one line into your own site; visitors get the same sourced answers without an account, with strict cost limits (per address, per guest, a daily budget).
- **Email** (any SMTP server): password reset, team invitations and "support replied" notices (customers can turn the last off). Off until you set `SMTP_HOST` (see docs/deployment.md "Email").
- In-app notifications and an admin analytics page (tickets, response times, AI usage), plus a **knowledge-gaps report**: unanswered and down-voted questions grouped by topic, with *Try it now* and *Mark resolved*.
- Security: argon2id, hashed session tokens, CSRF origin check, tenant isolation enforced in the database, rate limits.

## Architecture in one picture

```
Browser → Next.js (web :3100) → Express (api :4100) → PostgreSQL + pgvector   (source of truth)
                                      ↕                Redis (cache, rate limits, job queue)
                                  Worker (BullMQ) → file sandbox → Gemini embeddings
```

Every flow, with diagrams and explanations: **[docs/flows.md](docs/flows.md)**. To see them rendered:

```bash
npm run docs        # http://127.0.0.1:8092/flows   (set DOCS_PORT to use another port; diagrams load Mermaid from a CDN)
```

## Code layout

| Path | Role |
|---|---|
| `apps/web` | **View**: Next.js pages (thin shells) and components; proxies `/api/*` to the API |
| `apps/api/src/modules/<feature>` | **Controller** (`*.routes.ts`: validate, call service, shape response) and **model** (`*.service.ts`: rules, transactions, tenancy) |
| `apps/api/src/{middleware,lib}` | Auth, CSRF, rate limits, validation, errors, cache helpers |
| `apps/worker` | Background ingestion: parse, chunk, embed, store |
| `packages/shared` | Zod schemas, ticket rules and types used by both sides |
| `packages/db` | Prisma schema, migrations, client |
| `packages/integrations` | Gemini providers, offline stand-ins, file storage |
| `apps/web/public/widget.js` | The loader customers put on their website; the chat itself is `apps/web/src/app/embed` |
| `deploy/`, `scripts/` | Production config examples, backup script, build, docs and e2e-stack scripts |

## Quick start (Linux)

Needs Node 22+, PostgreSQL 16 with pgvector, and Redis.

```bash
sudo apt-get install -y postgresql-16 postgresql-16-pgvector redis-server
# create the role and database, then CREATE EXTENSION vector in template1 (see docs/decisions.md ADR-002)
cp .env.example .env                      # fill in DATABASE_URL (and GEMINI_API_KEY for real answers)
redis-server --port 6380 --daemonize yes --save "" --appendonly no
npm install
npm run db:generate && npm run db:deploy
npm run dev:api & npm run dev:worker & npm run dev:web      # then open http://127.0.0.1:3100
```

With Docker, `docker compose up -d` starts only Postgres and Redis (set `POSTGRES_PASSWORD`).
Without `GEMINI_API_KEY` the assistant runs on clearly labelled offline stand-ins: the pipeline is real, answer quality is not.

## Using it
1. `/register` creates a company (you become admin). **Settings** shows the customer portal link (`/portal/<slug>`).
2. **Settings** also holds the assistant's *suggested questions* (shown to customers as buttons) and the **website chat widget** (turn it on, list the websites that may show it, copy the code). **Team** invites agents (the invitation is emailed when email is set up; otherwise a one-time link is shown to you).
3. **Knowledge**: add PDFs, Word files, text files, web pages or FAQ questions, and wait for *Ready*.
4. Customers sign up at the portal, **Ask** questions, open requests; staff reply and notify through the bell.
5. **Analytics** (admin) shows real figures; costs appear only if you set `AI_PRICING`. **Analytics → Knowledge gaps** lists what customers asked that the documents could not answer: upload a document, *Try it now*, then *Mark resolved*.

## Test and verify

```bash
npm run typecheck && npm test        # 866 tests; API tests use a real Postgres test database and Redis db 15
npm run build                        # production bundles in dist/ + Next build
scripts/e2e-stack.sh start && npm run e2e -w @supportflow/web; scripts/e2e-stack.sh stop   # browser journey on a DISPOSABLE stack (it creates users); see docs/deployment.md
npm run eval -w @supportflow/api -- --repeat=3   # AI quality evaluation against real Gemini (needs a key)
```

## Docs
- [docs/flows.md](docs/flows.md): diagrams of every flow
- [docs/decisions.md](docs/decisions.md): why things are the way they are (ADRs)
- [docs/security.md](docs/security.md): threat model, fixes, accepted risks
- [docs/ai-architecture.md](docs/ai-architecture.md): RAG pipeline, tool calling, evaluation results
- [docs/database-design.md](docs/database-design.md): schema and migration rule
- [docs/deployment.md](docs/deployment.md): release, CI, backups, rollback, known gaps

Migrations: read the *Migration rule* in `docs/decisions.md` first (Prisma always proposes dropping the HNSW vector index; never accept that).
