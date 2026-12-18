import { describe, expect, it } from "vitest";
import { parseFaqText } from "./faq-text";

describe("parseFaqText", () => {
  it("reads Q:/A: pairs separated by blank lines, with multi-line answers", () => {
    const r = parseFaqText("Q: How do I reset my password?\nA: Click Forgot password.\nThen check your email.\n\nQ: Do you ship abroad?\nA: Yes.");
    expect(r.problems).toEqual([]);
    expect(r.items).toEqual([{ question: "How do I reset my password?", answer: "Click Forgot password.\nThen check your email." }, { question: "Do you ship abroad?", answer: "Yes." }]);
  });
  it("accepts Question:/Answer: in any case, Windows line endings and extra blank lines", () => {
    const r = parseFaqText("\r\nQUESTION: What is E-2205?\r\nANSWER: Recalibrate the sensor.\r\n\r\n\r\n\r\nquestion. Another one?\r\nanswer. Yes.\r\n");
    expect(r.items.map((i) => i.question)).toEqual(["What is E-2205?", "Another one?"]);
    expect(r.problems).toEqual([]);
  });
  it("reports entries it cannot use instead of dropping them silently", () => {
    const r = parseFaqText("Q: Fine question?\nA: Fine answer.\n\nJust a stray line\n\nQ: No answer here\n\nQ: x\nA: too short a question\n\nQ: Long?\nA: " + "a".repeat(4001));
    expect(r.items).toHaveLength(1);
    expect(r.problems).toHaveLength(4);
    expect(r.problems[0]).toMatch(/Entry 2 .*Just a stray line/);
    expect(r.problems[2]).toMatch(/Entry 4: the question/);
    expect(r.problems[3]).toMatch(/Entry 5: the answer is longer/);
  });
  it("empty input gives nothing and no problems", () => {
    expect(parseFaqText("  \n ")).toEqual({ items: [], problems: [] });
  });
});
