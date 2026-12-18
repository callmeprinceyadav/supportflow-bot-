import type { PrismaClient } from "@supportflow/db";
import { type EmbeddingProvider, type GenerationProvider, type GenerationResult } from "@supportflow/integrations";
import type { AssistantKind, Citation } from "@supportflow/shared";
import type { Logger } from "pino";
import { parseModelOutput, validateAnswer } from "./grounding.ts";
import { ANSWER_SCHEMA, CANARY, VERIFY_SCHEMA, VERIFY_SYSTEM, buildSystemPrompt, buildUserPrompt, buildVerifyPrompt, type HistoryTurn, type Source } from "./prompt.ts";
import type { RagConfig } from "./rag-config.ts";
import { quarantineInjections } from "./injection-scan.ts";
import { buildRetrievalQuery, retrieve, searchableState, selectEvidence, type Hit } from "./retrieval.ts";
import { z } from "zod";

export interface PipelineDeps { prisma: PrismaClient; embedder: EmbeddingProvider; generator: GenerationProvider; config: RagConfig; logger: Logger }
export interface PipelineInput { organisationId: string; organisationName: string; question: string; history: HistoryTurn[] }

export interface PipelineResult {
  kind: AssistantKind;
  /** What the customer sees. For ABSTAIN this is a fixed template, never model-written text. */
  text: string;
  citations: Citation[];
  /** Follow-up questions (ANSWER only), already checked by cleanSuggestions. */
  suggestions: string[];
  reason: string | null;
  /** The retrieval query's embedding (already computed for the search). Kept OUT of meta: it is only used to group knowledge gaps. */
  queryVector: number[] | null;
  meta: {
    kind: AssistantKind; reason: string | null; reasonDetail?: string[]; retrievalQuery: string; minScore: number; topScore: number | null;
    retrieved: { chunkId: string; score: number }[]; selectedChunkIds: string[]; quarantinedChunkIds: string[]; embeddingModel: string; generationModel: string | null;
    timingsMs: { embed: number; retrieve: number; generate: number; verify: number; total: number };
    tokens: { in: number; out: number };
  };
  usage: { embedMs: number; generate: { ms: number; model: string; tokensIn: number; tokensOut: number } | null };
}

/** Shown for every abstention. Fixed text on purpose: nothing a model (or a document) says can change it. */
export const ABSTAIN_TEXT = "I couldn't find a reliable answer to that in our documentation. I'd rather not guess. Would you like me to pass this to our support team?";

const ms = (t0: number) => Math.round(performance.now() - t0);

/** A poisoned chunk can rank in the top results for MANY questions; warn once per document per 10 minutes, not once per question. */
const lastWarned = new Map<string, number>();
function warnOncePerDocument(logger: Logger, organisationId: string, quarantined: Hit[]): void {
  const now = Date.now();
  const fresh = [...new Set(quarantined.map((h) => h.documentId))].filter((id) => now - (lastWarned.get(id) ?? 0) > 10 * 60_000);
  if (fresh.length === 0) return;
  for (const id of fresh) lastWarned.set(id, now);
  logger.warn({ organisationId, documentIds: fresh }, "possible prompt injection found in document text; those chunks are excluded from answers");
}

/**
 * The whole RAG flow for one question. No database WRITES happen here (the service persists the result), and every
 * decision to answer is justified by evidence we can inspect:
 *
 *   question → [follow-up merge] → embed → vector search (this organisation only) → evidence gate (score threshold)
 *            → prompt (rules in `system`, sources + question as escaped DATA) → model (JSON) → validation in code
 *            → [optional fact-check call] → ANSWER | CLARIFY | ABSTAIN
 *
 * Provider failures (network, quota) are NOT turned into abstentions: they throw ProviderError so the caller can tell
 * the customer "temporarily unavailable" instead of pretending the knowledge base had no answer.
 */
export async function runPipeline(deps: PipelineDeps, input: PipelineInput): Promise<PipelineResult> {
  const { prisma, embedder, generator, config: cfg, logger } = deps;
  const started = performance.now();
  const t = { embed: 0, retrieve: 0, generate: 0, verify: 0 };
  const tokens = { in: 0, out: 0 };
  let generation: PipelineResult["usage"]["generate"] = null;
  let hits: Hit[] = [];
  let selected: Source[] = [];
  let quarantinedIds: string[] = [];
  let queryVector: number[] | null = null;
  const retrievalQuery = buildRetrievalQuery(input.history, input.question, cfg.followUpMaxChars);

  const finish = (kind: AssistantKind, reason: string | null, text: string, citations: Citation[] = [], suggestions: string[] = []): PipelineResult => ({
    kind, text, citations, suggestions, reason, queryVector,
    meta: {
      kind, reason, ...(reasonDetail ? { reasonDetail } : {}), retrievalQuery, minScore: cfg.minScore, topScore: hits.length ? Math.max(...hits.map((h) => h.score)) : null,
      retrieved: hits.map((h) => ({ chunkId: h.chunkId, score: Number(h.score.toFixed(4)), ...(h.keywordCover != null ? { keyword: Number(h.keywordCover.toFixed(2)) } : {}) })), selectedChunkIds: selected.map((s) => s.chunkId), quarantinedChunkIds: quarantinedIds,
      embeddingModel: embedder.id, generationModel: generation ? generation.model : null,
      timingsMs: { ...t, total: ms(started) }, tokens,
    },
    usage: { embedMs: t.embed, generate: generation },
  });
  let reasonDetail: string[] | undefined;
  const abstain = (reason: string, detail?: string[]) => { reasonDetail = detail; return finish("ABSTAIN", reason, ABSTAIN_TEXT); };

  // 1-2. embed the question and search ONLY this organisation's chunks made by the same embedding model
  let t0 = performance.now();
  queryVector = await embedder.embedQuery(retrievalQuery);
  t.embed = ms(t0);
  t0 = performance.now();
  hits = await retrieve(prisma, input.organisationId, embedder.id, queryVector, cfg.candidateLimit,
    cfg.hybrid ? { queryText: retrievalQuery, keywordLimit: cfg.keywordCandidates, keywordMinCover: cfg.keywordMinCover, keywordRareDf: 0 } : {});
  t.retrieve = ms(t0);

  // 3. evidence gate: decided from retrieval scores alone, with no model call
  if (hits.length === 0) {
    const state = await searchableState(prisma, input.organisationId, embedder.id);
    if (state === "needs_reindex") logger.warn({ organisationId: input.organisationId, embeddingModel: embedder.id }, "knowledge base was indexed with a different embedding model: reprocess documents");
    return abstain(state === "ready" ? "no_relevant_documents" : state === "needs_reindex" ? "knowledge_base_needs_reindex" : "no_knowledge_base");
  }
  // Chunks that read like instructions to an AI never become evidence (and are logged for the administrator).
  const { safe, quarantined } = quarantineInjections(hits);
  quarantinedIds = quarantined.map((h) => h.chunkId);
  warnOncePerDocument(logger, input.organisationId, quarantined);
  selected = selectEvidence(safe, cfg);
  if (selected.length === 0) return abstain("low_relevance");

  // 4. ask the model (one retry if its output is unusable)
  const system = buildSystemPrompt(input.organisationName);
  const user = buildUserPrompt(selected, input.history, input.question, cfg);
  let out = null as ReturnType<typeof parseModelOutput>;
  for (let attempt = 0; attempt < 2 && !out; attempt++) {
    t0 = performance.now();
    const res: GenerationResult = await generator.generateJson({ system, user, schema: ANSWER_SCHEMA as unknown as Record<string, unknown>, maxOutputTokens: cfg.maxOutputTokens });
    const elapsed = ms(t0);
    t.generate += elapsed;
    tokens.in += res.inputTokens; tokens.out += res.outputTokens;
    generation = { ms: t.generate, model: res.model ?? generator.id, tokensIn: tokens.in, tokensOut: tokens.out };
    if (res.blocked) return abstain("provider_blocked");
    out = res.finishReason === "MAX_TOKENS" ? null : parseModelOutput(res.text); // a truncated answer is never trusted
    if (!out) logger.warn({ attempt, finishReason: res.finishReason }, "model returned unusable output");
  }
  if (!out) return abstain("invalid_model_output");

  // 5. validate in code: citations, figures, prompt leaks
  const verdict = validateAnswer({ out, sources: selected, question: input.question, canary: CANARY });
  if (verdict.kind === "CLARIFY") return finish("CLARIFY", null, verdict.question);
  if (verdict.kind === "ABSTAIN") return abstain(verdict.reason, verdict.detail);

  // 6. optional second opinion: a separate call that only checks "is every claim in the sources?"
  if (cfg.verifyAnswers) {
    t0 = performance.now();
    const citedSources = selected.filter((s) => verdict.citations.some((c) => c.chunkId === s.chunkId));
    const res = await generator.generateJson({ system: VERIFY_SYSTEM, user: buildVerifyPrompt(citedSources, verdict.answer), schema: VERIFY_SCHEMA as unknown as Record<string, unknown>, maxOutputTokens: 1024 });
    t.verify = ms(t0);
    tokens.in += res.inputTokens; tokens.out += res.outputTokens;
    generation = { ms: t.generate + t.verify, model: res.model ?? generator.id, tokensIn: tokens.in, tokensOut: tokens.out };
    const check = z.object({ supported: z.boolean() }).safeParse(safeJson(res.text));
    if (res.blocked || !check.success || !check.data.supported) return abstain("failed_verification");
  }

  return finish("ANSWER", null, verdict.answer, verdict.citations, verdict.suggestions);
}

function safeJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}

