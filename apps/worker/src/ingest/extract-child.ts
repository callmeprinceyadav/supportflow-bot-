/**
 * Entry point of the DISPOSABLE process that parses one untrusted file: bytes in on stdin, one JSON document out on stdout.
 * argv[2] says what the bytes are ("pdf" | "docx" | "html" | "text"). It runs with no secrets in its environment
 * (see pdf-sandbox.ts) and can be killed at any moment without affecting the worker.
 */
import { PermanentError } from "./errors.ts";
import { extractSource, type SourceKind } from "./source-extract.ts";

const KINDS = ["pdf", "docx", "html", "text"];
const kind = (KINDS.includes(process.argv[2] ?? "") ? process.argv[2] : "pdf") as SourceKind;
const chunks: Buffer[] = [];
for await (const c of process.stdin) chunks.push(c as Buffer);
let result: unknown;
try {
  const r = await extractSource(kind, Buffer.concat(chunks));
  result = { ok: true, pages: r.pages, pageCount: r.pageCount, paged: r.paged };
} catch (err) {
  // Only messages WE wrote (PermanentError) are passed on; anything else is reduced to a generic sentence.
  result = { ok: false, message: err instanceof PermanentError ? err.message : "This file could not be read safely." };
}
process.stdout.write(JSON.stringify(result), () => process.exit(0));
