/**
 * Provider-agnostic embedding interface. The rest of the app only knows this, so
 * switching from Gemini to another provider means writing one new adapter.
 */
export interface EmbeddingProvider {
  /** Stored with every document so we never compare vectors from different models. e.g. "gemini:gemini-embedding-2:768" */
  readonly id: string;
  readonly dimensions: number;
  /** One vector per input, in the same order. */
  embedDocuments(items: { title: string; text: string }[]): Promise<number[][]>;
  embedQuery(text: string): Promise<number[]>;
}

/** `transient` = worth retrying later (rate limit, network, 5xx). Otherwise retrying cannot help. */
export class ProviderError extends Error {
  constructor(message: string, public readonly transient: boolean, public readonly status?: number) {
    super(message);
    this.name = "ProviderError";
  }
}

export function l2Normalize(v: number[]): number[] {
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return norm === 0 ? v : v.map((x) => x / norm);
}
