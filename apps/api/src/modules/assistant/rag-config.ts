export interface RagConfig {
  /** Nearest chunks fetched from the database before filtering. */
  candidateLimit: number;
  /**
   * Hybrid search: besides the nearest vectors, chunks that contain the question's distinctive words (codes, versions, part numbers:
   * words with digits) take part in the ranking. Fixes the one thing embeddings are bad at, telling E-2205 from E-2207. Measured in
   * eval/retrieval-bench.ts (docs/decisions.md ADR-127). Set RAG_HYBRID=off to go back to vector-only.
   */
  hybrid: boolean;
  /** How many keyword matches are considered. */
  keywordCandidates: number;
  /** A chunk must hold at least this share of the question's distinctive words to count as a keyword match. */
  keywordMinCover: number;
  /** Most chunks ever placed in the prompt. */
  topK: number;
  /**
   * Minimum cosine SIMILARITY (1 = identical direction) for a chunk to count as evidence. THE central abstention knob.
   * Scores are not comparable across embedding models, so the default depends on the model and MUST be calibrated:
   * `npm run eval` prints the score distributions and a suggested value.
   */
  minScore: number;
  /** Keep only chunks within this distance of the best score (drops weak stragglers behind a strong match). */
  relativeMargin: number;
  /** Hard cap on characters of source text in the prompt (~4 chars per token). */
  maxContextChars: number;
  historyMessages: number;
  historyCharsEach: number;
  /** A question this short is probably a follow-up ("and for premium?") and is searched together with the previous one. */
  followUpMaxChars: number;
  maxOutputTokens: number;
  /** Second model call that fact-checks the answer against the sources. Costs one more request per answer. */
  verifyAnswers: boolean;
}

/** Defaults are for gemini-embedding-*; the offline hash embedder has a very different (much lower) score scale. */
export function defaultRagConfig(embedderId: string, env: Record<string, string | undefined> = process.env): RagConfig {
  const fake = embedderId.startsWith("fake:");
  const num = (v: string | undefined, d: number) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    candidateLimit: 20,
    hybrid: env.RAG_HYBRID !== "off",
    keywordCandidates: 20,
    keywordMinCover: 0.5,
    topK: num(env.RAG_TOP_K, 6),
    // fake: measured (relevant 0.29-0.39, irrelevant <= 0.19).
    // gemini-embedding-2: measured with the real model on the eval set (17 answerable: 0.709-0.804; 11 unanswerable: 0.530-0.700).
    // The two ranges nearly touch, so no threshold is a clean separator and the threshold is NOT the safety mechanism (the model's
    // refusal + code validation are). It is a cost/latency filter, so it is biased toward RECALL: ~0.1 below the weakest answerable score.
    // Re-calibrate (npm run eval) as the knowledge base grows.
    minScore: num(env.RAG_MIN_SCORE, fake ? 0.25 : 0.6),
    relativeMargin: 0.15,
    maxContextChars: 9000,
    historyMessages: 6,
    historyCharsEach: 400,
    followUpMaxChars: 60,
    maxOutputTokens: 2048, // generous: "thinking" tokens count against this on some models
    verifyAnswers: env.RAG_VERIFY === "llm",
  };
}
