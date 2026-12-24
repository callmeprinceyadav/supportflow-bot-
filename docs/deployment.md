# Deployment, CI/CD and operations

Scope: a personal-site-sized deployment on **one host** (no paid infrastructure is required or assumed). Everything below was verified on this Linux server except where marked **UNTESTED**.

## What gets deployed
| Process | Command (compiled, no tsx) | Port |
|---|---|---|
| API | `node --env-file=.env dist/api/server.mjs` | 4100 (loopback only) |
| Worker | `node --env-file=.env dist/worker/worker.mjs` (pm2: `supportflow-worker`) (spawns `dist/worker/extract-child.mjs` per PDF) | none |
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
**Status:** green on GitHub since 2026-12-24. The first two runs failed because a `.gitignore` rule (`storage/`) also hid `packages/integrations/src/storage/`; the rule is now anchored to the repo root (`/storage/`). If CI ever fails on a missing module, check `git check-ignore -v <file>` first.
The browser journey (`npm run e2e -w @supportflow/web`) is NOT in CI: it needs a running stack and Chromium. Run it before each release, on a **disposable stack**, never against real data (it registers users and organisations):
```bash
scripts/e2e-stack.sh start      # test DB + Redis db 14 + API :4101 + worker + web 127.0.0.1:3100 (.next-e2e); real Gemini from .env
npm run e2e -w @supportflow/web # ~10 minutes; a few dozen small Gemini calls
scripts/e2e-stack.sh stop
```
The script sets every variable for build AND start (the `/api` proxy target is written into the build, ADR-101, and the server-side session check reads `API_INTERNAL_URL` at start, ADR-110), then proves isolation before returning: one tagged request through the test web must reach the test API and must not appear in the live API's log. `next.config.ts` also refuses to build or start with a non-default `NEXT_DIST_DIR` unless `API_INTERNAL_URL` is set explicitly.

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

## Website chat widget (Phase 12): what to know when operating it
- **Switching it off** stops open chats at once (a guest session is refused as soon as the widget is off); the button itself can linger up to 15 seconds on pages already loaded (the loader's config is cached that long).
- **Turning it on** is an admin action in Settings -> Website chat widget; nothing is on by default. The page lists the websites allowed to show it; each must be written as `scheme://host[:port]` (`www.example.com` and `example.com` are different).
- **The web app serves three new things**: `/widget.js` (the loader, cached 5 minutes), `/embed/<slug>` (the chat page: the only page browsers may frame; its `frame-ancestors` comes from `src/proxy.ts`, which asks the API on each load, so the web app needs `API_INTERNAL_URL` at runtime as it already does), and `/widget-demo/<slug>` (a pretend website for trying it).
- **Cost control**: watch "Used today" in Settings. The daily budget resets at 00:00 UTC. If Redis is down, visitor questions are refused (by design: the budget fails closed), signed-in customers are not affected.
- **`TRUST_PROXY_HOPS`** must be right (1 for Next only, 2 with nginx in front): the per-address limits on visitors key on the address the API sees. A wrong value makes every visitor look like one address.
- **HTTPS**: a website served over `https://` cannot show a chat served over `http://` (browsers block mixed content). Until SupportFlow itself is on HTTPS, only `http://` websites can use the widget. Settings shows a warning when this applies.
- **Data**: visitors are `GUEST` rows (user + membership + conversations). They are deleted 90 days after creation by the hourly cleanup in the API process (the log line `expired rows cleaned` shows `guests`). Backups contain them like any other data.
- **Upgrading**: the migration adds one enum value (`GUEST`); it is additive, so rolling back the code leaves it unused. Take the usual backup first.

## Email (Phase 13): setup and operating
Email is **off** until `SMTP_HOST` is set. To turn it on, add to `.env` (see `.env.example`):
```
PUBLIC_URL=http://your-server:8092      # the address people use; every email link is built from it (https://... once you have HTTPS)
SMTP_HOST=smtp.example.com                # any provider: Gmail (app password), Brevo, Resend, SES, your own server
SMTP_PORT=587                             # 587 = STARTTLS (default), 465 = set SMTP_TLS=tls
SMTP_USER=...  SMTP_PASS=...              # both or neither
MAIL_FROM="SupportFlow <support@yourdomain.com>"
```
Then restart the API (`pm2`/your service). The API log says `email is on` (host, port, mode) or warns `email is OFF`. A half-set configuration stops the API at startup with the reason.
- **Test it** by asking for a password reset for your own account on the login page, or inviting yourself on the Team page. A failure logs `email delivery failed` with the SMTP code (`535` = wrong login, `EAUTH`, `ESOCKET`/`ETIMEDOUT` = network or TLS).
- **Gmail**: use an *app password* (needs 2-step verification), not your normal password; `smtp.gmail.com`, port 587. Gmail rewrites the sender to your account, so replies come back there.
- **Spam folders**: mail from a domain without SPF/DKIM often lands in spam. Use a provider that walks you through them, and send from an address on a domain you own.
- **Without email**: invitations show the link to the admin (as before); password resets cannot be delivered, so run `npm run reset-link -- person@example.com` on the server and hand the printed link to the verified owner only.
- **`EXPOSE_DEV_TOKENS` must stay unset/false on any server people can reach.** It exists for automated tests (the browser stack deliberately runs without it).
- Retention and volume: reply emails are limited to one per ticket per 10 minutes; nothing is queued or retried (ADR-124). Upgrade note: the migration adds `users.emailNotifications` (default true); additive, rolling back the code leaves it unused.

## Hybrid search (Phase 14): what to know when operating it
- **Upgrade:** the migration adds a generated column and a GIN index to `document_chunks`. Adding a stored generated column rewrites the table once (a moment at personal-site scale, longer with millions of chunks); take the usual backup first. No re-embedding and no worker change: existing documents are searchable by keyword immediately.
- **Switch:** `RAG_HYBRID=off` in `.env` + restart returns to vector-only. Chunks in `messages.meta.retrieved` show `keyword` (0..1) for keyword matches, so you can see in the database why a chunk was chosen.
- **Drift check:** `npm run drift -w @supportflow/db` knows about the GIN index and the generated column (Prisma cannot represent them); anything else still fails it.
- **Benchmark:** `eval/retrieval-bench.ts` (see its header) re-measures vector-only against hybrid on your embedding model; run it after changing models or the trusted-word rule.
- **Limit:** only words containing a digit are matched by keyword. A product name or a plain rare word is still found by meaning only. This was a measured choice (ADR-127), not an oversight.

## Word, text, FAQ and web pages (Phase 15): what to know when operating it
- **Nothing to configure.** New dependencies are bundled (`fflate`, `htmlparser2`); the child process is now `dist/worker/extract-child.mjs` (it replaced `pdf-extract-child.mjs`, so a deploy must ship the new `dist/`).
- **Migration:** `20261210100000_document_sources` adds `sourceType` (default PDF, so every existing document stays a PDF) and `sourceUrl`. It is additive and fast.
- **The worker needs outbound internet** (ports 80 and 443) to read web pages. If it has none, every added page ends *Failed: The website could not be reached*, which is the only symptom. Firewalls in front of the worker must **not** be relied on to stop requests to internal addresses; the application refuses them itself.
- **To read a page again:** *Refresh* on the document. There is no schedule.
- **Debugging a page that fails:** the message on the document says why (not found, refused access, too large, no readable text, certificate invalid, took too long). Pages that need a login or build their text with JavaScript cannot be read.

## Running under pm2 (this server)
The three processes are defined in `deploy/ecosystem.dev-server.config.cjs` (`supportflow-api`, `supportflow-worker`, `supportflow-web`) and run under the same pm2 as the other apps on this machine, which starts again after a reboot (`pm2-ubuntu.service`). pm2 restarts a process that crashes, with a growing delay (so an API that starts before Postgres is ready after a reboot simply retries). Logs: `.data/pm2-*.log`, rotated by the existing `pm2-logrotate` module.
- **Status / logs:** `pm2 status`, `pm2 logs supportflow-api --lines 50`.
- **Deploy a code change:** `node scripts/build.mjs && pm2 reload supportflow-api supportflow-worker` (the worker also uses `dist/worker/extract-child.mjs`, so build before reloading, never during an upload). For the web app: `env -u NODE_ENV -u NEXT_DIST_DIR API_INTERNAL_URL=http://127.0.0.1:4100 npx next build` in `apps/web`, then `pm2 reload supportflow-web`.
- **After changing the process list or its settings:** `pm2 startOrReload deploy/ecosystem.dev-server.config.cjs`, then `pm2 save`. `pm2 save` writes the saved list for EVERY app on this machine: check `pm2 status` first, because it saves whatever is running right now.
- **Verified here:** a `kill -9` of the API was restarted by pm2 in under 6 seconds; the web and API answered afterwards and the data was unchanged.
- **Test stack:** `scripts/e2e-stack.sh start` rebuilds the shared `dist/`; the live processes keep running from memory, but do not leave it half-built while a live process might restart.

## Known gaps before real public traffic
1. No `script-src` Content-Security-Policy (needs Next nonces). A restrictive CSP without scripts is set (`object-src`, `base-uri`, `form-action`, `frame-ancestors`).
2. No HTTPS on this server's SupportFlow instance yet: required before real users (cookie `Secure`, HSTS in nginx), and before an `https://` website can show the chat widget.
3. Email exists (Phase 13) but needs your SMTP details and a sending domain with SPF/DKIM to land in inboxes; there is no retry queue.
4. Single host: no failover. Scaling out = managed Postgres/Redis + object storage instead of `STORAGE_DIR` (the `StorageProvider` interface exists for this).
5. CI/CD never run on a real remote.
