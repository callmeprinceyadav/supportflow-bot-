import { EMBEDDING_DIMENSIONS } from "@supportflow/shared";
import { ExtractiveGenerationProvider } from "./extractive.ts";
import { ResilientGenerationProvider } from "./resilient.ts";
import { GeminiGenerationProvider, type GenerationProvider } from "./generation.ts";
import { GeminiEmbeddingProvider } from "./gemini.ts";
import { HashEmbeddingProvider } from "./hash-embedding.ts";
import type { EmbeddingProvider } from "./types.ts";

export * from "./types.ts";
export { GeminiEmbeddingProvider, classify, type GeminiClientLike } from "./gemini.ts";
export { HashEmbeddingProvider } from "./hash-embedding.ts";
export { GeminiGenerationProvider, type GenerationProvider, type GenerationRequest, type GenerationResult, type GeminiGenerateClientLike, type ToolCall, type ToolCallRequest, type ToolCallResult, type ToolDeclaration } from "./generation.ts";
export { ExtractiveGenerationProvider } from "./extractive.ts";
export { ruleBasedToolCalls } from "./extractive-tools.ts";
export { ResilientGenerationProvider, type ResilientOptions } from "./resilient.ts";

export interface AiEnv { EMBEDDINGS_PROVIDER?: string; GENERATION_PROVIDER?: string; GEMINI_API_KEY?: string; EMBEDDING_MODEL?: string; GENERATION_MODEL?: string; GENERATION_FALLBACK_MODELS?: string }

/**
 * gemini when a key is configured, otherwise the offline hash stand-in (with a visible warning from the caller).
 * EMBEDDINGS_PROVIDER=gemini|fake forces one.
 */
export function createEmbeddingProvider(env: AiEnv = process.env): { provider: EmbeddingProvider; isFake: boolean } {
  const wanted = env.EMBEDDINGS_PROVIDER ?? (env.GEMINI_API_KEY ? "gemini" : "fake");
  if (wanted === "gemini") {
    return { provider: new GeminiEmbeddingProvider({ apiKey: env.GEMINI_API_KEY, model: env.EMBEDDING_MODEL || "gemini-embedding-2", dimensions: EMBEDDING_DIMENSIONS }), isFake: false };
  }
  if (wanted === "fake") return { provider: new HashEmbeddingProvider(EMBEDDING_DIMENSIONS), isFake: true };
  throw new Error(`Unknown EMBEDDINGS_PROVIDER "${wanted}" (use "gemini" or "fake")`);
}

/**
 * Stable text models per Google's model list (Dec 2026): gemini-3.8-flash, gemini-3.6-flash, gemini-3.5-flash-lite,
 * gemini-3.1-flash-lite. OBSERVED with a real key on 2026-12-03: 3.8-flash and 3.6-flash answered 503 "high demand"
 * repeatedly while the two flash-lite models answered in ~1 s; gemini-2.5-flash is retired for new keys (404).
 * Default = the model Google's own 404 message recommends and that stayed up (~1 s): gemini-3.5-flash-lite, falling back to
 * gemini-3.1-flash-lite. The eval scored them 96-100% on the 36-case set. gemini-3.8-flash is opt-in (GENERATION_MODEL) for when it
 * is stable; making it the default cost a failed probe every minute. Set GENERATION_FALLBACK_MODELS="" to disable the chain.
 * Re-run `npm run eval` after changing models: they differ in how faithfully they follow the grounding rules.
 */
export const DEFAULT_GENERATION_MODEL = "gemini-3.5-flash-lite";
export const DEFAULT_FALLBACK_MODELS = ["gemini-3.1-flash-lite"];

export function createGenerationProvider(env: AiEnv = process.env): { provider: GenerationProvider; isFake: boolean } {
  const wanted = env.GENERATION_PROVIDER ?? (env.GEMINI_API_KEY ? "gemini" : "fake");
  if (wanted === "gemini") {
    const primary = env.GENERATION_MODEL || DEFAULT_GENERATION_MODEL;
    const fallbacks = env.GENERATION_FALLBACK_MODELS === undefined ? DEFAULT_FALLBACK_MODELS : env.GENERATION_FALLBACK_MODELS.split(",").map((m) => m.trim()).filter(Boolean);
    const models = [...new Set([primary, ...fallbacks])];
    // A healthy model answers in 1-3 s. A model that hasn't answered in 8 s is treated as down so the next one can try; only the
    // LAST resort gets a long timeout. (Measured: an overloaded model sometimes hangs for 20 s before failing.)
    const providers = models.map((model, i) => new GeminiGenerationProvider({ apiKey: env.GEMINI_API_KEY, model, timeoutMs: i < models.length - 1 ? 8_000 : 25_000 }));
    return { provider: providers.length === 1 ? providers[0]! : new ResilientGenerationProvider(providers), isFake: false };
  }
  if (wanted === "fake") return { provider: new ExtractiveGenerationProvider(), isFake: true };
  throw new Error(`Unknown GENERATION_PROVIDER "${wanted}" (use "gemini" or "fake")`);
}
