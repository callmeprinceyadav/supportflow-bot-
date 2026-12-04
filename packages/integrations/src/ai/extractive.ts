import { ruleBasedToolCalls } from "./extractive-tools.ts";
import type { GenerationProvider, GenerationRequest, GenerationResult, ToolCallRequest, ToolCallResult } from "./generation.ts";

const STOP = new Set("a an the and or of to in on for with is are was were be been it its this that these those do does did can could i you we they my your our how what when where why who which will would should may might at by from as if not no yes any some about into than then there here have has had me us them".split(" "));
const words = (t: string) => (t.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []).filter((w) => !STOP.has(w));

/**
 * OFFLINE STAND-IN for the language model (no API key needed). It reads the <source> blocks in the prompt and
 * answers by quoting the sentence that shares the most words with the question, citing that source.
 * It cannot paraphrase, reason or handle synonyms. It exists so the whole pipeline (retrieval → prompt → validation →
 * citations → UI) runs end to end offline, and so the evaluation harness has a deterministic baseline.
 */
export class ExtractiveGenerationProvider implements GenerationProvider {
  readonly id = "fake:extractive-v1";

  async generateJson(req: GenerationRequest): Promise<GenerationResult> {
    const question = /<question>([\s\S]*?)<\/question>/.exec(req.user)?.[1]?.trim() ?? "";
    const qWords = new Set(words(question));
    let best: { n: number; sentence: string; score: number } | null = null;
    for (const m of req.user.matchAll(/<source id="(\d+)"[^>]*>([\s\S]*?)<\/source>/g)) {
      for (const sentence of m[2]!.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter((s) => s.length > 15)) {
        const score = words(sentence).filter((w) => qWords.has(w)).length;
        if (!best || score > best.score) best = { n: Number(m[1]), sentence, score };
      }
    }
    const answerable = best !== null && best.score >= 2;
    const out = answerable
      ? { answerable: true, answer: `${best!.sentence} [${best!.n}]`, used_sources: [best!.n], clarifying_question: "" }
      : { answerable: false, answer: "", used_sources: [], clarifying_question: "" };
    const text = JSON.stringify(out);
    return { text, inputTokens: Math.ceil((req.system.length + req.user.length) / 4), outputTokens: Math.ceil(text.length / 4), finishReason: "STOP", blocked: false };
  }

  async callTools(req: ToolCallRequest): Promise<ToolCallResult> {
    return ruleBasedToolCalls(req);
  }
}
