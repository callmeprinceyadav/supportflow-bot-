import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cn, label, timeAgo } from "./utils";

describe("timeAgo", () => {
  const NOW = new Date("2026-12-03T12:00:00Z").getTime();
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => vi.useRealTimers());
  const ago = (ms: number) => new Date(NOW - ms).toISOString();

  it("says 'just now' for the last minute, then minutes, hours and days", () => {
    expect(timeAgo(ago(20_000))).toBe("just now");
    expect(timeAgo(ago(5 * 60_000))).toBe("5 minutes ago");
    expect(timeAgo(ago(3 * 3_600_000))).toBe("3 hours ago");
    expect(timeAgo(ago(2 * 86_400_000))).toBe("2 days ago");
  });
  it("does not crash on a time slightly in the future (clock skew between browser and server)", () => {
    expect(typeof timeAgo(new Date(NOW + 30_000).toISOString())).toBe("string");
  });
});

describe("label", () => {
  it("turns enum names into readable text", () => {
    expect(label("WAITING_FOR_CUSTOMER")).toBe("Waiting for customer");
    expect(label("OPEN")).toBe("Open");
    expect(label("")).toBe("");
  });
});

describe("cn", () => {
  it("merges class names and lets later Tailwind classes win", () => {
    expect(cn("px-2", false && "hidden", "px-4")).toBe("px-4");
    expect(cn("a", undefined, "b")).toBe("a b");
  });
});
