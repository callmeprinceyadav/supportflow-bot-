import { PDFDocument, StandardFonts } from "pdf-lib";

/**
 * TEST HELPER: builds a real, text-based PDF. Each array item is one page; "\n" starts a new line and
 * long lines are wrapped. (Standard fonts only: ASCII/Latin-1 text.) Imported via "@supportflow/integrations/testing".
 */
export async function makePdf(pages: string[]): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (const text of pages) {
    const page = pdf.addPage([595, 842]);
    let y = 800;
    const lines = text.split("\n").flatMap((l) => (l.length === 0 ? [""] : (l.match(/.{1,85}(\s|$)/g) ?? [l]).map((x) => x.trimEnd())));
    for (const line of lines) {
      if (y < 40) break; // a page holds ~60 lines; tests use shorter pages
      page.drawText(line, { x: 40, y, size: 11, font });
      y -= 13;
    }
  }
  return Buffer.from(await pdf.save());
}

/** A valid PDF with pages but no text (stands in for a scanned document). */
export async function makeBlankPdf(pageCount = 2): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  for (let i = 0; i < pageCount; i++) pdf.addPage([595, 842]);
  return Buffer.from(await pdf.save());
}
