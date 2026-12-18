import { z } from "zod";

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_PDF_PAGES = 500;

/** What an administrator can add to the knowledge base (Phase 15). */
export const documentSourceSchema = z.enum(["PDF", "DOCX", "TEXT", "FAQ", "WEB"]);
export type DocumentSource = z.infer<typeof documentSourceSchema>;
/** File extensions accepted by the upload form, per source. (.doc, the old Word format, is deliberately not supported.) */
export const UPLOAD_EXTENSIONS = { PDF: [".pdf"], DOCX: [".docx"], TEXT: [".txt", ".md"] } as const;
export const UPLOAD_ACCEPT = ".pdf,.docx,.txt,.md";
/** The most text kept from one Word file or web page (characters). Longer sources are refused, not silently cut. */
export const MAX_SOURCE_CHARS = 3_000_000;
/** Largest web page that is downloaded (bytes, after decompression). */
export const MAX_WEB_BYTES = 5 * 1024 * 1024;

export const documentStatusSchema = z.enum(["UPLOADED", "PROCESSING", "READY", "FAILED"]);
export type DocumentStatus = z.infer<typeof documentStatusSchema>;

const category = z.string().trim().min(1).max(50);

export const listDocumentsQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  category: category.optional(),
  status: documentStatusSchema.optional(),
  page: z.coerce.number().int().min(1).max(10000).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
});
export type ListDocumentsQuery = z.infer<typeof listDocumentsQuerySchema>;

// multipart text fields arrive as strings; empty string means "not provided"
const optionalText = (max: number) => z.string().trim().max(max).transform((v) => (v === "" ? undefined : v)).optional();
export const uploadFieldsSchema = z.object({ title: optionalText(200), category: optionalText(50) });
export const updateDocumentSchema = z
  .object({ title: z.string().trim().min(1).max(200).optional(), category: category.nullable().optional() })
  .refine((v) => v.title !== undefined || v.category !== undefined, { message: "Nothing to update" });

/** Background job contract between the API (producer) and the worker (consumer). */
export const INGEST_QUEUE = "document-ingestion";
export const INGEST_JOB = "ingest";
export interface IngestJobData { documentId: string; version: number }
/**
 * Stable per (document, version): adding the same job twice while it is waiting/active is ignored by BullMQ,
 * which makes "enqueue" safe to call repeatedly (retries, sweeper, double clicks).
 */
/** How every ingest job is enqueued (API on upload, worker's sweeper on recovery): retried with backoff, Postgres is the record, so the queue keeps nothing. */
export const INGEST_JOB_OPTIONS = { attempts: 4, backoff: { type: "exponential" as const, delay: 5000 }, removeOnComplete: true, removeOnFail: true };
export const ingestJobId = (documentId: string, version: number) => `${documentId}-v${version}`;


// ───────────── Phase 15: web pages and FAQs ─────────────
export const MAX_FAQ_ITEMS = 200;
export const faqItemSchema = z.object({
  question: z.string().trim().min(3).max(300),
  answer: z.string().trim().min(1).max(4000),
});
export type FaqItem = z.infer<typeof faqItemSchema>;
export const faqSchema = z.object({
  title: z.string().trim().min(1).max(200),
  category: category.nullable().optional(),
  items: z.array(faqItemSchema).min(1).max(MAX_FAQ_ITEMS),
});
export type FaqInput = z.infer<typeof faqSchema>;
/** Replacing the questions of an existing FAQ (the title and category are edited with the normal "Edit"). */
export const faqItemsSchema = z.object({ items: faqSchema.shape.items });

export const webPageSchema = z.object({
  url: z.string().trim().min(8).max(2000),
  title: z.string().trim().min(1).max(200).optional(),
  category: category.nullable().optional(),
});
export type WebPageInput = z.infer<typeof webPageSchema>;
