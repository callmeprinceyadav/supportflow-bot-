#!/usr/bin/env bash
# Nightly backup: Postgres dump + uploaded files, keeping the newest N. Usage: deploy/backup.sh [backup_dir] [keep]
# Cron example (02:30 daily):  30 2 * * *  cd /path/to/supportflow-ai && deploy/backup.sh /var/backups/supportflow 14
# Redis is NOT backed up on purpose: it only holds caches, rate-limit counters and the job queue (Postgres is the record of truth).
set -euo pipefail
cd "$(dirname "$0")/.."
# Read only the two values we need, as plain text (sourcing .env would run it as shell: a "&" or space in a password would break it).
envval() { { grep -E "^$1=" .env || true; } | head -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//'; } # a missing key is "", not a silent pipefail exit
DATABASE_URL="${DATABASE_URL:-$(envval DATABASE_URL)}"; STORAGE_DIR="${STORAGE_DIR:-$(envval STORAGE_DIR)}"
dir="${1:-./backups}"; keep="${2:-14}"; stamp=$(date +%Y%m%d-%H%M%S)
mkdir -p "$dir"; umask 077
# Write to a temporary name and rename on success: a failed dump must never look like a good backup (or push a good one out of rotation).
trap 'rm -f "$dir"/*.partial' EXIT          # leftovers of a failed run are removed
pg_dump --format=custom --no-owner "$DATABASE_URL" > "$dir/db-$stamp.dump.partial"   # with `set -e` a failure stops the script here
mv "$dir/db-$stamp.dump.partial" "$dir/db-$stamp.dump"
tar -czf "$dir/files-$stamp.tgz.partial" -C "${STORAGE_DIR:-.data/storage}" .
mv "$dir/files-$stamp.tgz.partial" "$dir/files-$stamp.tgz"
ls -1t "$dir"/db-*.dump    2>/dev/null | tail -n +"$((keep + 1))" | xargs -r rm --
ls -1t "$dir"/files-*.tgz  2>/dev/null | tail -n +"$((keep + 1))" | xargs -r rm --
echo "backup ok: $dir/db-$stamp.dump, $dir/files-$stamp.tgz"
