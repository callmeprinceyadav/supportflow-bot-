import { createHash } from "node:crypto";
import { l2Normalize, type EmbeddingProvider } from "./types.ts";

/**
 * OFFLINE STAND-IN, NOT A REAL EMBEDDING MODEL. It hashes words into buckets ("feature hashing"),
 * so texts that share words get similar vectors. Good enough to exercise the whole pipeline and to
 * test ranking without an API key or network; it knows nothing about meaning (synonyms won't match).
 * Vectors carry the id "hash-v1", so they can never be mixed with real Gemini vectors.
 */
export class HashEmbeddingProvider implements EmbeddingProvider {
  readonly id: string;
  constructor(readonly dimensions: number) {
    this.id = `fake:hash-v1:${dimensions}`;
  }
  async embedDocuments(items: { title: string; text: string }[]) { return items.map((i) => this.embed(`${i.title} ${i.text}`)); }
  async embedQuery(text: string) { return this.embed(text); }

  private embed(text: string): number[] {
    const v = new Array<number>(this.dimensions).fill(0);
    for (const word of text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []) {
      const h = createHash("sha256").update(word).digest();
      const idx = h.readUInt32BE(0) % this.dimensions;
      v[idx]! += h[4]! & 1 ? 1 : -1; // random sign keeps unrelated words from piling up
    }
    return l2Normalize(v);
  }
}
