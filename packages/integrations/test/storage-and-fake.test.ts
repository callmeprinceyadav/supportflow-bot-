import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HashEmbeddingProvider, LocalStorage, createEmbeddingProvider } from "../src/index.ts";

let dir: string, storage: LocalStorage;
beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "sf-storage-")); storage = new LocalStorage(dir); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

describe("LocalStorage", () => {
  it("round-trips bytes and delete is idempotent", async () => {
    await storage.put("org1/abc.pdf", Buffer.from("hello"));
    expect((await storage.get("org1/abc.pdf")).toString()).toBe("hello");
    await storage.delete("org1/abc.pdf");
    await storage.delete("org1/abc.pdf");
    await expect(storage.get("org1/abc.pdf")).rejects.toThrow();
  });
  it.each(["../escape.pdf", "org/../../etc/passwd", "/etc/passwd", "a/./b", "a//b", "", "bad\0key", "a b.pdf", "..\\x"])("rejects hostile key %j", async (key) => {
    await expect(storage.put(key, Buffer.from("x"))).rejects.toThrow(/Invalid storage key/);
    await expect(storage.get(key)).rejects.toThrow();
  });
  it("leaves no temp files behind", async () => {
    await storage.put("org2/x.pdf", Buffer.from("1"));
    expect((await readdir(path.join(dir, "org2"))).every((f) => !f.endsWith(".tmp"))).toBe(true);
  });
});

describe("HashEmbeddingProvider (offline stand-in)", () => {
  const p = new HashEmbeddingProvider(768);
  const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i]!, 0);
  it("is deterministic, 768-dim and unit length", async () => {
    const [a] = await p.embedDocuments([{ title: "t", text: "refund policy thirty days" }]);
    const [b] = await p.embedDocuments([{ title: "t", text: "refund policy thirty days" }]);
    expect(a).toEqual(b);
    expect(a).toHaveLength(768);
    expect(dot(a!, a!)).toBeCloseTo(1, 6);
  });
  it("ranks a text sharing words above an unrelated one", async () => {
    const q = await p.embedQuery("how do I get a refund");
    const [near, far] = await p.embedDocuments([{ title: "Refunds", text: "You can get a refund within thirty days" }, { title: "Shipping", text: "Parcels travel by courier to your warehouse" }]);
    expect(dot(q, near!)).toBeGreaterThan(dot(q, far!));
  });
  it("tags its vectors so they can't be mixed with real ones", () => {
    expect(p.id).toBe("fake:hash-v1:768");
  });
});

describe("createEmbeddingProvider", () => {
  it("falls back to the fake provider without a key, uses gemini with one", () => {
    expect(createEmbeddingProvider({}).isFake).toBe(true);
    const g = createEmbeddingProvider({ GEMINI_API_KEY: "k" });
    expect(g.isFake).toBe(false);
    expect(g.provider.id).toBe("gemini:gemini-embedding-2:768");
  });
  it("rejects an unknown provider name", () => {
    expect(() => createEmbeddingProvider({ EMBEDDINGS_PROVIDER: "openai" })).toThrow(/Unknown EMBEDDINGS_PROVIDER/);
  });
});
