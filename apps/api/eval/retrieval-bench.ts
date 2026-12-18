/**
 * Retrieval benchmark: vector-only versus hybrid (vector + keyword) search on a knowledge base built to tell them apart.
 * Writes to the TEST database only. Uses the real embedding model when GEMINI_API_KEY is set (otherwise the offline stand-in: pipeline
 * check, not quality). Run:  npx tsx --env-file=../../.env eval/retrieval-bench.ts   (from apps/api)
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createEmbeddingProvider } from "@supportflow/integrations";
import { retrieve, type Hit } from "../src/modules/assistant/retrieval.ts";
import { newOrg, startTestApp } from "../test/helpers.ts";
import { CHUNKS, QUESTIONS } from "./retrieval-corpus.ts";

const { provider: embedder, isFake } = createEmbeddingProvider();
console.log(`embedder: ${embedder.id}${isFake ? "  (OFFLINE stand-in: results say nothing about real quality)" : ""}`);
// Embeddings are cached on disk (BENCH_CACHE), keyed by model + text: re-running the benchmark costs nothing, and rate limits (429) are retried with a pause.
const cacheFile = process.env.BENCH_CACHE;
const cache: Record<string, number[]> = cacheFile && existsSync(cacheFile) ? JSON.parse(readFileSync(cacheFile, "utf8")) : {};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function retry<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) { try { return await fn(); } catch (e) { if (i >= 8 || !/429|temporary/i.test(String(e))) throw e; await sleep(4000 * (i + 1)); } }
}
const saveCache = () => { if (cacheFile) writeFileSync(cacheFile, JSON.stringify(cache)); };
async function embedDocs(title: string, texts: string[]): Promise<number[][]> {
  const key = (t: string) => `D|${embedder.id}|${title}|${t}`;
  const need = texts.filter((t) => !cache[key(t)]);
  for (let i = 0; i < need.length; i += 10) {
    const batch = need.slice(i, i + 10);
    const v = await retry(() => embedder.embedDocuments(batch.map((text) => ({ title, text }))));
    batch.forEach((t, j) => { cache[key(t)] = v[j]!; });
    saveCache(); await sleep(1200);
  }
  return texts.map((t) => cache[key(t)]!);
}
async function embedQ(q: string): Promise<number[]> {
  const k = `Q|${embedder.id}|${q}`;
  if (!cache[k]) { cache[k] = await retry(() => embedder.embedQuery(q)); saveCache(); await sleep(300); }
  return cache[k]!;
}
const app = await startTestApp();
const org = await newOrg(app, "Helios Home");
const { prisma } = app.ctx;

// seed: one document per title, one chunk per entry, real embeddings
const byTitle = new Map<string, typeof CHUNKS>();
for (const c of CHUNKS) byTitle.set(c.title, [...(byTitle.get(c.title) ?? []), c]);
const idOf = new Map<string, string>(), labelOf = new Map<string, string>();
for (const [title, chunks] of byTitle) {
  const doc = await prisma.knowledgeDocument.create({ data: { organisationId: org.organisationId, uploadedById: org.userId, title, originalFilename: `${title}.pdf`, storageKey: `${org.organisationId}/${title}.pdf`, mimeType: "application/pdf", sizeBytes: 1, checksum: `sum-${title}`, status: "READY", pageCount: chunks.length, embeddingModel: embedder.id, processedAt: new Date() } });
  const vectors = await embedDocs(title, chunks.map((c) => c.text));
  for (let i = 0; i < chunks.length; i++) {
    const rows = await prisma.$queryRaw<{ id: string }[]>`INSERT INTO document_chunks (id, "organisationId", "documentId", "chunkIndex", "pageNumber", content, embedding) VALUES (gen_random_uuid(), ${org.organisationId}::uuid, ${doc.id}::uuid, ${i}, ${i + 1}, ${chunks[i]!.text}, ${`[${vectors[i]!.join(",")}]`}::vector) RETURNING id`;
    idOf.set(chunks[i]!.label, rows[0]!.id); labelOf.set(rows[0]!.id, chunks[i]!.label);
  }
}

interface Gate { name: string; minScore: number; margin: number; topK: number; relax: number; cover: number }
const MIN = embedder.id.startsWith("fake:") ? 0.25 : 0.6;
/** The gate as it is today (relax 0) and variants that let a strong keyword match through below the vector threshold. */
function gate(hits: Hit[], g: Gate): Hit[] {
  const top = Math.max(0, ...hits.map((h) => h.score));
  return hits.filter((h) => {
    const strong = g.relax > 0 && (h.keywordCover ?? 0) >= g.cover && h.score >= g.minScore - g.relax;
    return (h.score >= g.minScore && h.score >= top - g.margin) || strong;
  }).slice(0, g.topK);
}
const GATES: Gate[] = [
  { name: "gate as today", minScore: MIN, margin: 0.15, topK: 6, relax: 0, cover: 0 },
  { name: "keyword rescue -0.05, cover>=0.5", minScore: MIN, margin: 0.15, topK: 6, relax: 0.05, cover: 0.5 },
  { name: "keyword rescue -0.10, cover>=0.5", minScore: MIN, margin: 0.15, topK: 6, relax: 0.10, cover: 0.5 },
  { name: "keyword rescue -0.10, cover>=0.7", minScore: MIN, margin: 0.15, topK: 6, relax: 0.10, cover: 0.7 },
  { name: "keyword rescue -0.20, cover>=0.7", minScore: MIN, margin: 0.15, topK: 6, relax: 0.20, cover: 0.7 },
];

type Row = { q: string; group: string; gold: string[]; vec: Hit[]; hyb: Hit[]; h50: Hit[]; h25: Hit[] };
const OPTS = { hyb: { keywordMinCover: 0.5, keywordRareDf: 0 }, h50: { keywordMinCover: 0.6, keywordRareDf: 3 }, h25: { keywordMinCover: 0.6, keywordRareDf: 10 } } as const;
const rows: Row[] = [];
for (const item of QUESTIONS) {
  const qv = await embedQ(item.q);
  const vec = await retrieve(prisma, org.organisationId, embedder.id, qv, 20);
  const hyb = await retrieve(prisma, org.organisationId, embedder.id, qv, 20, { queryText: item.q, keywordLimit: 20, ...OPTS.hyb });
  const h50 = await retrieve(prisma, org.organisationId, embedder.id, qv, 20, { queryText: item.q, keywordLimit: 20, ...OPTS.h50 });
  const h25 = await retrieve(prisma, org.organisationId, embedder.id, qv, 20, { queryText: item.q, keywordLimit: 20, ...OPTS.h25 });
  rows.push({ q: item.q, group: item.group, gold: item.gold, vec, hyb, h50, h25 });
}

const rank = (hits: Hit[], gold: string[]) => { const i = hits.findIndex((h) => gold.includes(labelOf.get(h.chunkId)!)); return i < 0 ? Infinity : i + 1; };
const pct = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(0)}%` : "-").padStart(5);
const out: string[] = [];
const log = (s = "") => { out.push(s); console.log(s); };

log(`# Retrieval benchmark: vector-only vs hybrid\n\nEmbedding model: \`${embedder.id}\`${isFake ? " (offline stand-in)" : ""}. ${CHUNKS.length} chunks, ${QUESTIONS.length} questions. Candidates per mode: 20.\n`);
const MODES = [["vector-only", "vec"], ["hybrid: digit words only", "hyb"], ["hybrid: digit words + words in <=3 chunks", "h50"], ["hybrid: digit words + words in <=10 chunks", "h25"]] as const;
log("## Where the right chunk lands (answerable questions)\n\n| group | n | mode | @1 | @3 | @6 | MRR |\n|---|---|---|---|---|---|---|");
for (const grp of ["identifier", "paraphrase", "mixed", "all"]) {
  const rs = rows.filter((r) => r.gold.length && (grp === "all" || r.group === grp));
  for (const [name, k] of MODES) {
    const f = (n: number) => rs.filter((r) => rank(r[k], r.gold) <= n).length;
    log(`| ${grp} | ${rs.length} | ${name} | ${pct(f(1), rs.length)} | ${pct(f(3), rs.length)} | ${pct(f(6), rs.length)} | ${(rs.reduce((a, r) => a + 1 / rank(r[k], r.gold), 0) / rs.length).toFixed(3)} |`);
  }
}

log("\n## What the evidence gate lets through\n\n\"Found\" = a correct chunk is in the evidence given to the model. \"False pass\" = an unanswerable question still gets evidence (so the model is asked and must refuse itself).\n");
log("| retrieval + gate | found (answerable) | found: identifier | found: paraphrase | found: mixed | false pass (unanswerable) |\n|---|---|---|---|---|---|");
const ans = rows.filter((r) => r.gold.length), un = rows.filter((r) => !r.gold.length);
for (const [mode, key] of MODES) {
  for (const g of GATES) {
    if (mode === "vector-only" && g.relax > 0) continue;
    const found = (rs: Row[]) => rs.filter((r) => gate(r[key], g).some((h) => r.gold.includes(labelOf.get(h.chunkId)!))).length;
    const grp = (name: string) => ans.filter((r) => r.group === name);
    log(`| ${mode}, ${g.name} | ${pct(found(ans), ans.length)} | ${pct(found(grp("identifier")), grp("identifier").length)} | ${pct(found(grp("paraphrase")), grp("paraphrase").length)} | ${pct(found(grp("mixed")), grp("mixed").length)} | ${un.filter((r) => gate(r[key], g).length > 0).length} of ${un.length} |`);
  }
}

log("\n## Questions where the two modes differ (rank of the right chunk, vector -> hybrid, digit words only)\n");
for (const r of ans) { const a = rank(r.vec, r.gold), b = rank(r.hyb, r.gold); if (a !== b) log(`- \`${r.q}\` [${r.group}]: ${a === Infinity ? "not found" : "#" + a} -> ${b === Infinity ? "not found" : "#" + b}`); }
log("\n## Cosine scores of the right chunk (answerable) vs the best chunk (unanswerable), real distribution\n");
const rng = (xs: number[]) => (xs.length ? `${Math.min(...xs).toFixed(3)} to ${Math.max(...xs).toFixed(3)}` : "-");
for (const grp of ["identifier", "paraphrase", "mixed"]) log(`- ${grp}: right chunk ${rng(ans.filter((r) => r.group === grp).map((r) => r.vec.find((h) => r.gold.includes(labelOf.get(h.chunkId)!))?.score ?? 0))}`);
log(`- unanswerable: best chunk ${rng(un.map((r) => r.vec[0]?.score ?? 0))}`);

const file = process.env.BENCH_OUT;
if (file) writeFileSync(file, out.join("\n") + "\n");
await app.close();
