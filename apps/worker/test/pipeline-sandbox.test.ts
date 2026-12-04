import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { makePdf } from "@supportflow/integrations/testing";

// Record every child process the pipeline starts (the real spawn still runs).
const spawned = vi.hoisted(() => ({ calls: [] as { command: string; args: string[]; env: Record<string, string | undefined> }[] }));
vi.mock("node:child_process", async (orig) => {
  const real = await orig<typeof import("node:child_process")>();
  return { ...real, spawn: ((command: string, args: string[], options: { env?: Record<string, string> }) => { spawned.calls.push({ command, args, env: options?.env ?? {} }); return (real.spawn as (...a: unknown[]) => unknown)(command, args, options); }) as typeof real.spawn };
});

import { processDocument } from "../src/ingest/process-document.ts";
import { addDocument, makeOrg, setup, type Env } from "./helpers.ts";

let env: Env;
beforeAll(async () => { env = await setup(); });
afterAll(async () => { await env.close(); });

describe("the real ingestion pipeline parses PDFs in the sandbox", () => {
  it("processDocument with default settings starts the isolated child process, with an empty environment (no database URL or API key), and still indexes the document", async () => {
    process.env.DATABASE_URL_TEST ??= "x"; process.env.GEMINI_API_KEY = "AQ.pipeline-secret"; process.env.REDIS_URL ??= "redis://x";
    try {
      const { org, admin } = await makeOrg(env.prisma, "Sandbox Co");
      const d = await addDocument(env, org.id, admin.id, await makePdf(["REFUNDS\nA refund is available within thirty days."]));
      spawned.calls.length = 0;
      await processDocument(env.deps, { documentId: d.id, version: 1 });

      const call = spawned.calls.find((c) => c.args.some((a) => a.endsWith("pdf-extract-child.ts")));
      expect(call, "the pipeline did not start the sandboxed child").toBeDefined();
      expect(call!.command).toBe(process.execPath);
      expect(Object.keys(call!.env).sort()).toEqual(["HOME", "PATH"]);
      expect(JSON.stringify(call!.env)).not.toMatch(/pipeline-secret|DATABASE|REDIS|GEMINI/);
      expect((await env.prisma.knowledgeDocument.findUniqueOrThrow({ where: { id: d.id } })).status).toBe("READY");
    } finally { delete process.env.GEMINI_API_KEY; }
  });
});
