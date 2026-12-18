import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ScriptedGenerationProvider } from "@supportflow/integrations/testing";
import { keywordTerms, retrieve, selectEvidence, type Hit } from "../src/modules/assistant/retrieval.ts";
import { defaultRagConfig } from "../src/modules/assistant/rag-config.ts";
import { newCustomer, newOrg, seedKnowledge, startTestApp, type TestApp } from "./helpers.ts";

// Phase 14: hybrid search. Keyword matching on distinctive words (codes, versions, part numbers) joins the vector search; the evidence gate still looks at cosine only.
let app: TestApp, org: Awaited<ReturnType<typeof newOrg>>, other: Awaited<ReturnType<typeof newOrg>>;
const gen = new ScriptedGenerationProvider([]);
const CODES = Array.from({ length: 30 }, (_, i) => 3000 + i * 7);
const model = () => app.ctx.ai.embedder.id;
/** A question vector that points AWAY from every chunk (an unrelated sentence), so only the keyword side can find the right one. */
const wrongVector = () => app.ctx.ai.embedder.embedQuery("sunshine banana orchestra velvet");
const hybridOpts = (q: string) => ({ queryText: q, keywordLimit: 20, keywordMinCover: 0.5, keywordRareDf: 0 });
const idsOf = (hits: Hit[]) => hits.map((h) => h.chunkId);
let docs: Awaited<ReturnType<typeof seedKnowledge>>;

beforeAll(async () => {
  app = await startTestApp({ generator: gen, rag: { minScore: 0.25 } });
  org = await newOrg(app, "Hybrid Co");
  other = await newOrg(app, "Other Co");
  docs = await seedKnowledge(app, org, [
    { title: "Error codes", pages: CODES.map((n) => `Error E-${n} means the device ${["lost its link", "overheated", "ran out of memory"][n % 3]}. Restart it and try again, reference ${n}.`) },
    { title: "Firmware", pages: ["Firmware v7.1.0 added camera support.", "Firmware v7.2.4 improved range.", "Firmware v7.3.2 added Thread."] },
    { title: "Policies", pages: ["You can return products within 45 days for a full refund.", "Shipping takes three to five business days."] },
  ]);
  // another organisation owns the SAME code with a different meaning: it must never surface for Hybrid Co
  await seedKnowledge(app, other, [{ title: "Their codes", pages: [`Error E-${CODES[3]} means their secret internal fault. TOPSECRET-OTHER-ORG.`] }]);
});
afterAll(async () => { await app.close(); });

describe("question words", () => {
  it("drops everyday words, keeps codes, versions and numbers, splits on punctuation, lower-cases", () => {
    expect(keywordTerms("What does E-2205 mean?")).toEqual(["2205", "mean"]);
    expect(keywordTerms("what's new in v7.2.4")).toEqual(["new", "v7", "2", "4"]);
    expect(keywordTerms("Is HX-3302 still SOLD?")).toEqual(["hx", "3302", "still", "sold"]);
    expect(keywordTerms("a an the of")).toEqual([]);
    expect(keywordTerms("")).toEqual([]);
  });
  it("keeps letters of any language, removes duplicates, and caps the number of words", () => {
    expect(keywordTerms("Café café ÜBER 日本語")).toEqual(["café", "über", "日本語"]);
    expect(keywordTerms(Array.from({ length: 40 }, (_, i) => `word${i}`).join(" "))).toHaveLength(12);
  });
  it("reduces operators and SQL-looking text to plain words", () => {
    expect(keywordTerms("'; DROP TABLE users; -- & | ! ( ) :* <->")).toEqual(["drop", "table", "users"]);
  });
});

describe("the search column", () => {
  it("is filled by the database and follows the content (nothing for the application to maintain)", async () => {
    const chunkId = docs[1]!.chunkIds[1]!;
    const q = (term: string) => app.ctx.prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM document_chunks WHERE id = ${chunkId}::uuid AND search_tsv @@ plainto_tsquery('simple', ${term})`;
    expect(Number((await q("v7"))[0]!.n)).toBe(1);
    expect(Number((await q("2"))[0]!.n)).toBe(1); // "v7.2.4" is stored as the words v7, 2, 4
    await app.ctx.prisma.$executeRaw`UPDATE document_chunks SET content = 'Totally different text about zebra' WHERE id = ${chunkId}::uuid`;
    expect(Number((await q("v7"))[0]!.n)).toBe(0);
    expect(Number((await q("zebra"))[0]!.n)).toBe(1);
    await app.ctx.prisma.$executeRaw`UPDATE document_chunks SET content = 'Firmware v7.2.4 improved range.' WHERE id = ${chunkId}::uuid`;
  });
});

describe("hybrid retrieval", () => {
  it("finds the exact code even when the vectors point somewhere else; vector-only does not", async () => {
    const code = CODES[11]!, gold = docs[0]!.chunkIds[11]!;
    const qv = await wrongVector();
    const vectorOnly = await retrieve(app.ctx.prisma, org.organisationId, model(), qv, 10);
    const hybrid = await retrieve(app.ctx.prisma, org.organisationId, model(), qv, 10, hybridOpts(`What does E-${code} mean?`));
    expect(idsOf(vectorOnly)).not.toContain(gold); // the premise: vectors alone miss it
    expect(hybrid[0]!.chunkId).toBe(gold);
    expect(hybrid[0]!.keywordCover).toBeGreaterThanOrEqual(0.5);
  });
  it("tells similar versions apart by their digits", async () => {
    const hits = await retrieve(app.ctx.prisma, org.organisationId, model(), await wrongVector(), 10, hybridOpts("what changed in v7.3.2"));
    expect(hits[0]!.chunkId).toBe(docs[1]!.chunkIds[2]!);
  });
  it("every hit carries its COSINE score, also the ones found only by keyword (the gate depends on it)", async () => {
    const hits = await retrieve(app.ctx.prisma, org.organisationId, model(), await wrongVector(), 10, hybridOpts(`E-${CODES[5]}`));
    expect(hits.every((h) => Number.isFinite(h.score) && h.score <= 1 && h.score >= -1)).toBe(true);
    const direct = await app.ctx.ai.embedder.embedDocuments([{ title: "Error codes", text: `Error E-${CODES[5]} means the device ${["lost its link", "overheated", "ran out of memory"][CODES[5]! % 3]}. Restart it and try again, reference ${CODES[5]}.` }]);
    expect(direct).toHaveLength(1); // (the chunk's own cosine is checked against vector-only below)
    const vec = await retrieve(app.ctx.prisma, org.organisationId, model(), await wrongVector(), 40);
    const kw = hits.find((h) => h.keywordCover != null)!;
    expect(kw.score).toBeCloseTo(vec.find((h) => h.chunkId === kw.chunkId)!.score, 6);
  });
  it("never returns another organisation's chunk, even for an identical code", async () => {
    const hits = await retrieve(app.ctx.prisma, org.organisationId, model(), await wrongVector(), 30, hybridOpts(`E-${CODES[3]}`));
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some((h) => /TOPSECRET-OTHER-ORG|secret internal fault/.test(h.content))).toBe(false);
    const theirs = await retrieve(app.ctx.prisma, other.organisationId, model(), await wrongVector(), 30, hybridOpts(`E-${CODES[3]}`));
    expect(theirs[0]!.content).toContain("TOPSECRET-OTHER-ORG");
    expect(theirs.some((h) => h.content.includes("lost its link") || h.content.includes("overheated"))).toBe(false);
  });
  it("ignores chunks made by a different embedding model (their vectors are not comparable)", async () => {
    await app.ctx.prisma.knowledgeDocument.update({ where: { id: docs[1]!.id }, data: { embeddingModel: "someone-elses-model" } });
    try {
      const hits = await retrieve(app.ctx.prisma, org.organisationId, model(), await wrongVector(), 30, hybridOpts("v7.3.2"));
      expect(hits.some((h) => docs[1]!.chunkIds.includes(h.chunkId))).toBe(false);
    } finally { await app.ctx.prisma.knowledgeDocument.update({ where: { id: docs[1]!.id }, data: { embeddingModel: model() } }); }
  });
  it("everyday words alone change nothing: the order is exactly the vector order", async () => {
    const qv = await app.ctx.ai.embedder.embedQuery("how long do I have to return a product for a refund");
    const a = await retrieve(app.ctx.prisma, org.organisationId, model(), qv, 20);
    const b = await retrieve(app.ctx.prisma, org.organisationId, model(), qv, 20, hybridOpts("how long do I have to return a product for a refund"));
    expect(idsOf(b)).toEqual(idsOf(a));
    expect(b.every((h) => h.keywordCover == null)).toBe(true);
  });
  it("a chunk that holds only a small share of the question's codes is not a keyword match", async () => {
    const q = `Compare E-${CODES[1]} and E-${CODES[2]} and E-${CODES[3]} and E-${CODES[4]}`;
    const hits = await retrieve(app.ctx.prisma, org.organisationId, model(), await wrongVector(), 30, { ...hybridOpts(q), keywordMinCover: 0.5 });
    expect(hits.some((h) => h.keywordCover != null)).toBe(false); // each chunk has 1 of 4 codes = 25% cover
    const loose = await retrieve(app.ctx.prisma, org.organisationId, model(), await wrongVector(), 30, { ...hybridOpts(q), keywordMinCover: 0.2 });
    expect(loose.filter((h) => h.keywordCover != null).length).toBeGreaterThanOrEqual(4);
  });
  it("a common number counts for less than a rare code: a chunk with only the common one is not a match", async () => {
    const extra = await seedKnowledge(app, org, [{ title: "Widget guide", pages: [
      "Widget step 7 code 9123 is the one you need.",
      ...Array.from({ length: 12 }, (_, i) => `Widget step 7 variant ${["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet", "kilo", "lima"][i]} notes.`),
    ] }]);
    const hits = await retrieve(app.ctx.prisma, org.organisationId, model(), await wrongVector(), 40, hybridOpts("7 9123"));
    const matches = hits.filter((h) => h.keywordCover != null);
    expect(matches.map((h) => h.chunkId)).toEqual([extra[0]!.chunkIds[0]!]); // all 13 contain "7"; only one also holds the rare code
    expect(matches[0]!.keywordCover).toBeCloseTo(1, 5);
  });
  it("a code that exists nowhere finds nothing by keyword", async () => {
    const hits = await retrieve(app.ctx.prisma, org.organisationId, model(), await wrongVector(), 30, hybridOpts("What does E-9999 mean?"));
    expect(hits.every((h) => h.keywordCover == null)).toBe(true);
  });
  it("hostile question text is plain data: no error, no effect", async () => {
    for (const q of ["'; DROP TABLE document_chunks; --", "E-3000 & !foo | (bar) :* <->", "\\ ' \" % _ $1 ${x}", "💥 E-3007 ‮"]) {
      const hits = await retrieve(app.ctx.prisma, org.organisationId, model(), await wrongVector(), 10, hybridOpts(q));
      expect(Array.isArray(hits)).toBe(true);
    }
    expect(await app.ctx.prisma.documentChunk.count({ where: { organisationId: org.organisationId } })).toBeGreaterThan(30);
  });
  it("without question text, or with the keyword limit at 0, it is the plain vector search", async () => {
    const qv = await wrongVector();
    const plain = await retrieve(app.ctx.prisma, org.organisationId, model(), qv, 10);
    expect(idsOf(await retrieve(app.ctx.prisma, org.organisationId, model(), qv, 10, { keywordLimit: 20 }))).toEqual(idsOf(plain));
    expect(idsOf(await retrieve(app.ctx.prisma, org.organisationId, model(), qv, 10, { queryText: "E-3007", keywordLimit: 0 }))).toEqual(idsOf(plain));
  });
});

describe("the evidence gate", () => {
  const hit = (id: string, score: number, keywordCover: number | null = null): Hit => ({ chunkId: id, documentId: "d", title: "T", page: 1, content: "text", score, keywordCover });
  const cfg = { minScore: 0.6, relativeMargin: 0.15, topK: 6, maxContextChars: 9000 };
  it("judges by the highest cosine even when the blend puts a weaker chunk first", () => {
    const chosen = selectEvidence([hit("kw", 0.7, 1), hit("vec", 0.8)], cfg);
    expect(chosen.map((s) => s.chunkId)).toEqual(["kw", "vec"]); // blend order is kept; the weaker cosine is still within the margin of the best
    expect(selectEvidence([hit("kw", 0.62, 1), hit("vec", 0.8)], cfg).map((s) => s.chunkId)).toEqual(["vec"]); // 0.62 is more than 0.15 behind the best cosine (0.8)
  });
  it("a keyword match alone is never evidence: below the cosine threshold it is dropped", () => {
    expect(selectEvidence([hit("kw", 0.45, 1)], cfg)).toEqual([]);
  });
});

describe("in the assistant", () => {
  it("records which retrieved chunks were keyword matches, and RAG_HYBRID off turns it all off", async () => {
    const code = CODES[8]!;
    const customer = await newCustomer(app, (await org.client.get("/org")).body.slug);
    gen.reset({ answerable: true, used_sources: [1], clarifying_question: "", answer: "It means the device lost its link [1].", follow_up_questions: [] });
    const res = await customer.client.post("/assistant/messages", { text: `What does E-${code} mean?` });
    expect(res.status).toBe(200);
    const meta = (await app.ctx.prisma.message.findFirst({ where: { id: res.body.assistantMessage.id }, select: { meta: true } }))!.meta as { retrieved: { chunkId: string; keyword?: number }[]; retrievalQuery: string };
    expect(meta.retrieved.some((r) => r.keyword !== undefined && r.keyword >= 0.5)).toBe(true);

    const off = await startTestApp({ keepData: true, generator: gen, rag: { minScore: 0.25, hybrid: false } });
    try {
      const c2 = await newCustomer(off, (await org.client.get("/org")).body.slug);
      const r2 = await c2.client.post("/assistant/messages", { text: `What does E-${code} mean?` });
      const m2 = (await off.ctx.prisma.message.findFirst({ where: { id: r2.body.assistantMessage.id }, select: { meta: true } }))!.meta as { retrieved: { keyword?: number }[] };
      expect(m2.retrieved.every((r) => r.keyword === undefined)).toBe(true);
    } finally { await off.close(); }
  });
  it("hybrid is on by default and RAG_HYBRID=off disables it", () => {
    expect(defaultRagConfig("gemini:x", {}).hybrid).toBe(true);
    expect(defaultRagConfig("gemini:x", { RAG_HYBRID: "off" }).hybrid).toBe(false);
  });
});
