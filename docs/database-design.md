# Database design (Phase 2)
Source of truth: `packages/db/prisma/schema.prisma`. Migration: `packages/db/prisma/migrations/*_init` (includes hand-written CHECKs + HNSW index).

```
users ──< organisation_memberships >── organisations          (PK: organisationId+userId; role per org)
organisations ──< invitations, sessions(active org), audit_logs
organisations ──< knowledge_documents ──< document_chunks     (vector(768), HNSW cosine)
organisation_memberships ──< conversations ──< messages
organisation_memberships ──< tickets (customer, assignee) ──< ticket_comments, ticket_events
organisation_memberships ──< notifications
organisations ──< ai_usage_records
```
Every arrow into a tenant table is a **composite FK including organisationId**. CHECKs: invitations staff-only; resolved/closed tickets have `resolvedAt`.
Indexes: tickets by (org,status,priority), (org,assignee), (org,customer), (org,updatedAt); documents by (org,status), (org,category); HNSW on embeddings.
Retention: memberships soft-removed; tickets/audit never cascade-deleted (Restrict); document deletion cascades to chunks.
