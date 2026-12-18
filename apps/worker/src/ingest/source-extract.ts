import { unzipSync } from "fflate";
import { Parser } from "htmlparser2";
import { MAX_SOURCE_CHARS } from "@supportflow/shared";
import { PermanentError } from "./errors.ts";
import { extractPdfPages } from "./pdf-extract.ts";

export type SourceKind = "pdf" | "docx" | "html" | "text";
/** `paged`: the pages are real (PDF), so a citation may say "page 3". Everything else is one continuous text. */
export interface Extracted { pages: string[]; pageCount: number | null; paged: boolean }

/** Turns an UNTRUSTED file into text. Runs inside the disposable child process (pdf-sandbox.ts), never in the worker itself. */
export async function extractSource(kind: SourceKind, buffer: Buffer): Promise<Extracted> {
  if (kind === "pdf") { const r = await extractPdfPages(buffer); return { pages: r.pages, pageCount: r.pageCount, paged: true }; }
  const text = kind === "docx" ? docxText(buffer) : kind === "html" ? htmlText(buffer) : plainText(buffer);
  if (text.length > MAX_SOURCE_CHARS) throw new PermanentError(`This source has more text than can be indexed (limit ${(MAX_SOURCE_CHARS / 1_000_000).toFixed(0)} million characters).`);
  if (!text.trim()) {
    throw new PermanentError(kind === "docx" ? "No text was found in this Word file (it may contain only images)."
      : kind === "html" ? "No readable text was found on that page. Pages that build their content with JavaScript, or that need a login, cannot be read."
      : "This file contains no text.");
  }
  return { pages: [text], pageCount: null, paged: false };
}

// ───────────── plain text / Markdown ─────────────
export function plainText(buffer: Buffer): string {
  if (buffer.includes(0)) throw new PermanentError("This does not look like a text file.");
  try { return new TextDecoder("utf-8", { fatal: true }).decode(buffer).replace(/^﻿/, ""); }
  catch { throw new PermanentError("This text file is not UTF-8. Save it as UTF-8 and upload it again."); }
}

// ───────────── Word (.docx) ─────────────
const MAX_ZIP_ENTRIES = 5000;
const MAX_XML_BYTES = 80 * 1024 * 1024;

/**
 * A .docx is a zip file; the text is in word/document.xml. Zip files are a classic attack ("zip bomb": a few KB that inflate to
 * gigabytes), so ONLY that one entry is ever inflated, and only if the size it declares is within a limit. (If the declared size
 * lies, the inflater fails or the sandbox's memory limit stops it.) Macros, embedded objects and images are never touched.
 */
export function docxText(buffer: Buffer): string {
  if (buffer.length >= 8 && buffer.subarray(0, 4).toString("hex") === "d0cf11e0") {
    throw new PermanentError("This is an old-format (.doc) or password-protected Word file. Save it as .docx without a password and upload it again.");
  }
  let entries = 0, tooBig = false;
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(new Uint8Array(buffer), {
      filter: (f) => {
        if (++entries > MAX_ZIP_ENTRIES) throw new PermanentError("This Word file is not valid (too many parts).");
        if (f.name !== "word/document.xml") return false;
        if (f.originalSize > MAX_XML_BYTES) { tooBig = true; return false; }
        return true;
      },
    });
  } catch (e) {
    if (e instanceof PermanentError) throw e;
    throw new PermanentError("This file could not be read as a Word (.docx) document. It may be corrupt or password-protected.");
  }
  if (tooBig) throw new PermanentError("This Word file is too large or complex to process safely.");
  const xml = files["word/document.xml"];
  if (!xml) throw new PermanentError("This does not look like a Word (.docx) document.");
  return docxXmlToText(Buffer.from(xml).toString("utf8"));
}

/** Paragraphs, headings, list items and table rows ("a | b | c") of a document.xml. Tracked deletions and field codes are not text and are skipped. */
export function docxXmlToText(xml: string): string {
  type Para = { text: string; heading: boolean; list: boolean };
  const blocks: { text: string; heading: boolean }[] = [];
  const paras: Para[] = []; // a stack: text boxes hold paragraphs inside paragraphs
  let inText = false, cellDepth = 0;
  let cell: string[] = [], row: string[] = [];
  const parser = new Parser({
    onopentag(name, attrs) {
      switch (name) {
        case "w:p": paras.push({ text: "", heading: false, list: false }); break;
        case "w:pStyle": if (paras.length && /^(heading|title|subtitle)/i.test(attrs["w:val"] ?? "")) paras[paras.length - 1]!.heading = true; break;
        case "w:numPr": if (paras.length) paras[paras.length - 1]!.list = true; break;
        case "w:t": inText = true; break;
        case "w:tab": case "w:br": case "w:cr": if (paras.length) paras[paras.length - 1]!.text += " "; break;
        case "w:tc": cellDepth++; cell = []; break;
        case "w:tr": row = []; break;
      }
    },
    ontext(t) { if (inText && paras.length) paras[paras.length - 1]!.text += t; },
    onclosetag(name) {
      switch (name) {
        case "w:t": inText = false; break;
        case "w:p": {
          const p = paras.pop();
          const text = p?.text.replace(/\s+/g, " ").trim();
          if (!p || !text) break;
          if (cellDepth > 0) cell.push(text);
          else blocks.push({ text: p.list ? `- ${text}` : text, heading: p.heading });
          break;
        }
        case "w:tc": cellDepth = Math.max(0, cellDepth - 1); row.push(cell.join(" ")); cell = []; break;
        case "w:tr": { const line = row.filter(Boolean).join(" | "); if (line) blocks.push({ text: line, heading: false }); row = []; break; }
      }
    },
  }, { xmlMode: true, decodeEntities: true });
  parser.write(xml); parser.end();
  return assemble(blocks);
}

/** Blocks → text with blank lines between paragraphs; a heading stays glued to the paragraph after it (what the chunker expects). */
function assemble(blocks: { text: string; heading: boolean }[]): string {
  let out = "", afterHeading = false;
  for (const b of blocks) {
    out += (out === "" ? "" : afterHeading ? "\n" : "\n\n") + b.text;
    afterHeading = b.heading;
  }
  return out;
}

// ───────────── web pages (HTML) ─────────────
const SKIP = new Set(["script", "style", "noscript", "template", "svg", "iframe", "select", "button", "dialog", "head", "nav", "footer", "aside", "form", "canvas", "object", "embed", "audio", "video", "map"]);
const BLOCK = new Set(["p", "div", "li", "ul", "ol", "tr", "table", "tbody", "thead", "br", "hr", "section", "article", "main", "header", "blockquote", "pre", "dd", "dt", "dl", "figure", "figcaption", "details", "summary", "address"]);
const HEADING = /^h[1-6]$/;

function decodeHtml(buffer: Buffer): string {
  let label = "utf-8";
  if (buffer[0] === 0xff && buffer[1] === 0xfe) label = "utf-16le";
  else if (buffer[0] === 0xfe && buffer[1] === 0xff) label = "utf-16be";
  else {
    const m = /<meta[^>]+charset\s*=\s*["']?\s*([A-Za-z0-9_\-:.]+)/i.exec(buffer.subarray(0, 4096).toString("latin1"));
    if (m) label = m[1]!;
  }
  try { return new TextDecoder(label).decode(buffer); } catch { return new TextDecoder("utf-8").decode(buffer); }
}

/**
 * The readable text of a web page. Navigation, footers, forms, scripts, styles and anything hidden are dropped (hidden text is
 * where "instructions for the AI" are usually planted). If the page has a <main> or <article>, only that is used.
 */
export function htmlText(buffer: Buffer): string {
  type Block = { text: string; heading: boolean; main: boolean };
  const blocks: Block[] = [];
  const stack: { name: string; skip: boolean; main: boolean }[] = [];
  let skipDepth = 0, mainDepth = 0, cur = "";
  const flush = (heading = false) => {
    const text = cur.replace(/\s+/g, " ").replace(/(?: \| )+$/, "").trim();
    cur = "";
    if (text) blocks.push({ text, heading, main: mainDepth > 0 });
  };
  const parser = new Parser({
    onopentag(name, attrs) {
      const hidden = attrs.hidden !== undefined || /display\s*:\s*none|visibility\s*:\s*hidden/i.test(attrs.style ?? "");
      const skip = SKIP.has(name) || hidden;
      const main = name === "main" || name === "article" || attrs.role === "main";
      stack.push({ name, skip, main });
      if (skip) skipDepth++;
      if (main) mainDepth++;
      if (skipDepth > 0) return;
      if (BLOCK.has(name) || HEADING.test(name)) flush();
      if (name === "li") cur = "- ";
    },
    ontext(t) { if (skipDepth === 0) cur += t; },
    onclosetag(name) {
      const top = stack.pop();
      if (!top) return;
      if (skipDepth === 0) {
        if (HEADING.test(name)) flush(true);
        else if (name === "td" || name === "th") cur += " | ";
        else if (BLOCK.has(name)) flush();
      }
      if (top.skip) skipDepth--;
      if (top.main) mainDepth--;
    },
  }, { decodeEntities: true });
  parser.write(decodeHtml(buffer)); parser.end(); flush();
  const inMain = blocks.filter((b) => b.main);
  const chosen = inMain.reduce((n, b) => n + b.text.length, 0) >= 300 ? inMain : blocks;
  return assemble(chosen);
}
