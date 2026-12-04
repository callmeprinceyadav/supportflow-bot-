#!/usr/bin/env bash
# Fails if the live DB differs from schema.prisma in any way EXCEPT the known
# HNSW vector index, which Prisma cannot represent and always wants to drop.
set -euo pipefail
cd "$(dirname "$0")/.."
out=$(npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script </dev/null 2>/dev/null | grep -vE '^\s*$|^Loaded Prisma' || true)
unexpected=$(printf '%s\n' "$out" | grep -vE '^-- DropIndex$|^DROP INDEX "document_chunks_embedding_hnsw";$' || true)
if [ -n "$unexpected" ]; then echo "SCHEMA DRIFT:"; echo "$unexpected"; exit 1; fi
echo "no drift (ignoring the known HNSW index)"
