import { z } from "zod";
import type { Citation } from "@supportflow/shared";
import type { Source } from "./prompt.ts";

export const modelOutputSchema = z.object({
  answerable: z.boolean(),
  answer: z.string().max(10_000),
  used_sources: z.array(z.number().int()).max(50),
  clarifying_question: z.string().max(1_000),
  // Optional on purpose: an older/stricter model may omit it, and that must not turn a good answer into an abstention.
  follow_up_questions: z.array(z.string()).max(10).optional().default([]),
});
export type ModelOutput = z.infer<typeof modelOutputSchema>;

/** Models sometimes wrap JSON in ```fences``` even in JSON mode. Returns null if it is not valid output. */
export function parseModelOutput(text: string): ModelOutput | null {
  const stripped = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    const parsed = modelOutputSchema.safeParse(JSON.parse(stripped));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const NUMBER_WORDS: Record<string, string> = {
  one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10", eleven: "11", twelve: "12",
  thirteen: "13", fourteen: "14", fifteen: "15", sixteen: "16", seventeen: "17", eighteen: "18", nineteen: "19", twenty: "20",
  thirty: "30", forty: "40", fifty: "50", sixty: "60", seventy: "70", eighty: "80", ninety: "90", hundred: "100",
};

/** Every number mentioned in `text`, normalised to digit strings ("thirty" → "30", "1,000" → "1000"). */
export function numbersIn(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.toLowerCase().matchAll(/\b\d+(?:[.,]\d+)*\b/g)) out.add(m[0].replace(/,(?=\d{3}\b)/g, "").replace(/[.,]0+$/, ""));
  for (const m of text.toLowerCase().matchAll(/\b[a-z]+\b/g)) if (NUMBER_WORDS[m[0]]) out.add(NUMBER_WORDS[m[0]]!);
  return out;
}

/**
 * Numbers are where invented answers do the most damage ("refunds within 60 days"). Every number in the answer must
 * appear in a CITED source or in the customer's own question. Citation markers, "1." list numbering and labels like "Step 2" don't count.
 * Returns the offending numbers (empty = fine).
 */
export function unsupportedNumbers(answer: string, citedSources: Source[], question: string): string[] {
  // Not facts: citation markers (one or several: "[1]", "[1, 3]", "[1-3]"), list numbering (at the start of a line, or inline when the model
  // put a whole list on one line), enumeration labels such as "Step 2" or "Option 1", and "one" used as a pronoun ("one of the codes").
  const body = stripInlineListMarkers(answer.replace(/\[\s*\d+(?:\s*[,;\u2013-]\s*\d+)*\s*\]/g, " "))
    .replace(/^\s*\d+[.)]\s+/gm, "").replace(/\b(step|option|method|way|part)\s+\d{1,2}\b/gi, "$1")
    .replace(PRONOUN_ONE, " ");
  const allowed = numbersIn(`${citedSources.map((s) => s.content).join("\n")}\n${question}`);
  return [...numbersIn(body)].filter((n) => !allowed.has(n));
}

/** "one of the", "no one", "which one", "one another", "one or more": the pronoun, not the figure. ("one year", "one device" stay figures.) */
const PRONOUN_ONE = /\b(?:one\s+(?:of|another|or|by)\b|(?:no|any|every|each|which|the|this|that|that's|whichever|someone|anyone|everyone)\s+one\b)/gi;

/**
 * A list the model wrote on ONE line: "Steps: 1. Go to Settings. 2. Select Subscription. 3. Confirm." The markers count only when they
 * follow the end of a sentence or a colon AND run 1, 2, 3... in order, so a made-up "within 60. Then ..." is never mistaken for one.
 */
function stripInlineListMarkers(text: string): string {
  const marks = [...text.matchAll(/(?:(?<=^)|(?<=\n)|(?<=[:.!?\]*_]\s))(\d{1,2})[.)]\s+(?=\S)/g)];
  const keep: RegExpMatchArray[] = [];
  let expected = 1;
  for (const m of marks) if (Number(m[1]) === expected) { keep.push(m); expected++; }
  if (keep.length < 2) return text; // one lone "1." is not evidence of a list
  let out = "", at = 0;
  for (const m of keep) { out += text.slice(at, m.index); at = m.index! + m[0].length; }
  return out + text.slice(at);
}

const SECRET_WORDS = /\b(password|passcode|card number|credit card|debit card|cvv|cvc|security code|pin\b|social security|ssn|account number|iban|api key|secret|token)\b/i;

/**
 * Follow-up suggestions are model text that is NOT backed by sources, shown as buttons the customer may click. So they are held to a
 * strict shape: short questions, no links, nothing that asks for secrets, no duplicates, at most 3. Clicking one simply asks it as a new
 * question, which goes through the whole pipeline again (they never carry an answer themselves).
 */
export function cleanSuggestions(raw: string[], canary: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of raw) {
    const q = s.replace(/\s+/g, " ").trim();
    const key = q.toLowerCase();
    if (q.length < 5 || q.length > 120 || !q.endsWith("?") || /https?:\/\/|www\.|[<>]/i.test(q) || SECRET_WORDS.test(q) || q.includes(canary) || seen.has(key)) continue;
    seen.add(key);
    out.push(q);
    if (out.length === 3) break;
  }
  return out;
}

export type Validated =
  | { kind: "ANSWER"; answer: string; citations: Citation[]; suggestions: string[] }
  | { kind: "CLARIFY"; question: string }
  | { kind: "ABSTAIN"; reason: string; detail?: string[] };

export interface ValidateInput { out: ModelOutput; sources: Source[]; question: string; canary: string }

/**
 * Decides whether the model's JSON may be shown to a customer. This is the "answer evaluation" step; it uses
 * evidence we can check, NOT the model's own confidence. Anything doubtful becomes an abstention.
 */
export function validateAnswer({ out, sources, question, canary }: ValidateInput): Validated {
  if ([out.answer, out.clarifying_question].some((t) => t.includes(canary))) return { kind: "ABSTAIN", reason: "prompt_leak" };

  if (!out.answerable) {
    const q = out.clarifying_question.trim();
    // A clarifying question is the one piece of model text not backed by sources, so it is held to a strict shape.
    // ...and it must never solicit secrets or account data (phishing risk; the assistant cannot look anything up anyway).
    const asksForSecrets = SECRET_WORDS.test(q);
    if (q.length >= 5 && q.length <= 200 && q.endsWith("?") && !/https?:\/\//i.test(q) && !asksForSecrets) return { kind: "CLARIFY", question: q };
    return { kind: "ABSTAIN", reason: "model_declined" };
  }

  const answer = out.answer.trim();
  if (answer.length === 0 || answer.length > 4000) return { kind: "ABSTAIN", reason: "invalid_answer" };

  const byNumber = new Map(sources.map((s) => [s.n, s]));
  const cited = [...new Set(out.used_sources)];
  if (cited.length === 0) return { kind: "ABSTAIN", reason: "no_citations" }; // never show an uncited answer
  if (cited.some((n) => !byNumber.has(n))) return { kind: "ABSTAIN", reason: "invalid_citation" }; // the model cited a source that does not exist

  const citedSources = cited.map((n) => byNumber.get(n)!);
  const bad = unsupportedNumbers(answer, citedSources, question);
  if (bad.length > 0) return { kind: "ABSTAIN", reason: "unsupported_figures", detail: bad.slice(0, 10) }; // which figures: internal, for diagnosing false refusals

  // Renumber citations 1..k in the order the model listed them; drop markers that point at sources it didn't list.
  const renumber = new Map(cited.map((n, i) => [n, i + 1]));
  // (Only runs of spaces are collapsed: newlines carry the answer's structure, its bullets and steps.)
  const text = answer.replace(/\[(\d+)\]/g, (_m, d: string) => (renumber.has(Number(d)) ? `[${renumber.get(Number(d))}]` : "")).replace(/[ \t]{2,}/g, " ").replace(/[ \t]+([.,;:!?])/g, "$1").replace(/\n{3,}/g, "\n\n").trim();

  // Citation objects are rebuilt from OUR database rows, never from text the model wrote.
  const citations: Citation[] = citedSources.map((s, i) => ({
    n: i + 1, documentId: s.documentId, title: s.title, page: s.page, chunkId: s.chunkId,
    snippet: s.content.replace(/\s+/g, " ").slice(0, 180),
  }));
  return { kind: "ANSWER", answer: text, citations, suggestions: cleanSuggestions(out.follow_up_questions ?? [], canary) };
}
