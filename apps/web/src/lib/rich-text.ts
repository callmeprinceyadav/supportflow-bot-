/**
 * The assistant's "light Markdown": paragraphs, "- " bullets, "1. " steps, **bold**, a bold label on its own line, and [n]
 * citation markers. Pure functions (no React) so they are easy to test; components/rich-answer.tsx renders the result.
 */
export type Block =
  | { type: "p"; lines: string[] }
  | { type: "label"; text: string }
  | { type: "ul"; items: string[] }
  | { type: "ol"; start: number; items: string[] };

const BULLET = /^\s*[-*•]\s+(.*)$/;
const STEP = /^\s*(\d{1,2})[.)]\s+(.*)$/;
const LABEL = /^\s*(?:#{1,6}\s+(.+?)|\*\*([^*]{1,80})\*\*:?)\s*$/;

export function parseBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  const last = () => blocks[blocks.length - 1];
  for (const line of text.split("\n")) {
    if (!line.trim()) { blocks.push({ type: "p", lines: [] }); continue; } // paragraph break (empty ones are dropped below)
    const b = BULLET.exec(line), s = STEP.exec(line), l = LABEL.exec(line);
    const prev = last();
    if (b) { if (prev?.type === "ul") prev.items.push(b[1]!); else blocks.push({ type: "ul", items: [b[1]!] }); }
    else if (s) { if (prev?.type === "ol") prev.items.push(s[2]!); else blocks.push({ type: "ol", start: Number(s[1]), items: [s[2]!] }); }
    else if (l) blocks.push({ type: "label", text: (l[1] ?? l[2])! });
    else if (prev?.type === "p") prev.lines.push(line.trim());
    else blocks.push({ type: "p", lines: [line.trim()] });
  }
  return blocks.filter((b) => b.type !== "p" || b.lines.length > 0);
}

/** The answer as plain text for "Copy": markers and ** removed, structure kept. */
export function plainAnswer(text: string): string {
  return text.replace(/\s*\[\d+\]/g, "").replace(/\*\*([^*]+)\*\*/g, "$1").trim();
}
