import { describe, expect, it } from "vitest";
import { parseBlocks, plainAnswer } from "./rich-text";

describe("parseBlocks (the assistant's light Markdown)", () => {
  it("splits an answer into a paragraph, a label, numbered steps and bullets", () => {
    const text = "Refunds are possible within 30 days [1].\n\n**How to ask**\n1. Open your order [1].\n2. Choose refund [2].\n\n- Sale items excluded [2].\n- Gift cards excluded [2].";
    expect(parseBlocks(text)).toEqual([
      { type: "p", lines: ["Refunds are possible within 30 days [1]."] },
      { type: "label", text: "How to ask" },
      { type: "ol", start: 1, items: ["Open your order [1].", "Choose refund [2]."] },
      { type: "ul", items: ["Sale items excluded [2].", "Gift cards excluded [2]."] },
    ]);
  });
  it("keeps line breaks inside a paragraph, and a numbered list keeps its starting number", () => {
    expect(parseBlocks("Line one\nline two")).toEqual([{ type: "p", lines: ["Line one", "line two"] }]);
    expect(parseBlocks("3. Third\n4. Fourth")).toEqual([{ type: "ol", start: 3, items: ["Third", "Fourth"] }]);
  });
  it("treats HTML as plain text (it is rendered as text nodes, never as markup)", () => {
    expect(parseBlocks('<img src=x onerror="alert(1)"> hello')).toEqual([{ type: "p", lines: ['<img src=x onerror="alert(1)"> hello'] }]);
  });
  it("a long bold sentence is not mistaken for a label", () => {
    const long = `**${"word ".repeat(30).trim()}**`;
    expect(parseBlocks(long)[0]!.type).toBe("p");
  });
});

describe("plainAnswer (Copy)", () => {
  it("drops citation markers and bold markers but keeps the structure", () => {
    expect(plainAnswer("Yes [1].\n**Steps**\n1. Open it [2].")).toBe("Yes.\nSteps\n1. Open it.");
  });
});
