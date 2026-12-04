# Deployment, CI/CD and operations

Scope: a personal-site-sized deployment on **one host** (no paid infrastructure is required or assumed). Everything below was verified on this Linux server except where marked **UNTESTED**.

## What gets deployed
| Process | Command (compiled, no tsx) | Port |
|---|---|---|
| API | `node --env-file=.env dist/api/server.mjs` | 4100 (loopback only) |
| Worker | `node --env-file=.env dist/worker/worker.mjs` (spawns `dist/worker/pdf-extract-child.mjs` per PDF) | none |
| Web | `next start -p 3100` (proxies `/api/*` to the API) | 3100 (behind the TLS proxy) |
Dependencies: PostgreSQL 16 + pgvector, Redis (only caches, rate limits, job queue). Only the web port is ever exposed.

## Release steps (no Docker; matches this server)
```bash
git pull && npm ci
npm run db:generate
npm run build                  # esbuild bundles api/worker/pdf-child into dist/, then next build
npm run db:deploy              # apply migrations (run BEFORE starting the new code; see "Rolling back")
pm2 startOrReload deploy/ecosystem.config.cjs --update-env
curl -s localhost:4100/api/health
```
First time only: copy `.env.production.example` to `.env`, fill it in, `chmod 600 .env`, create `STORAGE_DIR`, then put `deploy/nginx.conf.example` (edited) in front. **I have not installed any nginx site or opened any port on this server; that is an outward-facing change that needs your decision.**

## Docker (UNTESTED here: Docker is not installed on this server)
`deploy/Dockerfile` has `server` (api+worker, production deps only), `web` and `migrate` targets. Treat it as a starting point and build it once somewhere with Docker before relying on it.

## CI (`.github/workflows/ci.yml`)
Runs on every push/PR: `npm ci` → prisma generate → migrate a real pgvector Postgres → typecheck → all tests (against real Postgres and Redis service containers) → server bundle → web production build → `npm audit --audit-level=critical`; a second job greps tracked files for key-shaped strings. No Gemini key in CI: the AI layer uses its labelled offline stand-ins, so **CI does not test answer quality**; run `npm run eval -w @supportflow/api -- --repeat=3` locally (real key) before changing prompts, models or thresholds.
**Status:** the YAML parses and every command in it was run locally, but the workflow itself has never run on GitHub (there is no remote and no commit yet).
The browser journey (`npm run e2e -w @supportflow/web`) is NOT in CI: it needs a running stack and Chromium. Run it before each release, on a **disposable stack**, never against real data (it registers users and organisations):
```bash
TESTDB=...supportflow_test...   # the test database
env DATABASE_URL=$TESTDB REDIS_URL=redis://127.0.0.1:6380/14 API_PORT=4101 STORAGE_DIR=/tmp/e2e-storage node --env-file=.env dist/api/server.mjs &   # real Gemini (key from .env): a few dozen small calls per run
(same env) node --env-file=.env dist/worker/worker.mjs &
cd apps/web && NEXT_DIST_DIR=.next-e2e API_INTERNAL_URL=http://127.0.0.1:4101 npx next build && NEXT_DIST_DIR=.next-e2e npx next start -p 3100 -H 127.0.0.1 &
npm run e2e -w @supportflow/web
```
The web app must be BUILT with the API_INTERNAL_URL it will use: the `/api` proxy target is written into the build (ADR-101).

## CD
Deliberately manual for now: one host, one person, a release is the "Release steps" above. Automating it later means a deploy job that SSHes in and runs those commands, which needs a server credential stored as a GitHub secret: decide that when you have a remote.

## Configuration reference
See `.env.production.example`. Things that fail loudly on purpose: missing `STORAGE_DIR` in production (the bundle's default path would be wrong), invalid env values (Zod).
`TRUST_PROXY_HOPS` must match the number of proxies in front of the API, or per-IP limits key on the wrong address.

## Backups and restore
`deploy/backup.sh [dir] [keep]` writes a Postgres custom-format dump and a tarball of uploads, keeping the newest N. **Verified on this server:** a dump was restored into a scratch database and row counts and the HNSW index matched. Two harmless `COMMENT ON EXTENSION` errors appear on restore as a non-superuser. Restore:
```bash
createdb supportflow && pg_restore --no-owner -d "$DATABASE_URL" db-YYYYMMDD-HHMMSS.dump
tar -xzf files-YYYYMMDD-HHMMSS.tgz -C "$STORAGE_DIR"
```
Redis is not backed up: after losing it, sessions fall back to Postgres, caches refill, and the sweeper re-enqueues unfinished documents. Backups stored on the same disk protect against mistakes, not disk loss: copy them off the host.

## Rolling back
Code: redeploy the previous build. Migrations: they only move forward. Write schema changes expand-then-contract (add columns/tables first, remove in a later release) so the previous build still works against the new schema. A bad migration is fixed by a new migration or a restore from backup.

## Reading the docs in a browser
`npm run docs` serves README and `docs/*.md` (including the Mermaid diagrams in `docs/flows.md`) read-only on `127.0.0.1:8092` (`DOCS_PORT` / `DOCS_HOST` to change). It is a separate process from the app and is not part of a release. The diagrams load Mermaid from jsDelivr, so the browser needs internet access.

## Operating it
- Health: `/api/health/live` (process), `/api/health` (database + Redis, 503 if either is down). Point an uptime checker at `/api/health`.
- Logs: JSON on stdout (pm2 logs); secrets are redacted (see docs/security.md). Rotate with `pm2 install pm2-logrotate`.
- Gemini outages: the assistant answers 503 with a contact-support message; documents retry automatically.
- Costs: Gemini is the only paid dependency (pay-per-use). Per-customer question limits and the evidence gate bound spend; there is no per-organisation spend cap yet.

## Known gaps before real public traffic
1. No `script-src` Content-Security-Policy (needs Next nonces). A restrictive CSP without scripts is set (`object-src`, `base-uri`, `form-action`, `frame-ancestors`).
2. No HTTPS on this server's SupportFlow instance yet: required before real users (cookie `Secure`, HSTS in nginx).
3. No email sender: invitations and password resets show a one-time link in the UI.
4. Single host: no failover. Scaling out = managed Postgres/Redis + object storage instead of `STORAGE_DIR` (the `StorageProvider` interface exists for this).
5. CI/CD never run on a real remote.
