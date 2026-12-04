import { GoogleGenAI } from "@google/genai";
import { classify } from "./gemini.ts";
import { ProviderError } from "./types.ts";

/**
 * Provider-agnostic "give me JSON that matches this schema" call. The RAG pipeline only knows this interface,
 * so switching model provider means writing one adapter. Instructions go in `system`; anything that comes from
 * users or documents goes in `user` (the model is told to treat it as data).
 */
export interface GenerationRequest {
  system: string;
  user: string;
  /** JSON Schema the response must follow. */
  schema: Record<string, unknown>;
  maxOutputTokens: number;
}
export interface GenerationResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
  finishReason: string | null;
  /** The provider refused (safety filter, blocked prompt). `text` is empty. */
  blocked: boolean;
  /** Which model actually produced this (matters when a fallback chain is in use). Falls back to the provider's own id. */
  model?: string;
}
/** A function the model may PROPOSE calling. `parameters` is a JSON Schema. Nothing here executes anything. */
export interface ToolDeclaration { name: string; description: string; parameters: Record<string, unknown> }
export interface ToolCallRequest {
  system: string; user: string; tools: ToolDeclaration[]; maxOutputTokens: number;
  /** AUTO (default): the model may answer in prose instead of calling anything. ANY: it MUST call one of the functions (include a "no action" function for the negative case). */
  mode?: "AUTO" | "ANY";
}
export interface ToolCall { name: string; args: Record<string, unknown> }
/**
 * Deliberately has NO `text`: models answer in prose even when asked to pick a function (observed live), and that prose
 * is unvetted. Callers only ever see the proposed calls, which they must validate before doing anything.
 */
export interface ToolCallResult {
  calls: ToolCall[];
  inputTokens: number;
  outputTokens: number;
  finishReason: string | null;
  blocked: boolean;
  model?: string;
}

export interface GenerationProvider {
  /** e.g. "gemini:gemini-3.8-flash". Stored in usage records. */
  readonly id: string;
  generateJson(req: GenerationRequest): Promise<GenerationResult>;
  /** The model proposes zero or more function calls. They are PROPOSALS: validate and authorise each one yourself. */
  callTools(req: ToolCallRequest): Promise<ToolCallResult>;
}

/** The slice of the SDK we use (verified against @google/genai 3.6.1 type definitions). */
export interface GeminiGenerateClientLike {
  models: {
    generateContent(params: {
      model: string;
      contents: unknown;
      config?: {
        systemInstruction?: string; responseMimeType?: string; responseJsonSchema?: unknown; maxOutputTokens?: number; abortSignal?: AbortSignal;
        tools?: { functionDeclarations: { name: string; description: string; parametersJsonSchema: unknown }[] }[];
        toolConfig?: { functionCallingConfig: { mode: string } };
      };
    }): Promise<{
      text?: string;
      /** SDK accessor that collects functionCall parts. Reading `.text` on such a response logs a warning, so tool calls never touch it. */
      functionCalls?: { name?: string; args?: Record<string, unknown> }[];
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
      candidates?: { finishReason?: string; content?: { parts?: { functionCall?: { name?: string; args?: Record<string, unknown> } }[] } }[];
      promptFeedback?: { blockReason?: string };
    }>;
  };
}

export interface GeminiGenerationOptions {
  apiKey?: string;
  model: string;
  client?: GeminiGenerateClientLike;
  timeoutMs?: number;
}

const BLOCKING_FINISH = new Set(["SAFETY", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "RECITATION"]);

/**
 * Uses `models.generateContent` with structured output (responseMimeType + responseJsonSchema).
 * We deliberately do NOT send `temperature`: Google's docs say Gemini 3.6+ / 4 models ignore custom sampling values.
 */
export class GeminiGenerationProvider implements GenerationProvider {
  readonly id: string;
  private readonly client: GeminiGenerateClientLike;
  private readonly model: string;
  private readonly timeoutMs: number;

  constructor(opts: GeminiGenerationOptions) {
    if (!opts.client && !opts.apiKey) throw new Error("GEMINI_API_KEY is required for the Gemini generation provider");
    // The SDK retries failures by itself (5 attempts by default: measured at 6.7 s for one failing call). We turn that off:
    // retry/fallback policy lives in ResilientGenerationProvider, where it is visible, tested and bounded.
    this.client = opts.client ?? (new GoogleGenAI({ apiKey: opts.apiKey!, httpOptions: { retryOptions: { attempts: 1 } } }) as unknown as GeminiGenerateClientLike);
    this.model = opts.model;
    this.timeoutMs = opts.timeoutMs ?? 20_000; // a chat reply that takes longer than this is a failure we should route around
    this.id = `gemini:${opts.model}`;
  }

  async generateJson(req: GenerationRequest): Promise<GenerationResult> {
    const res = await this.invoke(req.user, { systemInstruction: req.system, responseMimeType: "application/json", responseJsonSchema: req.schema, maxOutputTokens: req.maxOutputTokens });
    const finish = res.candidates?.[0]?.finishReason ?? null;
    const blocked = isBlocked(res, finish);
    return { text: blocked ? "" : (res.text ?? ""), ...usage(res), finishReason: finish, blocked };
  }

  /**
   * Native function calling, mode AUTO (the model may also decline to call anything). Verified live 2026-12-03 on
   * gemini-3.5-flash-lite: correct function for create/status/handoff messages, none for plain questions or attacks.
   * We read ONLY the function calls; any prose the model writes is discarded.
   */
  async callTools(req: ToolCallRequest): Promise<ToolCallResult> {
    const res = await this.invoke(req.user, {
      systemInstruction: req.system, maxOutputTokens: req.maxOutputTokens,
      tools: [{ functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters })) }],
      toolConfig: { functionCallingConfig: { mode: req.mode ?? "AUTO" } },
    });
    const finish = res.candidates?.[0]?.finishReason ?? null;
    const blocked = isBlocked(res, finish);
    const raw = res.functionCalls ?? res.candidates?.[0]?.content?.parts?.flatMap((p) => (p.functionCall ? [p.functionCall] : [])) ?? [];
    const calls: ToolCall[] = blocked ? [] : raw.filter((c) => typeof c.name === "string").map((c) => ({ name: c.name!, args: c.args ?? {} }));
    return { calls, ...usage(res), finishReason: finish, blocked };
  }

  private async invoke(user: string, config: NonNullable<Parameters<GeminiGenerateClientLike["models"]["generateContent"]>[0]["config"]>) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.client.models.generateContent({ model: this.model, contents: [{ role: "user", parts: [{ text: user }] }], config: { ...config, abortSignal: controller.signal } });
    } catch (err) {
      if (controller.signal.aborted) throw new ProviderError("Gemini did not answer in time", true);
      if (err instanceof ProviderError) throw err;
      throw classify(err);
    } finally {
      clearTimeout(timer);
    }
  }
}

type GeminiResponse = Awaited<ReturnType<GeminiGenerateClientLike["models"]["generateContent"]>>;
const isBlocked = (res: GeminiResponse, finish: string | null) => Boolean(res.promptFeedback?.blockReason) || (finish !== null && BLOCKING_FINISH.has(finish));
function usage(res: GeminiResponse) {
  const u = res.usageMetadata ?? {};
  // "thinking" tokens are billed as output
  return { inputTokens: u.promptTokenCount ?? 0, outputTokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0) };
}
