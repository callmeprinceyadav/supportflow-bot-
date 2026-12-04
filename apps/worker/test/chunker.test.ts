import { describe, expect, it } from "vitest";
import { chunkPage, chunkPages, cleanText } from "../src/ingest/chunker.ts";

const opts = { targetChars: 300, overlapChars: 60, minChars: 25 };
const sentence = (n: number) => `Sentence number ${n} explains one small part of the refund policy in some detail.`;
const long = (count: number) => Array.from({ length: count }, (_, i) => sentence(i + 1)).join(" ");

describe("cleanText", () => {
  it("removes NUL and control characters (Postgres rejects \\u0000)", () => {
    expect(cleanText("ab\u0000c\u0007d\u001fe")).toBe("abcde");
  });
  it("re-joins words hyphenated across lines, normalises whitespace", () => {
    expect(cleanText("an exam-\nple   of\t text\r\nand  more")).toBe("an example of text\nand more");
  });
  it("keeps non-ASCII letters", () => {
    expect(cleanText("naïve café – 日本語")).toBe("naïve café – 日本語");
  });
});

describe("chunkPage", () => {
  it("returns nothing for empty / whitespace-only pages", () => {
    expect(chunkPage("", opts)).toEqual([]);
    expect(chunkPage("  \n \u0000 \n", opts)).toEqual([]);
  });
  it("keeps a short page as ONE chunk, even below the minimum", () => {
    expect(chunkPage("Page 3", opts)).toEqual(["Page 3"]);
    expect(chunkPage("A short but real paragraph about refunds.", opts)).toHaveLength(1);
  });
  it("never produces a chunk much larger than the target", () => {
    const chunks = chunkPage(long(40), opts);
    expect(chunks.length).toBeGreaterThan(5);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(opts.targetChars + opts.overlapChars);
  });
  it("overlaps neighbouring chunks, so no sentence is lost at a boundary", () => {
    const chunks = chunkPage(long(30), opts);
    for (let i = 1; i < chunks.length; i++) {
      const prevTail = chunks[i - 1]!.split(" ").slice(-4).join(" ");
      expect(chunks[i]!.includes(prevTail)).toBe(true);
    }
  });
  it("loses no content: every sentence appears in at least one chunk", () => {
    const chunks = chunkPage(long(30), opts).join("\n");
    for (let i = 1; i <= 30; i++) expect(chunks).toContain(`Sentence number ${i} `);
  });
  it("hard-splits a single enormous 'sentence' with no punctuation", () => {
    const chunks = chunkPage("word ".repeat(400), opts);
    expect(chunks.length).toBeGreaterThan(3);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(opts.targetChars + opts.overlapChars);
  });
  it("splits at heading-like lines and keeps the heading with the text that follows", () => {
    const text = "REFUND POLICY\nCustomers may request a refund within thirty days of purchase.\nEXCEPTIONS\nDigital goods are not refundable once downloaded.";
    const chunks = chunkPage(text, { targetChars: 90, overlapChars: 0, minChars: 10 });
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toMatch(/^REFUND POLICY Customers/);
    expect(chunks[1]).toMatch(/^EXCEPTIONS Digital goods/);
  });
  it("drops a tiny stray chunk (e.g. a page number) when real text exists", () => {
    const chunks = chunkPage(`${long(8)}\n7`, { targetChars: 200, overlapChars: 0, minChars: 25 });
    expect(chunks.every((c) => c.length >= 25)).toBe(true);
  });
});

describe("chunkPages: page numbers and ordering", () => {
  it("chunks never span pages; page numbers are exact; index is global reading order", () => {
    const chunks = chunkPages([long(10), "", "Only a short third page about shipping times and costs.", long(6)], opts);
    expect(new Set(chunks.map((c) => c.pageNumber))).toEqual(new Set([1, 3, 4])); // empty page 2 produces none
    expect(chunks.map((c) => c.index)).toEqual(chunks.map((_, i) => i));
    const pages = chunks.map((c) => c.pageNumber);
    expect(pages).toEqual([...pages].sort((a, b) => a - b));
    expect(chunks.find((c) => c.pageNumber === 3)!.text).toContain("shipping times");
    for (const c of chunks.filter((c) => c.pageNumber === 4)) expect(c.text).not.toContain("Only a short third page");
  });
});
