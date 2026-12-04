/**
 * Small talk ("hi", "thanks", "bye") is not a question about the documentation. Searching the knowledge base for "hello" can only
 * end in "I couldn't find a reliable answer", which reads as broken. These messages get a fixed, friendly reply instead: no vector
 * search, no model call, no cost. Only messages that are NOTHING BUT small talk match; "hi, how do refunds work?" is a real question.
 */
export type SmallTalk = "greeting" | "thanks" | "goodbye";

const PATTERNS: [SmallTalk, RegExp][] = [
  ["greeting", /^(hi+|hello+|hey+|hiya|yo|greetings|namaste|good (morning|afternoon|evening|day))( there| team| all)?$/],
  ["thanks", /^(thanks?( you)?( so much| a lot| very much)?|thank u|thx|ty|cheers|great,? thanks?|ok(ay)?,? thanks?|perfect,? thanks?)$/],
  ["goodbye", /^(bye+|goodbye|see you|see ya|cya|that'?s all|nothing else|no thanks?|no,? thanks?)$/],
];

export function detectSmallTalk(text: string): SmallTalk | null {
  const t = text.toLowerCase().replace(/[!.,?\s🙂😊👋🙏]+$/u, "").replace(/^[\s👋]+/u, "").replace(/\s+/g, " ").trim();
  if (t.length === 0 || t.length > 40) return null;
  for (const [kind, re] of PATTERNS) if (re.test(t)) return kind;
  return null;
}

export function smallTalkReply(kind: SmallTalk, orgName: string, hasStarters: boolean): string {
  switch (kind) {
    case "greeting":
      return `Hi! I'm ${orgName}'s assistant. Ask me anything covered by our documentation and I'll answer with the sources I used.${hasStarters ? " Here are some things people often ask:" : ""}`;
    case "thanks":
      return "You're welcome! Is there anything else I can help you with?";
    case "goodbye":
      return "Glad I could help. If anything else comes up, just ask here, or send a request to our team.";
  }
}
