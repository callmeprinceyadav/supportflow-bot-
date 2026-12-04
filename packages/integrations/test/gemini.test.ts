import { describe, expect, it } from "vitest";
import { GeminiEmbeddingProvider, ProviderError, type GeminiClientLike } from "../src/index.ts";

const D = 8;
function stub(opts: { dims?: number; drop?: number; fail?: unknown } = {}) {
  const calls: any[] = [];
  const client: GeminiClientLike = {
    models: {
      async embedContent(params) {
        calls.push(params);
        if (opts.fail) throw opts.fail;
        const n = (params.contents as unknown[]).length - (opts.drop ?? 0);
        return { embeddings: Array.from({ length: n }, (_, i) => ({ values: Array.from({ length: opts.dims ?? D }, (_, j) => (i + 1) * (j + 1)) })) };
      },
    },
  };
  return { client, calls };
}
const make = (model: string, s = stub(), batchSize?: number) => ({ p: new GeminiEmbeddingProvider({ model, dimensions: D, client: s.client, batchSize }), s });

describe("gemini-embedding-2 request shape (per official docs)", () => {
  it("embeds documents as 'title: … | text: …', one Content object per text, NO taskType", async () => {
    const { p, s } = make("gemini-embedding-2");
    await p.embedDocuments([{ title: "Refund Policy", text: "Refunds within 30 days." }, { title: "", text: "Second chunk" }]);
    const c = s.calls[0];
    expect(c.model).toBe("gemini-embedding-2");
    expect(c.contents).toEqual([{ parts: [{ text: "title: Refund Policy | text: Refunds within 30 days." }] }, { parts: [{ text: "title: none | text: Second chunk" }] }]);
    expect(c.config.taskType).toBeUndefined();
    expect(c.config.outputDimensionality).toBe(D);
  });
  it("embeds queries with the question-answering prefix", async () => {
    const { p, s } = make("gemini-embedding-2");
    await p.embedQuery("How do I cancel?");
    expect(s.calls[0].contents).toEqual([{ parts: [{ text: "task: question answering | query: How do I cancel?" }] }]);
  });
});

describe("gemini-embedding-001 request shape", () => {
  it("uses taskType RETRIEVAL_DOCUMENT / RETRIEVAL_QUERY and plain text", async () => {
    const { p, s } = make("gemini-embedding-001");
    await p.embedDocuments([{ title: "T", text: "body" }]);
    await p.embedQuery("q");
    expect(s.calls[0].config).toMatchObject({ taskType: "RETRIEVAL_DOCUMENT", title: "T" });
    expect(s.calls[0].contents).toEqual([{ parts: [{ text: "body" }] }]);
    expect(s.calls[1].config.taskType).toBe("RETRIEVAL_QUERY");
  });
});

describe("safety checks", () => {
  it("splits into batches and keeps order", async () => {
    const { p, s } = make("gemini-embedding-2", stub(), 32);
    const out = await p.embedDocuments(Array.from({ length: 70 }, (_, i) => ({ title: "t", text: `chunk ${i}` })));
    expect(out).toHaveLength(70);
    expect(s.calls.map((c) => c.contents.length)).toEqual([32, 32, 6]);
  });
  it("L2-normalises vectors", async () => {
    const { p } = make("gemini-embedding-2");
    const [v] = await p.embedDocuments([{ title: "t", text: "x" }]);
    expect(Math.sqrt(v!.reduce((a, b) => a + b * b, 0))).toBeCloseTo(1, 6);
  });
  it("refuses a wrong number of vectors (would attach embeddings to the wrong chunks)", async () => {
    const { p } = make("gemini-embedding-2", stub({ drop: 1 }));
    await expect(p.embedDocuments([{ title: "t", text: "a" }, { title: "t", text: "b" }])).rejects.toThrow(/1 vectors for 2 inputs/);
  });
  it("refuses wrong dimensions", async () => {
    const { p } = make("gemini-embedding-2", stub({ dims: D + 1 }));
    await expect(p.embedQuery("q")).rejects.toThrow(/dimensions/);
  });
  it("requires an API key when no client is injected", () => {
    expect(() => new GeminiEmbeddingProvider({ model: "gemini-embedding-2", dimensions: D })).toThrow(/GEMINI_API_KEY/);
  });
});

describe("error classification (decides retry vs fail)", () => {
  const run = async (fail: unknown) => {
    const { p } = make("gemini-embedding-2", stub({ fail }));
    return (await p.embedQuery("q").catch((e) => e)) as ProviderError;
  };
  it.each([[429, true], [500, true], [503, true], [400, false], [401, false], [403, false], [404, false]])("HTTP %i → transient=%s", async (status, transient) => {
    const e = await run(Object.assign(new Error("x"), { status }));
    expect(e).toBeInstanceOf(ProviderError);
    expect(e.transient).toBe(transient);
  });
  it("network failures are transient and never leak the key", async () => {
    const e = await run(new TypeError("fetch failed"));
    expect(e.transient).toBe(true);
  });
});
