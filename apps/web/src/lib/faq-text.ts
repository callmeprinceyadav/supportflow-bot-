import type { FaqItem } from "@supportflow/shared";

/**
 * Turns pasted text into FAQ entries. Format: blocks separated by blank lines, each block "Q: question" then "A: answer"
 * (the answer may continue over several lines). Also accepts "Question:" / "Answer:". Anything that is not a complete pair is
 * reported, never silently dropped, so nothing an administrator pasted disappears without a word.
 */
export function parseFaqText(text: string): { items: FaqItem[]; problems: string[] } {
  const items: FaqItem[] = [], problems: string[] = [];
  const blocks = text.replace(/\r\n?/g, "\n").split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
  blocks.forEach((block, i) => {
    const m = /^(?:q|question)\s*[:.)-]\s*([\s\S]*?)\n\s*(?:a|answer)\s*[:.)-]\s*([\s\S]*)$/i.exec(block);
    const question = m?.[1]?.replace(/\s+/g, " ").trim(), answer = m?.[2]?.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
    if (!question || !answer) problems.push(`Entry ${i + 1} (“${block.slice(0, 40).replace(/\s+/g, " ")}${block.length > 40 ? "…" : ""}”) needs a “Q:” line followed by an “A:” line.`);
    else if (question.length < 3 || question.length > 300) problems.push(`Entry ${i + 1}: the question must be 3 to 300 characters.`);
    else if (answer.length > 4000) problems.push(`Entry ${i + 1}: the answer is longer than 4000 characters.`);
    else items.push({ question, answer });
  });
  return { items, problems };
}
