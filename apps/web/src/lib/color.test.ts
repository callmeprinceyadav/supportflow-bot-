import { describe, expect, it } from "vitest";
import { contrast, isHexColor, readableOn } from "./color";

describe("accent colour helpers", () => {
  it("accepts only #rrggbb", () => {
    for (const ok of ["#4338ca", "#FFFFFF", "#000000"]) expect(isHexColor(ok)).toBe(true);
    for (const bad of ["red", "#fff", "#12345", "#gggggg", "url(x)", "#4338ca;", "", null, undefined, 5]) expect(isHexColor(bad)).toBe(false);
  });
  it("matches the WCAG reference values", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#ffffff", "#ffffff")).toBeCloseTo(1, 5);
    expect(contrast("#777777", "#ffffff")).toBeCloseTo(4.48, 1);
  });
  it("picks readable text for dark, light and in-between accents, and always reaches at least 4.5:1", () => {
    expect(readableOn("#4338ca")).toBe("#ffffff"); // the default indigo
    expect(readableOn("#facc15")).toBe("#0f172a"); // yellow
    expect(readableOn("#ffffff")).toBe("#0f172a");
    expect(readableOn("#000000")).toBe("#ffffff");
    for (const c of ["#4338ca", "#0f766e", "#e11d48", "#f59e0b", "#84cc16", "#06b6d4", "#808080", "#767676", "#9ca3af", "#d97706"]) {
      expect(contrast(c, readableOn(c)), c).toBeGreaterThanOrEqual(4.5);
    }
  });
});
