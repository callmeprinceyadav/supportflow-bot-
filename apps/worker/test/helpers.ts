import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pino } from "pino";
import { createPrismaClient, type PrismaClient } from "@supportflow/db";
import { HashEmbeddingProvider, LocalStorage, type EmbeddingProvider } from "@supportflow/integrations";
import type { IngestDeps } from "../src/ingest/process-document.ts";

export interface Env {
  prisma: PrismaClient;
  deps: IngestDeps;
  storageDir: string;
  close: () => Promise<void>;
}

export async function setup(embedder: EmbeddingProvider = new HashEmbeddingProvider(768)): Promise<Env> {
  const url = process.env.DATABASE_URL_TEST;
  if (!url || !/test/.test(new URL(url).pathname)) throw new Error("DATABASE_URL_TEST must be set and contain 'test'"); // tests TRUNCATE
  const prisma = createPrismaClient(url);
  await prisma.$executeRawUnsafe(`TRUNCATE users, organisations, audit_logs RESTART IDENTITY CASCADE`);
  const storageDir = await mkdtemp(path.join(tmpdir(), "sf-worker-test-"));
  return {
    prisma, storageDir,
    deps: { prisma, storage: new LocalStorage(storageDir), embedder, logger: pino({ level: "silent" }) },
    close: async () => { await prisma.$disconnect(); await rm(storageDir, { recursive: true, force: true }); },
  };
}

/** Creates an org with an admin and returns ids (rows written directly, no API involved). */
export async function makeOrg(prisma: PrismaClient, name = "Org") {
  const org = await prisma.organisation.create({ data: { name, slug: `${name.toLowerCase().replace(/\W+/g, "-")}-${randomUUID().slice(0, 6)}` } });
  const admin = await prisma.user.create({ data: { email: `${randomUUID()}@t.co`, name: "Admin", passwordHash: "x" } });
  await prisma.organisationMembership.create({ data: { organisationId: org.id, userId: admin.id, role: "ADMIN" } });
  return { org, admin };
}

/** Stores `pdf` and creates the UPLOADED document row, exactly as the API would. */
export async function addDocument(env: Env, orgId: string, adminId: string, pdf: Buffer, title = "Policy") {
  const storageKey = `${orgId}/${randomUUID()}.pdf`;
  await env.deps.storage.put(storageKey, pdf);
  return env.prisma.knowledgeDocument.create({
    data: { organisationId: orgId, uploadedById: adminId, title, originalFilename: `${title}.pdf`, storageKey, mimeType: "application/pdf", sizeBytes: pdf.length, checksum: createHash("sha256").update(pdf).digest("hex") },
  });
}

export const job = (documentId: string, version = 1, attemptsMade = 0, attempts = 4) => ({ data: { documentId, version }, attemptsMade, opts: { attempts } });

// ───────────── Phase 15: Word files, web pages, FAQs ─────────────
import { zipSync, strToU8 } from "fflate";
import type { DocumentSource } from "@supportflow/db";

/** A minimal but valid .docx: `bodyXml` goes inside <w:body>. */
export function makeDocx(bodyXml: string, extra: Record<string, Uint8Array> = {}): Buffer {
  const doc = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bodyXml}</w:body></w:document>`;
  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(`<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>`),
    "word/document.xml": strToU8(doc), ...extra,
  };
  return Buffer.from(zipSync(files));
}
export const docxPara = (text: string, style?: string, list = false) =>
  `<w:p><w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ""}${list ? `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>` : ""}</w:pPr><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;

/** Creates an UPLOADED document of any source, exactly as the API would (the stored file is `data`). */
export async function addSource(env: Env, orgId: string, adminId: string, source: DocumentSource, data: Buffer, extra: { title?: string; sourceUrl?: string } = {}) {
  const ext = { PDF: "pdf", DOCX: "docx", TEXT: "txt", FAQ: "faq.json", WEB: "url.txt" }[source];
  const storageKey = `${orgId}/${randomUUID()}.${ext}`;
  await env.deps.storage.put(storageKey, data);
  return env.prisma.knowledgeDocument.create({
    data: { organisationId: orgId, uploadedById: adminId, title: extra.title ?? `${source} doc`, originalFilename: `file.${ext}`, storageKey, mimeType: "application/octet-stream", sizeBytes: data.length,
      checksum: createHash("sha256").update(data).update(randomUUID()).digest("hex"), sourceType: source, sourceUrl: extra.sourceUrl ?? null },
  });
}
