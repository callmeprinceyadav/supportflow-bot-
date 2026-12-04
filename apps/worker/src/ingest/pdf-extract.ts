import { extractText, getDocumentProxy } from "unpdf";
import { MAX_PDF_PAGES } from "@supportflow/shared";
import { PermanentError } from "./errors.ts";

export interface ExtractedPdf { pages: string[]; pageCount: number }

/**
 * Text extraction for text-based PDFs. PDFs are UNTRUSTED input and parsers have had bugs, so this runs inside the
 * disposable child process (pdf-sandbox.ts), which enforces the time and memory limits; the worker never calls it directly.
 * Everything wrong with the FILE is a PermanentError (retrying cannot help).
 */
export async function extractPdfPages(buffer: Buffer): Promise<ExtractedPdf> {
  let pdf;
  try {
    // (Checked: the bundled pdf.js 6.5.x contains no eval / new Function code path and no isEvalSupported option, so there is nothing
    // to switch off. The real containment is process isolation: see pdf-sandbox.ts.)
    pdf = await getDocumentProxy(new Uint8Array(buffer), { verbosity: 0 }); // verbosity 0: no parser warnings on stderr
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "PasswordException") throw new PermanentError("This PDF is password-protected. Remove the password and upload it again.");
    throw new PermanentError("This file could not be read as a PDF (it may be corrupt).");
  }
  try {
    if (pdf.numPages > MAX_PDF_PAGES) throw new PermanentError(`This PDF has ${pdf.numPages} pages; the limit is ${MAX_PDF_PAGES}.`);
    const result = await extractText(pdf, { mergePages: false });
    const pages = (result.text as string[]).map((t) => t ?? "");
    if (pages.every((p) => p.trim().length === 0)) {
      throw new PermanentError("No text could be extracted. This looks like a scanned or image-only PDF; OCR is not supported yet.");
    }
    return { pages, pageCount: pdf.numPages };
  } catch (err) {
    if (err instanceof PermanentError) throw err;
    throw new PermanentError("This PDF could not be read (it may be corrupt or unsupported).");
  } finally {
    await pdf.loadingTask.destroy().catch(() => undefined); // releases the parser and its memory
  }
}
