import type { Prisma } from "@supportflow/db";

export interface AuditEntry {
  organisationId?: string | null;
  actorId?: string | null;
  action: string;
  targetType?: string;
  targetId?: string;
  metadata?: Prisma.InputJsonValue;
}

/**
 * Takes a transaction client so the audit row commits or rolls back together with
 * the action it describes. Never put secrets (passwords, raw tokens) in metadata.
 */
export async function writeAudit(db: Prisma.TransactionClient, entry: AuditEntry): Promise<void> {
  await db.auditLog.create({
    data: {
      organisationId: entry.organisationId ?? null,
      actorId: entry.actorId ?? null,
      action: entry.action,
      targetType: entry.targetType ?? null,
      targetId: entry.targetId ?? null,
      metadata: entry.metadata ?? undefined,
    },
  });
}
