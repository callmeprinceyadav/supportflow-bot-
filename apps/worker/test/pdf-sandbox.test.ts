import { deflateSync } from "node:zlib";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makePdf } from "@supportflow/integrations/testing";
import { PermanentError } from "../src/ingest/errors.ts";
import { extractPdfIsolated } from "../src/ingest/pdf-sandbox.ts";

const fixture = (name: string) => path.resolve(import.meta.dirname, "fixtures", name);

/** Builds a minimal hand-written PDF (so we can make hostile variants that real PDF writers would never produce). */
function rawPdf(objs: string[], trailerExtra = ""): Buffer {
  let body = "%PDF-1.4\n"; const offs: number[] = [];
  objs.forEach((o, i) => { offs.push(body.length); body += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = body.length;
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<</Size ${objs.length + 1}/Root 1 0 R${trailerExtra}>>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}
const page = (contents: string) => `<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]${contents}/Resources<</Font<</F1 5 0 R>>>>>>`;
const font = "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>";
const stream = (t: string) => `<</Length ${t.length}>>\nstream\n${t}\nendstream`;
const catalog = "<</Type/Catalog/Pages 2 0 R>>", pages = (count = 1) => `<</Type/Pages/Kids[3 0 R]/Count ${count}>>`;

const pids: number[] = [];
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
afterEach(() => { for (const p of pids.splice(0)) if (alive(p)) process.kill(p, "SIGKILL"); });
const run = (buf: Buffer, opts: Parameters<typeof extractPdfIsolated>[1] = {}) => extractPdfIsolated(buf, { ...opts, onSpawn: (pid) => pids.push(pid) });

describe("extraction in a disposable process", () => {
  it("returns the same text a normal in-process parse would", async () => {
    const r = await run(await makePdf(["FIRST PAGE refund policy text.", "SECOND PAGE shipping text."]));
    expect(r.pageCount).toBe(2);
    expect(r.pages[0]).toContain("refund policy");
    expect(r.pages[1]).toContain("shipping");
  });

  it("the child process is gone afterwards", async () => {
    await run(await makePdf(["tidy"]));
    await new Promise((r) => setTimeout(r, 100));
    expect(pids.every((p) => !alive(p))).toBe(true);
  });
});

describe("hostile PDFs end in a clean outcome: no hang, no crash of the worker", () => {
  const corpus: [string, Buffer, "error" | "text"][] = [
    ["header only", Buffer.from("%PDF-1.7\n%%EOF"), "error"],
    ["random bytes after a PDF header", Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.from(Array.from({ length: 4000 }, (_, i) => (i * 131) % 256))]), "error"],
    ["truncated in the middle", rawPdf([catalog, pages(), page("/Contents 4 0 R"), stream("BT /F1 12 Tf 20 100 Td (Hello) Tj ET"), font]).subarray(0, 300), "error"],
    ["claims a million pages", rawPdf([catalog, pages(1_000_000), page("/Contents 4 0 R"), stream("BT /F1 12 Tf 20 100 Td (Hello pages) Tj ET"), font]), "text"],
    ["has a JavaScript auto-run action (never executed)", rawPdf(["<</Type/Catalog/Pages 2 0 R/OpenAction<</S/JavaScript/JS(app.alert\\('pwned'\\))>>>>", pages(), page("/Contents 4 0 R"), stream("BT /F1 12 Tf 20 100 Td (Visible page text) Tj ET"), font]), "text"],
    ["200,000 levels of nested arrays", rawPdf([catalog, pages(), page("/Contents 4 0 R/Junk 6 0 R"), stream("BT /F1 12 Tf 20 100 Td (Nested) Tj ET"), font, `${"[".repeat(200_000)}${"]".repeat(200_000)}`]), "text"],
    ["a page that is empty (scanned-looking)", rawPdf([catalog, pages(), page("/Contents 4 0 R"), stream(""), font]), "error"],
  ];
  it.each(corpus)("%s", async (_name, buf, expected) => {
    const t0 = Date.now();
    if (expected === "text") expect((await run(buf)).pages.join(" ").length).toBeGreaterThan(0);
    else await expect(run(buf)).rejects.toBeInstanceOf(PermanentError);
    expect(Date.now() - t0).toBeLessThan(20_000);
  });

  it("the JavaScript action's script text is not mistaken for page content", async () => {
    const r = await run(rawPdf(["<</Type/Catalog/Pages 2 0 R/OpenAction<</S/JavaScript/JS(app.alert\\('pwned'\\))>>>>", pages(), page("/Contents 4 0 R"), stream("BT /F1 12 Tf 20 100 Td (Visible page text) Tj ET"), font]));
    expect(r.pages.join(" ")).toContain("Visible page text");
    expect(r.pages.join(" ")).not.toMatch(/alert|pwned/);
  });
});

describe("resource limits", () => {
  it("a decompression bomb is killed when it exceeds the memory ceiling (a deliberately LOW ceiling keeps this test safe)", async () => {
    const zeros = deflateSync(Buffer.alloc(60 * 1024 * 1024)); // 60 MB of zeros, ~60 KB on disk: the shape of a real bomb at a harmless size
    const bomb = rawPdf([catalog, pages(), page("/Contents 4 0 R"), `<</Length ${zeros.length}/Filter/FlateDecode>>\nstream\n${zeros.toString("latin1")}\nendstream`, font]);
    expect(bomb.length).toBeLessThan(200_000);
    const err = await run(bomb, { maxRssMb: 110 }).catch((e) => e);
    expect(err).toBeInstanceOf(PermanentError);
    expect(err.message).toMatch(/too large or complex/);
    await new Promise((r) => setTimeout(r, 150));
    expect(pids.every((p) => !alive(p))).toBe(true); // and the process is really dead, not just ignored
  });

  it("a child that never answers is killed at the time limit", async () => {
    const t0 = Date.now();
    const err = await run(Buffer.from("%PDF-1.7"), { entry: fixture("sleep-forever.ts"), timeoutMs: 700 }).catch((e) => e);
    expect(err).toBeInstanceOf(PermanentError);
    expect(err.message).toMatch(/took too long/);
    expect(Date.now() - t0).toBeLessThan(5000);
    await new Promise((r) => setTimeout(r, 150));
    expect(pids.every((p) => !alive(p))).toBe(true);
  });

  it("output beyond the cap is refused and the child is killed", async () => {
    const err = await run(Buffer.from("%PDF-1.7"), { entry: fixture("flood-output.ts"), maxOutputBytes: 1000 }).catch((e) => e);
    expect(err).toBeInstanceOf(PermanentError);
    expect(err.message).toMatch(/too large or complex/);
  });

  it("a child that is killed with no output (like an out-of-memory kill) becomes a clean failure, not a worker crash", async () => {
    const err = await run(Buffer.from("%PDF-1.7"), { entry: fixture("crash.ts") }).catch((e) => e);
    expect(err).toBeInstanceOf(PermanentError);
    expect(err.message).toMatch(/could not be read safely/);
  });
});

describe("secrets never reach the process that touches hostile input", () => {
  it("the child's environment holds only PATH and HOME, even though the parent has DATABASE_URL, an API key and a Redis URL", async () => {
    process.env.DATABASE_URL = "postgresql://u:p@h/db"; process.env.GEMINI_API_KEY = "AQ.fake-secret-key"; process.env.REDIS_URL = "redis://secret-host";
    try {
      const r = await run(Buffer.from("%PDF-1.7"), { entry: fixture("print-env.ts") });
      const keys = JSON.parse(r.pages[0]!) as string[];
      expect(keys.every((k) => ["PATH", "HOME"].includes(k) || k.startsWith("TSX") || k === "NODE_V8_COVERAGE" || k.startsWith("npm_"))).toBe(true);
      for (const secret of ["DATABASE_URL", "GEMINI_API_KEY", "REDIS_URL", "SESSION_SECRET"]) expect(keys).not.toContain(secret);
    } finally { delete process.env.GEMINI_API_KEY; }
  });
});
