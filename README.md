# SupportFlow AI

A multi-tenant customer-support platform. Each company gets a private workspace where customers raise requests, agents work them, and an AI assistant answers customers **only from the company's own PDF documentation**, with sources. It refuses instead of guessing, and it can propose a ticket or a hand-off to a person, which happens only after the customer confirms.

**What is in it**
- Ticketing with roles (admin, agent, customer), a status workflow, comments, internal notes, assignment, history.
- Knowledge base: PDF upload, background indexing (parsed in a sandboxed process), vector search (pgvector).
- RAG assistant (Gemini): structured answers (steps, bullet points) with clickable citations, follow-up suggestions, answer ratings, admin-curated suggested questions; evidence threshold, validated citations, prompt-injection defences, honest outages.
- Confirmed AI actions: create ticket, request a person, check ticket status.
- In-app notifications and an admin analytics page (tickets, response times, AI usage).
- Security: argon2id, hashed session tokens, CSRF origin check, tenant isolation enforced in the database, rate limits.

## Architecture in one picture

```
Browser → Next.js (web :3100) → Express (api :4100) → PostgreSQL + pgvector   (source of truth)
                                      ↕                Redis (cache, rate limits, job queue)
                                  Worker (BullMQ) → PDF sandbox → Gemini embeddings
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
| `deploy/`, `scripts/` | Production config examples, backup script, build and docs servers |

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
2. **Settings** also holds the assistant's *suggested questions* (shown to customers as buttons). **Team** invites agents (a one-time link is shown; there is no email sender yet).
3. **Knowledge**: upload PDFs and wait for *Ready*.
4. Customers sign up at the portal, **Ask** questions, open requests; staff reply and notify through the bell.
5. **Analytics** (admin) shows real figures; costs appear only if you set `AI_PRICING`.

## Test and verify

```bash
npm run typecheck && npm test        # 519 tests; API tests use a real Postgres test database and Redis db 15
npm run build                        # production bundles in dist/ + Next build
npm run e2e -w @supportflow/web      # 49-step browser journey: run it on a DISPOSABLE stack (it creates users); see docs/deployment.md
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
