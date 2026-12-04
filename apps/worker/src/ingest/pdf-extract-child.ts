/**
 * Entry point of the DISPOSABLE process that parses one untrusted PDF: bytes in on stdin, one JSON document out on stdout.
 * It runs with no secrets in its environment (see pdf-sandbox.ts) and can be killed at any moment without affecting the worker.
 */
import { PermanentError } from "./errors.ts";
import { extractPdfPages } from "./pdf-extract.ts";

const chunks: Buffer[] = [];
for await (const c of process.stdin) chunks.push(c as Buffer);
let result: unknown;
try {
  const r = await extractPdfPages(Buffer.concat(chunks));
  result = { ok: true, pages: r.pages, pageCount: r.pageCount };
} catch (err) {
  // Only messages WE wrote (PermanentError) are passed on; anything else is reduced to a generic sentence.
  result = { ok: false, message: err instanceof PermanentError ? err.message : "This PDF could not be read safely." };
}
process.stdout.write(JSON.stringify(result), () => process.exit(0));
