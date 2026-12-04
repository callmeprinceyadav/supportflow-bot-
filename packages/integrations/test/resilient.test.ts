import { describe, expect, it } from "vitest";
import { ProviderError, ResilientGenerationProvider, type GenerationProvider, type GenerationRequest } from "../src/index.ts";

const req: GenerationRequest = { system: "s", user: "u", schema: {}, maxOutputTokens: 10 };
const ok = (text: string) => ({ text, inputTokens: 1, outputTokens: 1, finishReason: "STOP", blocked: false });
function provider(id: string, steps: (Error | string)[]): GenerationProvider & { calls: number } {
  let i = 0;
  const next = () => { const s = steps[Math.min(i++, steps.length - 1)]!; if (s instanceof Error) throw s; return s; };
  const p = {
    id, calls: 0,
    async generateJson() { p.calls++; return ok(next()); },
    async callTools() { p.calls++; const s = next(); return { calls: [{ name: s, args: {} }], inputTokens: 1, outputTokens: 1, finishReason: "STOP", blocked: false }; },
  };
  return p;
}
const transient = (status = 503) => new ProviderError(`temporary ${status}`, true, status);
const fast = { sleep: async () => undefined };
const clock = (start = 0) => { let t = start; return { now: () => t, advance: (ms: number) => { t += ms; } }; };

describe("ResilientGenerationProvider", () => {
  it("returns the first model's answer and names the model that answered", async () => {
    const a = provider("A", ["from-a"]), b = provider("B", ["from-b"]);
    const r = await new ResilientGenerationProvider([a, b], fast).generateJson(req);
    expect([r.text, r.model, a.calls, b.calls]).toEqual(["from-a", "A", 1, 0]);
  });
  it("retries a transient failure on the same model before moving on", async () => {
    const a = provider("A", [transient(), "recovered"]), b = provider("B", ["from-b"]);
    const r = await new ResilientGenerationProvider([a, b], { ...fast, retriesPerModel: 1 }).generateJson(req);
    expect([r.text, r.model, a.calls, b.calls]).toEqual(["recovered", "A", 2, 0]);
  });
  it("falls back to the next model when the first stays overloaded, and reports that model", async () => {
    const a = provider("A", [transient()]), b = provider("B", ["from-b"]);
    const r = await new ResilientGenerationProvider([a, b], { ...fast, retriesPerModel: 1 }).generateJson(req);
    expect([r.text, r.model, a.calls, b.calls]).toEqual(["from-b", "B", 2, 1]);
  });
  it("by default does NOT retry the failing model when a fallback exists (the next model is the retry)", async () => {
    const a = provider("A", [transient()]), b = provider("B", ["from-b"]);
    await new ResilientGenerationProvider([a, b], fast).generateJson(req);
    expect(a.calls).toBe(1);
  });
  it("with a single model it does retry once", async () => {
    const a = provider("A", [transient(), "second-time"]);
    expect((await new ResilientGenerationProvider([a], fast).generateJson(req)).text).toBe("second-time");
    expect(a.calls).toBe(2);
  });
  it("skips a retired model (404) immediately without retrying it", async () => {
    const a = provider("A", [new ProviderError("gone", false, 404)]), b = provider("B", ["from-b"]);
    const r = await new ResilientGenerationProvider([a, b], fast).generateJson(req);
    expect([r.model, a.calls]).toEqual(["B", 1]);
  });
  it.each([400, 401, 403])("does NOT fall back on a permanent %i (another model cannot fix a bad key or request)", async (status) => {
    const a = provider("A", [new ProviderError("nope", false, status)]), b = provider("B", ["from-b"]);
    await expect(new ResilientGenerationProvider([a, b], fast).generateJson(req)).rejects.toMatchObject({ status });
    expect(b.calls).toBe(0);
  });
  it("throws the last error when every model fails transiently", async () => {
    const a = provider("A", [transient(503)]), b = provider("B", [transient(429)]);
    await expect(new ResilientGenerationProvider([a, b], fast).generateJson(req)).rejects.toMatchObject({ status: 429, transient: true });
  });
  it("lets non-provider errors (bugs) through untouched", async () => {
    const a: GenerationProvider = { id: "A", generateJson: async () => { throw new TypeError("bug"); }, callTools: async () => { throw new TypeError("bug"); } };
    await expect(new ResilientGenerationProvider([a, provider("B", ["x"])], fast).generateJson(req)).rejects.toThrow(TypeError);
  });
  it("describes its chain and rejects an empty one", () => {
    expect(new ResilientGenerationProvider([provider("A", ["x"]), provider("B", ["x"])]).id).toBe("A → B");
    expect(() => new ResilientGenerationProvider([])).toThrow();
  });
});

describe("circuit breaker", () => {
  it("after a model fails, later requests skip it (no waiting on a known-bad model) until the cool-down ends", async () => {
    const c = clock();
    const a = provider("A", [transient(), transient(), "A-is-back"]), b = provider("B", ["from-b"]);
    const r = new ResilientGenerationProvider([a, b], { ...fast, cooldownMs: 60_000, now: c.now });
    expect((await r.generateJson(req)).model).toBe("B"); // A fails (1 call), B answers
    expect(r.cooling()).toEqual(["A"]);
    for (let i = 0; i < 5; i++) expect((await r.generateJson(req)).model).toBe("B");
    expect(a.calls).toBe(1); // A was NOT asked again during the cool-down
    c.advance(61_000);
    expect(r.cooling()).toEqual([]);
    expect((await r.generateJson(req)).model).toBe("B"); // probed again: still down -> breaker re-opens
    expect(a.calls).toBe(2);
    expect(r.cooling()).toEqual(["A"]);
    c.advance(61_000);
    expect((await r.generateJson(req)).model).toBe("A"); // recovered: answers again
    expect(r.cooling()).toEqual([]);
  });
  it("when EVERY model is cooling down it still tries them (never fails closed)", async () => {
    const c = clock();
    const a = provider("A", [transient(), "A-ok"]), b = provider("B", [transient(), "B-ok"]);
    const r = new ResilientGenerationProvider([a, b], { ...fast, now: c.now });
    await expect(r.generateJson(req)).rejects.toBeInstanceOf(ProviderError);
    expect(r.cooling()).toEqual(["A", "B"]);
    expect((await r.generateJson(req)).model).toBe("A"); // both cooling, but we try anyway and it works
  });
  it("a retired model (404) is skipped for a long time", async () => {
    const c = clock();
    const a = provider("A", [new ProviderError("gone", false, 404)]), b = provider("B", ["from-b"]);
    const r = new ResilientGenerationProvider([a, b], { ...fast, cooldownMs: 1000, now: c.now });
    await r.generateJson(req);
    c.advance(5 * 60_000);
    await r.generateJson(req);
    expect(a.calls).toBe(1);
  });
});

describe("tool calls get the same protection", () => {
  it("callTools falls back, reports the answering model, and shares the circuit breaker with generateJson", async () => {
    const c = clock();
    const a = provider("A", [transient()]), b = provider("B", ["tool-b"]);
    const r = new ResilientGenerationProvider([a, b], { ...fast, now: c.now });
    const first = await r.callTools({ system: "s", user: "u", tools: [], maxOutputTokens: 10 });
    expect([first.model, first.calls[0]!.name]).toEqual(["B", "tool-b"]);
    expect(r.cooling()).toEqual(["A"]);
    expect((await r.generateJson(req)).model).toBe("B"); // A is already known to be down: skipped for JSON calls too
    expect(a.calls).toBe(1);
  });
});
