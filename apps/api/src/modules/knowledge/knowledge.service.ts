import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@supportflow/db";
import { normaliseWebUrl, UnsafeUrlError } from "@supportflow/integrations";
import { faqItemsSchema, MAX_UPLOAD_BYTES, type DocumentSource, type FaqInput, type FaqItem, type ListDocumentsQuery, type WebPageInput } from "@supportflow/shared";
import type { AppContext } from "../../lib/context.ts";
import { writeAudit } from "../../lib/audit.ts";
import { AppError, conflict, isUniqueViolation, notFound } from "../../lib/errors.ts";
import { escapeLike } from "../../lib/sql.ts";
import type { Scope } from "../../lib/scope.ts";

export interface UploadedFile { buffer: Buffer; originalname: string }
export interface UploadFields { title?: string | undefined; category?: string | undefined }

const PDF_MAGIC = "%PDF-";
const ZIP_MAGIC = "PK\u0003\u0004";
const MAX_WEB_PAGES = 100;

/** What each kind of upload is stored as. */
const FILE_KINDS = {
  PDF: { ext: "pdf", mime: "application/pdf" },
  DOCX: { ext: "docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
  TEXT: { ext: "txt", mime: "text/plain" },
} as const satisfies Record<string, { ext: string; mime: string }>;
type FileSource = keyof typeof FILE_KINDS;

/** Strip any path the browser sent, control characters and absurd lengths. Used for DISPLAY only; never as a file path. */
export function cleanFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "document.pdf";
  return base.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200) || "document.pdf";
}
const titleFromFilename = (name: string) => cleanFilename(name).replace(/\.(pdf|docx|txt|md)$/i, "").slice(0, 200) || "Untitled";

/**
 * We trust the CONTENT, not what the client claims: the claimed MIME type and the file extension are client-controlled.
 * The extension only chooses WHICH check applies; the bytes must then match it (a real PDF starts with "%PDF-", a real .docx is a
 * zip, text has no NUL bytes). Whether the file is a *safe/parsable* one is the worker's problem, which parses outside the web process.
 */
export function validateUpload(file: UploadedFile): FileSource {
  if (!file.buffer || file.buffer.length === 0) throw new AppError(400, "EMPTY_FILE", "The file is empty");
  if (file.buffer.length > MAX_UPLOAD_BYTES) throw new AppError(413, "FILE_TOO_LARGE", `Files can be at most ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
  const name = file.originalname;
  const head = file.buffer.subarray(0, 8).toString("latin1");
  if (/\.pdf$/i.test(name)) {
    if (!head.startsWith(PDF_MAGIC)) throw new AppError(415, "UNSUPPORTED_TYPE", "This does not look like a PDF file");
    return "PDF";
  }
  if (/\.docx$/i.test(name)) {
    if (!head.startsWith(ZIP_MAGIC)) throw new AppError(415, "UNSUPPORTED_TYPE", "This does not look like a Word (.docx) file");
    return "DOCX";
  }
  if (/\.(txt|md)$/i.test(name)) {
    if (file.buffer.subarray(0, 8192).includes(0)) throw new AppError(415, "UNSUPPORTED_TYPE", "This does not look like a text file");
    return "TEXT";
  }
  if (/\.doc$/i.test(name)) throw new AppError(415, "UNSUPPORTED_TYPE", "Old .doc files are not supported. Save the file as .docx and upload it again");
  throw new AppError(415, "UNSUPPORTED_TYPE", "Supported files are PDF, Word (.docx), and text (.txt or .md)");
}

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

const docSelect = {
  id: true, title: true, originalFilename: true, category: true, sourceType: true, sourceUrl: true, status: true, errorMessage: true, pageCount: true,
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
  const source = validateUpload(file);
  const kind = FILE_KINDS[source];
  const checksum = sha256(file.buffer);
  await assertNotDuplicate(ctx, scope.organisationId, checksum);

  // File first, row second: a crash leaves at worst an orphan file, never a row pointing at nothing.
  const storageKey = `${scope.organisationId}/${randomUUID()}.${kind.ext}`;
  await ctx.storage.put(storageKey, file.buffer);
  let doc: DocRow;
  try {
    doc = await ctx.prisma.$transaction(async (tx) => {
      const d = await tx.knowledgeDocument.create({
        data: {
          organisationId: scope.organisationId, uploadedById: scope.userId, storageKey, checksum, mimeType: kind.mime, sizeBytes: file.buffer.length, sourceType: source,
          originalFilename: cleanFilename(file.originalname), title: fields.title ?? titleFromFilename(file.originalname), category: fields.category ?? null,
        },
        select: docSelect,
      });
      await writeAudit(tx, { organisationId: scope.organisationId, actorId: scope.userId, action: "document.uploaded", targetType: "document", targetId: d.id, metadata: { sizeBytes: file.buffer.length, source } });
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
  const source = validateUpload(file);
  const kind = FILE_KINDS[source];
  const existing = await ctx.prisma.knowledgeDocument.findFirst({ where: { id, organisationId: scope.organisationId }, select: { id: true, storageKey: true, checksum: true, sourceType: true } });
  if (!existing) throw notFound("Document not found");
  if (existing.sourceType === "FAQ") throw conflict("WRONG_SOURCE", "This is a FAQ. Change its questions with Edit questions instead of uploading a file");
  if (existing.sourceType === "WEB") throw conflict("WRONG_SOURCE", "This is a web page. Use Refresh to read it again, or delete it and add another address");
  const checksum = sha256(file.buffer);
  if (checksum === existing.checksum) throw conflict("SAME_FILE", "This is the same file that is already uploaded");
  await assertNotDuplicate(ctx, scope.organisationId, checksum, id);

  const storageKey = `${scope.organisationId}/${randomUUID()}.${kind.ext}`;
  await ctx.storage.put(storageKey, file.buffer);
  let doc: DocRow;
  try {
    doc = await ctx.prisma.$transaction(async (tx) => {
      const d = await tx.knowledgeDocument.update({
        // version+1 invalidates any job still running for the old file (the worker checks the version before it swaps chunks).
        where: { id },
        data: { storageKey, checksum, sizeBytes: file.buffer.length, sourceType: source, mimeType: kind.mime, originalFilename: cleanFilename(file.originalname), status: "UPLOADED", errorMessage: null, pageCount: null, version: { increment: 1 } },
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

// ───────────── Phase 15: web pages and FAQs ─────────────

/** Adds a web page by address. The page is fetched LATER, by the worker (never while the administrator waits, never by this process). */
export async function createWebDocument(ctx: AppContext, scope: Scope, input: WebPageInput) {
  let address: string;
  try { address = normaliseWebUrl(input.url); } catch (e) {
    if (e instanceof UnsafeUrlError) throw new AppError(400, "INVALID_URL", e.message);
    throw e;
  }
  const checksum = sha256(Buffer.from(`web:${address}`));
  await assertNotDuplicate(ctx, scope.organisationId, checksum);
  if ((await ctx.prisma.knowledgeDocument.count({ where: { organisationId: scope.organisationId, sourceType: "WEB" } })) >= MAX_WEB_PAGES) {
    throw conflict("TOO_MANY_PAGES", `You can add up to ${MAX_WEB_PAGES} web pages. Delete some you no longer need first`);
  }
  const url = new URL(address);
  const title = input.title ?? `${url.hostname}${url.pathname === "/" ? "" : url.pathname}`.slice(0, 200);
  const storageKey = `${scope.organisationId}/${randomUUID()}.url.txt`; // a note of the address (every document has a stored file); the page itself is fetched, not stored
  await ctx.storage.put(storageKey, Buffer.from(address));
  let doc: DocRow;
  try {
    doc = await ctx.prisma.$transaction(async (tx) => {
      const d = await tx.knowledgeDocument.create({
        data: { organisationId: scope.organisationId, uploadedById: scope.userId, storageKey, checksum, mimeType: "text/html", sizeBytes: address.length, sourceType: "WEB", sourceUrl: address,
          originalFilename: url.hostname.slice(0, 200), title, category: input.category ?? null },
        select: docSelect,
      });
      await writeAudit(tx, { organisationId: scope.organisationId, actorId: scope.userId, action: "document.web_added", targetType: "document", targetId: d.id, metadata: { host: url.hostname } });
      return d;
    });
  } catch (err) {
    await ctx.storage.delete(storageKey).catch(() => undefined);
    if (isUniqueViolation(err)) throw conflict("DUPLICATE_DOCUMENT", "This web page is already in your knowledge base");
    throw err;
  }
  await enqueue(ctx, doc.id, doc.version);
  return view(doc);
}

const faqBytes = (items: FaqItem[]) => Buffer.from(JSON.stringify({ items: items.map((i) => ({ question: i.question, answer: i.answer })) }));

export async function createFaq(ctx: AppContext, scope: Scope, input: FaqInput) {
  const bytes = faqBytes(input.items);
  const checksum = sha256(bytes);
  await assertNotDuplicate(ctx, scope.organisationId, checksum);
  const storageKey = `${scope.organisationId}/${randomUUID()}.faq.json`;
  await ctx.storage.put(storageKey, bytes);
  let doc: DocRow;
  try {
    doc = await ctx.prisma.$transaction(async (tx) => {
      const d = await tx.knowledgeDocument.create({
        data: { organisationId: scope.organisationId, uploadedById: scope.userId, storageKey, checksum, mimeType: "application/json", sizeBytes: bytes.length, sourceType: "FAQ",
          originalFilename: "FAQ", title: input.title, category: input.category ?? null },
        select: docSelect,
      });
      await writeAudit(tx, { organisationId: scope.organisationId, actorId: scope.userId, action: "document.faq_created", targetType: "document", targetId: d.id, metadata: { questions: input.items.length } });
      return d;
    });
  } catch (err) {
    await ctx.storage.delete(storageKey).catch(() => undefined);
    if (isUniqueViolation(err)) throw conflict("DUPLICATE_DOCUMENT", "A FAQ with exactly these questions already exists");
    throw err;
  }
  await enqueue(ctx, doc.id, doc.version);
  return view(doc);
}

async function faqDocument(ctx: AppContext, scope: Scope, id: string) {
  const d = await ctx.prisma.knowledgeDocument.findFirst({ where: { id, organisationId: scope.organisationId }, select: { id: true, storageKey: true, checksum: true, sourceType: true } });
  if (!d) throw notFound("Document not found");
  if (d.sourceType !== "FAQ") throw conflict("WRONG_SOURCE", "This document is not a FAQ");
  return d;
}

export async function getFaqItems(ctx: AppContext, scope: Scope, id: string): Promise<{ items: FaqItem[] }> {
  const d = await faqDocument(ctx, scope, id);
  try { return { items: faqItemsSchema.parse(JSON.parse((await ctx.storage.get(d.storageKey)).toString("utf8"))).items }; }
  catch { throw new AppError(500, "FAQ_UNREADABLE", "The stored questions could not be read"); }
}

/** Replaces all the questions of a FAQ. Same swap as replacing a file: the old text stays searchable until the new text is ready. */
export async function replaceFaqItems(ctx: AppContext, scope: Scope, id: string, items: FaqItem[]) {
  const existing = await faqDocument(ctx, scope, id);
  const bytes = faqBytes(items);
  const checksum = sha256(bytes);
  if (checksum === existing.checksum) throw conflict("SAME_FILE", "These questions are the same as the ones already saved");
  await assertNotDuplicate(ctx, scope.organisationId, checksum, id);
  const storageKey = `${scope.organisationId}/${randomUUID()}.faq.json`;
  await ctx.storage.put(storageKey, bytes);
  let doc: DocRow;
  try {
    doc = await ctx.prisma.$transaction(async (tx) => {
      const d = await tx.knowledgeDocument.update({
        where: { id }, data: { storageKey, checksum, sizeBytes: bytes.length, status: "UPLOADED", errorMessage: null, pageCount: null, version: { increment: 1 } }, select: docSelect,
      });
      await writeAudit(tx, { organisationId: scope.organisationId, actorId: scope.userId, action: "document.faq_updated", targetType: "document", targetId: id, metadata: { questions: items.length, version: d.version } });
      return d;
    });
  } catch (err) {
    await ctx.storage.delete(storageKey).catch(() => undefined);
    if (isUniqueViolation(err)) throw conflict("DUPLICATE_DOCUMENT", "A FAQ with exactly these questions already exists");
    throw err;
  }
  await ctx.storage.delete(existing.storageKey).catch(() => undefined);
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
