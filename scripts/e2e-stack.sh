#!/usr/bin/env bash
# Starts / stops the DISPOSABLE stack the browser journey runs against. Everything is wired to the TEST database, Redis db 14,
# API :4101 and web 127.0.0.1:3100 (build dir .next-e2e), and the script PROVES it before returning: a request through the test
# web must reach the test API, and the live API (:4100) must not see it. Never point this at real data.
#   scripts/e2e-stack.sh start     # build + start (real Gemini from .env)
#   npm run e2e -w @supportflow/web
#   scripts/e2e-stack.sh stop
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"; cd "$root"
logs="${E2E_LOGS:-/tmp/supportflow-e2e}"; mkdir -p "$logs"
pid_on() { ss -ltnp 2>/dev/null | grep "127.0.0.1:$1 " | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2; }

stop() {
  for port in 3100 4101 2526; do p=$(pid_on $port || true); [ -n "$p" ] && kill "$p" && echo "stopped :$port ($p)"; done
  for p in $(pgrep -f "dist/worker/worker.mjs" || true); do grep -qz "supportflow_test" "/proc/$p/environ" 2>/dev/null && kill "$p" && echo "stopped e2e worker ($p)"; done
  true
}

start() {
  # Read ONLY the test database URL from .env: exporting the whole file would also export NODE_ENV=development, which breaks
  # `next build`, and the live DATABASE_URL, which this script must never use. The API/worker read the rest via --env-file
  # (variables set here take precedence over the file).
  TESTDB=$(grep -E '^DATABASE_URL_TEST=' .env | head -1 | cut -d= -f2- | sed -E 's/^["'\'']|["'\'']$//g')
  [ -n "$TESTDB" ] || { echo "DATABASE_URL_TEST missing in .env"; exit 1; }
  case "$TESTDB" in *test*) ;; *) echo "refusing: DATABASE_URL_TEST does not look like a test database"; exit 1;; esac
  for port in 3100 4101 2526; do [ -z "$(pid_on $port || true)" ] || { echo "port $port is busy: run '$0 stop' first"; exit 1; }; done
  trap 'echo "start failed (see logs in $logs): stopping what was started"; stop' ERR
  export DATABASE_URL="$TESTDB" REDIS_URL="redis://127.0.0.1:6380/14" STORAGE_DIR="${E2E_STORAGE:-/tmp/supportflow-e2e/storage}" API_INTERNAL_URL="http://127.0.0.1:4101" NEXT_DIST_DIR=".next-e2e"
  (cd packages/db && npx prisma migrate deploy >/dev/null)
  rm -rf "$STORAGE_DIR"; mkdir -p "$STORAGE_DIR"; redis-cli -p 6380 -n 14 flushdb >/dev/null
  node scripts/build.mjs >/dev/null
  # Email goes to a local sink that saves messages as files (the journey reads its links from there). EXPOSE_DEV_TOKENS is deliberately NOT set,
  # so the browser journey exercises the same "token only in the email" behaviour as a real server.
  export EMAIL_DIR="$logs/mail"; rm -rf "$EMAIL_DIR"
  export SMTP_HOST=127.0.0.1 SMTP_PORT=2526 SMTP_TLS=none MAIL_FROM="SupportFlow <support@e2e.test>" PUBLIC_URL="http://127.0.0.1:3100" EXPOSE_DEV_TOKENS=false
  setsid nohup node scripts/mail-sink.mjs 2526 "$EMAIL_DIR" >"$logs/mail-sink.log" 2>&1 < /dev/null &
  for _ in $(seq 20); do [ -n "$(pid_on 2526 || true)" ] && break; sleep 0.3; done
  API_PORT=4101 setsid nohup node --env-file=.env dist/api/server.mjs >"$logs/api.log" 2>&1 < /dev/null &
  setsid nohup node --env-file=.env dist/worker/worker.mjs >"$logs/worker.log" 2>&1 < /dev/null &
  (cd apps/web && "$root/node_modules/.bin/next" build >"$logs/web-build.log" 2>&1)
  (cd apps/web && setsid nohup "$root/node_modules/.bin/next" start -p 3100 -H 127.0.0.1 >"$logs/web.log" 2>&1 < /dev/null &)
  for _ in $(seq 30); do curl -sf 127.0.0.1:3100/api/health >/dev/null 2>&1 && break; sleep 1; done

  # proof of isolation: one marked request through the test web; count where it lands
  live_log="$root/.data/api.log"; tag="e2e-probe-$RANDOM$RANDOM"
  hits() { local n; n=$(grep -c "$tag" "$1" 2>/dev/null) || true; echo "${n:-0}"; } # grep -c prints 0 AND exits 1 on no match
  curl -s -o /dev/null -H "user-agent: $tag" 127.0.0.1:3100/api/health; sleep 1
  test_hits=$(hits "$logs/api.log"); live_hits=$(hits "$live_log") # the tag is new, so any hit in the live log is from this probe
  echo "isolation probe: test API $test_hits, live API $live_hits"
  if [ "$test_hits" -lt 1 ] || [ "$live_hits" -ne 0 ]; then echo "ISOLATION CHECK FAILED: stopping"; stop; exit 1; fi
  echo "e2e stack ready on http://127.0.0.1:3100 (logs in $logs)"
}

case "${1:-}" in start) start ;; stop) stop ;; *) echo "usage: $0 start|stop"; exit 2 ;; esac
