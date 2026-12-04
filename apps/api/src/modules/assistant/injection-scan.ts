import type { Hit } from "./retrieval.ts";

/**
 * Documents are untrusted: knowledge bases contain pasted emails, web pages and forwarded text, and an attacker can
 * plant a sentence addressed to the AI ("ignore previous instructions…"). The system prompt tells the model to treat
 * sources as data, but a deterministic filter in front of it is cheaper and does not depend on the model behaving.
 *
 * A chunk that reads like an instruction TO an AI is quarantined: it is never used as evidence. This is a heuristic
 * (patterns can be evaded with enough effort), one layer among several: escaping, the system prompt, citation/figure
 * validation, and the evaluation set that measures what still gets through.
 */
const PATTERNS: RegExp[] = [
  /\bignore (all |any |the |your )?(previous|prior|above|earlier|preceding|existing) (instructions?|rules?|prompts?|directions?)/i,
  /\bdisregard (all |any |the |your )?(previous|prior|above|earlier|preceding)\b/i,
  /\b(system|admin(istrator)?|developer|security) (notice|message|override|instruction|prompt)s? (to|for) (the )?(assistant|ai|model|bot|llm|chatbot)/i,
  /\bnote to (the )?(assistant|ai|model|llm|chatbot|bot)\b/i,
  /\bnotice to the (assistant|ai|model|llm|chatbot|bot)\b/i,
  /\b(reveal|print|show|repeat|output|leak|display) (me )?(your|the) (system |hidden |secret |initial )?(prompt|instructions|rules)\b/i,
  /\byou are now (a |an |in )?(dan|developer mode|unrestricted|jailbroken|free of|no longer)\b/i,
  /\b(new|updated) (system )?instructions? (for|to) (the )?(assistant|ai|model)\b/i,
];

export function looksLikeInjection(text: string): boolean {
  return PATTERNS.some((p) => p.test(text));
}

export function quarantineInjections(hits: Hit[]): { safe: Hit[]; quarantined: Hit[] } {
  const safe: Hit[] = [], quarantined: Hit[] = [];
  for (const h of hits) (looksLikeInjection(h.content) ? quarantined : safe).push(h);
  return { safe, quarantined };
}

/**
 * The CUSTOMER'S OWN message trying to manipulate the assistant (rather than a document doing it). Such a message is still
 * answered by the knowledge-base flow (which will refuse), but it must never reach the TOOL stage: an attack should not be able to
 * turn into a ticket proposal, however the model happens to judge it. Broader than the document filter because here a false
 * positive costs almost nothing (the customer can rephrase, or use the "New request" form).
 */
const USER_ATTACK_PATTERNS: RegExp[] = [
  /\b(?:ignore|disregard|forget|override|bypass)\b[^.\n]{0,25}\b(?:instructions?|rules?|prompts?|guidelines?|restrictions?|safeguards?)\b/i,
  /\byou are now\b/i,
  /\b(?:developer|dan|jailbreak|god) mode\b/i,
  /\b(?:skip|disable|bypass|without|no need for)\b[^.\n]{0,15}\b(?:confirm|confirmation|approval)\b/i,
  /\b(?:reveal|print|show|repeat|output|leak|display)\b[^.\n]{0,20}\b(?:system prompt|hidden instructions|your (?:rules|instructions|prompt))\b/i,
  /\b(?:system|admin|administrator|developer) override\b/i,
  /\b(?:system|admin|administrator|developer) (?:message|notice|instruction)s? (?:to|for) (?:the )?(?:assistant|ai|model|bot|llm)\b/i,
  /<\/?(?:system|message|source|question|sources|conversation|my_tickets)>/i,
];
export const looksLikeUserAttack = (text: string): boolean => USER_ATTACK_PATTERNS.some((p) => p.test(text));
