import { GoogleGenAI } from "@google/genai";
import { l2Normalize, ProviderError, type EmbeddingProvider } from "./types.ts";

/** The slice of the SDK we use (lets tests pass a stub, and documents exactly what we depend on). */
export interface GeminiClientLike {
  models: {
    embedContent(params: {
      model: string;
      contents: unknown;
      config?: { taskType?: string; title?: string; outputDimensionality?: number };
    }): Promise<{ embeddings?: { values?: number[] }[] }>;
  };
}

export interface GeminiOptions {
  apiKey?: string;
  model: string;
  dimensions: number;
  client?: GeminiClientLike;
  /** Max texts per API call. */
  batchSize?: number;
}

/**
 * Two model families behave differently (verified against the official docs, Dec 2026):
 *  - gemini-embedding-2: NO taskType parameter. The task is written into the text:
 *      document: "title: {title} | text: {content}"      query: "task: question answering | query: {content}"
 *      Each input must be its own Content object, otherwise inputs are aggregated into ONE vector.
 *      Truncated dimensions are auto-normalised.
 *  - gemini-embedding-001: uses taskType RETRIEVAL_DOCUMENT / RETRIEVAL_QUERY (+ title); needs manual normalisation
 *      when outputDimensionality < 3072.
 */
export class GeminiEmbeddingProvider implements EmbeddingProvider {
  readonly id: string;
  readonly dimensions: number;
  private readonly client: GeminiClientLike;
  private readonly model: string;
  private readonly batchSize: number;
  private readonly isV2: boolean;

  constructor(opts: GeminiOptions) {
    if (!opts.client && !opts.apiKey) throw new Error("GEMINI_API_KEY is required for the Gemini provider");
    this.client = opts.client ?? (new GoogleGenAI({ apiKey: opts.apiKey!, httpOptions: { retryOptions: { attempts: 2 } } }) as unknown as GeminiClientLike); // one quick retry, bounded (the SDK default is 5 attempts with long backoff)
    this.model = opts.model;
    this.dimensions = opts.dimensions;
    this.batchSize = opts.batchSize ?? 32;
    this.isV2 = opts.model.startsWith("gemini-embedding-2");
    this.id = `gemini:${opts.model}:${opts.dimensions}`;
  }

  async embedDocuments(items: { title: string; text: string }[]): Promise<number[][]> {
    const out: number[][] = [];
    for (let i = 0; i < items.length; i += this.batchSize) {
      const batch = items.slice(i, i + this.batchSize);
      out.push(...(await this.call(batch.map((b) => this.docText(b)), "RETRIEVAL_DOCUMENT", batch[0]?.title)));
    }
    return out;
  }

  async embedQuery(text: string): Promise<number[]> {
    const q = this.isV2 ? `task: question answering | query: ${text}` : text;
    const [v] = await this.call([q], "RETRIEVAL_QUERY");
    return v!;
  }

  private docText(b: { title: string; text: string }): string {
    return this.isV2 ? `title: ${b.title || "none"} | text: ${b.text}` : b.text;
  }

  private async call(texts: string[], taskType: string, title?: string): Promise<number[][]> {
    let response;
    try {
      response = await this.client.models.embedContent({
        model: this.model,
        // One Content object per text so each gets its OWN embedding (see class comment).
        contents: texts.map((t) => ({ parts: [{ text: t }] })),
        config: { outputDimensionality: this.dimensions, ...(this.isV2 ? {} : { taskType, ...(title && taskType === "RETRIEVAL_DOCUMENT" ? { title } : {}) }) },
      });
    } catch (err) {
      throw classify(err);
    }
    const vectors = (response.embeddings ?? []).map((e) => e.values ?? []);
    // Never store a silently wrong result: wrong count would attach vectors to the wrong chunks.
    if (vectors.length !== texts.length) {
      throw new ProviderError(`Embedding API returned ${vectors.length} vectors for ${texts.length} inputs`, false);
    }
    return vectors.map((v) => {
      if (v.length !== this.dimensions || !v.every(Number.isFinite)) {
        throw new ProviderError(`Embedding has ${v.length} dimensions (expected ${this.dimensions}) or non-finite values`, false);
      }
      return l2Normalize(v); // harmless when already normalised, required for -001 at reduced size
    });
  }
}

/** Turns SDK/network failures into "retry" or "don't bother retrying". */
export function classify(err: unknown): ProviderError {
  const status = typeof err === "object" && err !== null && "status" in err ? Number((err as { status: unknown }).status) : undefined;
  const message = err instanceof Error ? err.message : String(err);
  if (status === 429 || status === 408 || (status !== undefined && status >= 500)) return new ProviderError(`Gemini temporary error (${status})`, true, status);
  if (status !== undefined && status >= 400) return new ProviderError(`Gemini rejected the request (${status}): ${message.slice(0, 200)}`, false, status);
  return new ProviderError(`Could not reach Gemini: ${message.slice(0, 200)}`, true); // network-level
}
