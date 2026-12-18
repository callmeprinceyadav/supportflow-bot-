export interface Chunk {
  /** 1-based page the text came from (PDF only; null for Word files, web pages and FAQs). Chunks never span pages, so a citation like "p. 3" is exact. */
  pageNumber: number | null;
  /** 0-based position within the document, in reading order. */
  index: number;
  text: string;
}

export interface ChunkOptions {
  /** Target size in characters (~4 chars per token, so 1400 ≈ 350 tokens). */
  targetChars: number;
  /** How much of the previous chunk is repeated at the start of the next one (so a sentence cut at a boundary survives intact in one chunk). */
  overlapChars: number;
  /** Anything shorter is dropped (page numbers, stray headers) unless it is the only chunk on its page. */
  minChars: number;
}

export const DEFAULT_CHUNK_OPTIONS: ChunkOptions = { targetChars: 1400, overlapChars: 200, minChars: 25 };

/** Postgres text columns reject NUL (\u0000); PDFs sometimes contain it or other control characters. */
export function cleanText(raw: string): string {
  return raw
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "") // control chars except \t \n \r
    .replace(/\r\n?/g, "\n")
    .replace(/(\p{L})-\n(\p{L})/gu, "$1$2") // re-join words hyphenated across a line break ("exam-\nple")
    .replace(/[ \t ]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .trim();
}

/**
 * pdf text arrives as hard-wrapped lines with no blank lines between paragraphs. We rebuild paragraphs:
 * a SHORT line that doesn't end in sentence punctuation looks like a heading and starts a new paragraph; other lines are joined.
 */
function toParagraphs(text: string): string[] {
  const paragraphs: string[] = [];
  let current = "";
  const flush = () => { if (current.trim()) paragraphs.push(current.trim()); current = ""; };
  for (const line of text.split("\n")) {
    const l = line.trim();
    if (!l) { flush(); continue; }
    const looksLikeHeading = l.length < 60 && !/[.,;:!?]$/.test(l);
    if (looksLikeHeading) { flush(); current = l; continue; } // heading stays glued to the paragraph that follows it
    current = current ? `${current} ${l}` : l;
  }
  flush();
  return paragraphs;
}

/** Break an over-long paragraph at sentence ends, then (last resort) at spaces, so no piece exceeds `max`. */
function splitLong(paragraph: string, max: number): string[] {
  if (paragraph.length <= max) return [paragraph];
  const pieces: string[] = [];
  for (const sentence of paragraph.split(/(?<=[.!?])\s+/)) {
    if (sentence.length <= max) { pieces.push(sentence); continue; }
    let rest = sentence;
    while (rest.length > max) {
      let cut = rest.lastIndexOf(" ", max);
      if (cut < max * 0.5) cut = max; // no usable space: hard cut
      pieces.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) pieces.push(rest);
  }
  return pieces;
}

/** The tail of `text` (at most `n` chars), starting at a word boundary. */
function tail(text: string, n: number): string {
  if (n <= 0 || text.length <= n) return n <= 0 ? "" : text;
  const slice = text.slice(text.length - n);
  const space = slice.indexOf(" ");
  return space === -1 ? slice : slice.slice(space + 1);
}

export function chunkPage(rawText: string, opts: ChunkOptions = DEFAULT_CHUNK_OPTIONS): string[] {
  const text = cleanText(rawText);
  if (!text) return [];
  const units = toParagraphs(text).flatMap((p) => splitLong(p, opts.targetChars));
  const chunks: string[] = [];
  let current = "";
  for (const unit of units) {
    if (current && current.length + 1 + unit.length > opts.targetChars) {
      chunks.push(current);
      const overlap = tail(current, opts.overlapChars);
      current = overlap ? `${overlap} ${unit}` : unit;
      // The overlap must never push a chunk far beyond the target.
      if (current.length > opts.targetChars + opts.overlapChars) current = unit;
    } else {
      current = current ? `${current} ${unit}` : unit;
    }
  }
  if (current) chunks.push(current);
  const kept = chunks.filter((c) => c.length >= opts.minChars);
  return kept.length > 0 ? kept : chunks.slice(0, 1); // a short page keeps its only chunk
}

export function chunkPages(pages: string[], opts: ChunkOptions = DEFAULT_CHUNK_OPTIONS, paged = true): Chunk[] {
  const out: Chunk[] = [];
  pages.forEach((text, i) => {
    for (const piece of chunkPage(text, opts)) out.push({ pageNumber: paged ? i + 1 : null, index: out.length, text: piece });
  });
  return out;
}
