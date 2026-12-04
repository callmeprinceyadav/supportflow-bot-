import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@supportflow/db";
import { MAX_UPLOAD_BYTES, type ListDocumentsQuery } from "@supportflow/shared";
import type { AppContext } from "../../lib/context.ts";
import { writeAudit } from "../../lib/audit.ts";
import { AppError, conflict, isUniqueViolation, notFound } from "../../lib/errors.ts";
import { escapeLike } from "../../lib/sql.ts";
import type { Scope } from "../../lib/scope.ts";

export interface UploadedFile { buffer: Buffer; originalname: string }
export interface UploadFields { title?: string | undefined; category?: string | undefined }

const PDF_MAGIC = "%PDF-";

/** Strip any path the browser sent, control characters and absurd lengths. Used for DISPLAY only; never as a file path. */
export function cleanFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "document.pdf";
  return base.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200) || "document.pdf";
}
const titleFromFilename = (name: string) => cleanFilename(name).replace(/\.pdf$/i, "").slice(0, 200) || "Untitled";

/**
 * We trust the CONTENT, not what the client claims: the claimed MIME type and the file extension are
 * client-controlled. A real PDF starts with "%PDF-". (Whether it is a *safe/parsable* PDF is the worker's problem,
 * which runs the parser outside the web process.)
 */
export function validatePdf(file: UploadedFile): void {
  if (!file.buffer || file.buffer.length === 0) throw new AppError(400, "EMPTY_FILE", "The file is empty");
  if (file.buffer.length > MAX_UPLOAD_BYTES) throw new AppError(413, "FILE_TOO_LARGE", `Files can be at most ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
  if (!/\.pdf$/i.test(file.originalname)) throw new AppError(415, "UNSUPPORTED_TYPE", "Only PDF files are supported");
  if (file.buffer.subarray(0, PDF_MAGIC.length).toString("latin1") !== PDF_MAGIC) {
    throw new AppError(415, "UNSUPPORTED_TYPE", "This does not look like a PDF file");
  }
}

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

const docSelect = {
  id: true, title: true, originalFilename: true, category: true, status: true, errorMessage: true, pageCount: true,
  sizeBytes: true, version: true, embeddingModel: true, createdAt: true, updatedAt: true, processedAt: true,
  uploadedBy: { select: { name: true } },
  _count: { select: { chunks: true } },
} satisfies Prisma.KnowledgeDocumentSelect;
type DocRow = Prisma.KnowledgeDocumentGetPayload<{ select: typeof docSelect }>;

/** storageKey and checksum are internal: never sent to the browser. */
function view({ uploadedBy, _count, ...d }: DocRow) {
  return { ...d, uploadedBy: uploadedBy.name, chunkCount: _count.chunks };
}

/** If Redis is down the file and row are already saved: the worker's sweeper will pick the document up later. */
async function enqueue(ctx: AppContext, documentId: string, version: number): Promise<void> {
  try {
    await ctx.jobs.enqueueIngest(documentId, version);
  } catch (err) {
    ctx.logger.warn({ documentId, err: err instanceof Error ? err.message : String(err) }, "could not enqueue ingestion; sweeper will retry");
  }
}

async function assertNotDuplicate(ctx: AppContext, organisationId: string, checksum: string, exceptId?: string) {
  const dup = await ctx.prisma.knowledgeDocument.findUnique({ where: { organisationId_checksum: { organisationId, checksum } }, select: { id: true, title: true } });
  if (dup && dup.id !== exceptId) throw conflict("DUPLICATE_DOCUMENT", `This exact file is already in your knowledge base as "${dup.title}"`);
}

export async function createDocument(ctx: AppContext, scope: Scope, file: UploadedFile, fields: UploadFields) {
  validatePdf(file);
  const checksum = sha256(file.buffer);
  await assertNotDuplicate(ctx, scope.organisationId, checksum);

  // File first, row second: a crash leaves at worst an orphan file, never a row pointing at nothing.
  const storageKey = `${scope.organisationId}/${randomUUID()}.pdf`;
  await ctx.storage.put(storageKey, file.buffer);
  let doc: DocRow;
  try {
    doc = await ctx.prisma.$transaction(async (tx) => {
      const d = await tx.knowledgeDocument.create({
        data: {
          organisationId: scope.organisationId, uploadedById: scope.userId, storageKey, checksum, mimeType: "application/pdf", sizeBytes: file.buffer.length,
          originalFilename: cleanFilename(file.originalname), title: fields.title ?? titleFromFilename(file.originalname), category: fields.category ?? null,
        },
        select: docSelect,
      });
      await writeAudit(tx, { organisationId: scope.organisationId, actorId: scope.userId, action: "document.uploaded", targetType: "document", targetId: d.id, metadata: { sizeBytes: file.buffer.length } });
      return d;
    });
  } catch (err) {
    await ctx.storage.delete(storageKey).catch(() => undefined);
    if (isUniqueViolation(err)) throw conflict("DUPLICATE_DOCUMENT", "This exact file is already in your knowledge base"); // lost a race with an identical upload
    throw err;
  }
  await enqueue(ctx, doc.id, doc.version);
  return view(doc);
}

export async function replaceDocument(ctx: AppContext, scope: Scope, id: string, file: UploadedFile) {
  validatePdf(file);
  const existing = await ctx.prisma.knowledgeDocument.findFirst({ where: { id, organisationId: scope.organisationId }, select: { id: true, storageKey: true, checksum: true } });
  if (!existing) throw notFound("Document not found");
  const checksum = sha256(file.buffer);
  if (checksum === existing.checksum) throw conflict("SAME_FILE", "This is the same file that is already uploaded");
  await assertNotDuplicate(ctx, scope.organisationId, checksum, id);

  const storageKey = `${scope.organisationId}/${randomUUID()}.pdf`;
  await ctx.storage.put(storageKey, file.buffer);
  let doc: DocRow;
  try {
    doc = await ctx.prisma.$transaction(async (tx) => {
      const d = await tx.knowledgeDocument.update({
        // version+1 invalidates any job still running for the old file (the worker checks the version before it swaps chunks).
        where: { id },
        data: { storageKey, checksum, sizeBytes: file.buffer.length, originalFilename: cleanFilename(file.originalname), status: "UPLOADED", errorMessage: null, pageCount: null, version: { increment: 1 } },
        select: docSelect,
      });
      await writeAudit(tx, { organisationId: scope.organisationId, actorId: scope.userId, action: "document.replaced", targetType: "document", targetId: id, metadata: { version: d.version } });
      return d;
    });
  } catch (err) {
    await ctx.storage.delete(storageKey).catch(() => undefined);
    if (isUniqueViolation(err)) throw conflict("DUPLICATE_DOCUMENT", "This exact file is already in your knowledge base");
    throw err;
  }
  await ctx.storage.delete(existing.storageKey).catch(() => undefined); // old chunks stay searchable until the new ones replace them
  await enqueue(ctx, doc.id, doc.version);
  return view(doc);
}

/** Re-run extraction + embedding for the same file (after a failure, or after switching embedding model). */
export async function reprocessDocument(ctx: AppContext, scope: Scope, id: string) {
  const d = await ctx.prisma.knowledgeDocument.findFirst({ where: { id, organisationId: scope.organisationId }, select: { id: true, status: true, version: true } });
  if (!d) throw notFound("Document not found");
  if (d.status === "UPLOADED" || d.status === "PROCESSING") throw conflict("BUSY", "This document is already being processed");
  const updated = await ctx.prisma.$transaction(async (tx) => {
    const u = await tx.knowledgeDocument.update({ where: { id }, data: { status: "UPLOADED", errorMessage: null }, select: docSelect });
    await writeAudit(tx, { organisationId: scope.organisationId, actorId: scope.userId, action: "document.reprocess_requested", targetType: "document", targetId: id });
    return u;
  });
  await enqueue(ctx, updated.id, updated.version);
  return view(updated);
}

export async function deleteDocument(ctx: AppContext, scope: Scope, id: string): Promise<void> {
  const d = await ctx.prisma.knowledgeDocument.findFirst({ where: { id, organisationId: scope.organisationId }, select: { id: true, storageKey: true, title: true } });
  if (!d) throw notFound("Document not found");
  await ctx.prisma.$transaction(async (tx) => {
    await tx.knowledgeDocument.delete({ where: { id } }); // chunks go with it (ON DELETE CASCADE)
    await writeAudit(tx, { organisationId: scope.organisationId, actorId: scope.userId, action: "document.deleted", targetType: "document", targetId: id, metadata: { title: d.title } });
  });
  await ctx.storage.delete(d.storageKey).catch((err) => ctx.logger.warn({ id, err: String(err) }, "could not delete stored file"));
}

export async function updateDocument(ctx: AppContext, scope: Scope, id: string, patch: { title?: string | undefined; category?: string | null | undefined }) {
  const { count } = await ctx.prisma.knowledgeDocument.updateMany({
    where: { id, organisationId: scope.organisationId },
    data: { ...(patch.title !== undefined ? { title: patch.title } : {}), ...(patch.category !== undefined ? { category: patch.category } : {}) },
  });
  if (count === 0) throw notFound("Document not found");
  return getDocument(ctx, scope, id);
}

export async function getDocument(ctx: AppContext, scope: Scope, id: string) {
  const d = await ctx.prisma.knowledgeDocument.findFirst({ where: { id, organisationId: scope.organisationId }, select: docSelect });
  if (!d) throw notFound("Document not found");
  return view(d);
}


export async function listDocuments(ctx: AppContext, scope: Scope, q: ListDocumentsQuery) {
  const needle = q.q ? escapeLike(q.q) : undefined;
  const where: Prisma.KnowledgeDocumentWhereInput = {
    organisationId: scope.organisationId,
    ...(q.status ? { status: q.status } : {}),
    ...(q.category ? { category: q.category } : {}),
    // "Search uploaded documents": title, filename, category, or text inside the document.
    ...(needle ? { OR: [
      { title: { contains: needle, mode: "insensitive" } }, { originalFilename: { contains: needle, mode: "insensitive" } },
      { category: { contains: needle, mode: "insensitive" } }, { chunks: { some: { content: { contains: needle, mode: "insensitive" } } } },
    ] } : {}),
  };
  const [total, rows] = await Promise.all([
    ctx.prisma.knowledgeDocument.count({ where }),
    ctx.prisma.knowledgeDocument.findMany({ where, orderBy: { updatedAt: "desc" }, skip: (q.page - 1) * q.pageSize, take: q.pageSize, select: docSelect }),
  ]);
  return { total, page: q.page, pageSize: q.pageSize, items: rows.map(view) };
}

export async function listCategories(ctx: AppContext, scope: Scope): Promise<string[]> {
  const rows = await ctx.prisma.knowledgeDocument.groupBy({ by: ["category"], where: { organisationId: scope.organisationId, category: { not: null } } });
  return rows.map((r) => r.category!).sort((a, b) => a.localeCompare(b));
}
