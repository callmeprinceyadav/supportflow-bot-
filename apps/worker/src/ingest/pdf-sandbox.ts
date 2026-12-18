import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PermanentError } from "./errors.ts";
import type { Extracted, SourceKind } from "./source-extract.ts";

export interface SandboxOptions {
  /** Wall-clock limit. The child is killed (SIGKILL) when it expires. */
  timeoutMs?: number;
  /** Resident-memory ceiling for the child. Checked every 50 ms (Linux, via /proc); the child is killed above it. */
  maxRssMb?: number;
  /** Largest result accepted from the child. */
  maxOutputBytes?: number;
  /** Test hooks. */
  entry?: string;
  onSpawn?: (pid: number) => void;
}

// From source (dev/tests) the child is a .ts file run through tsx; in the production bundle it is a compiled sibling .mjs (no tsx needed).
const BUNDLED = import.meta.filename.endsWith(".mjs");
const DEFAULT_ENTRY = path.resolve(import.meta.dirname, BUNDLED ? "extract-child.mjs" : "extract-child.ts");
const TOO_HEAVY = "This file is too large or complex to process safely.";

/** Resident memory of a process in MB, or null if it cannot be read (not Linux, or the process just exited). */
function rssMb(pid: number): number | null {
  try {
    const m = /VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
    return m ? Number(m[1]) / 1024 : null;
  } catch { return null; }
}

/**
 * Parses an UNTRUSTED PDF in a separate process. What this contains:
 *  - memory bombs (a 20 MB file can inflate to gigabytes): killed above `maxRssMb`
 *  - hangs / pathological parse time: killed after `timeoutMs`
 *  - crashes or parser exploits: only the child dies; the worker, its database connection and its API key are untouched
 *  - secrets: the child's environment holds only PATH and HOME (no DATABASE_URL, no GEMINI_API_KEY, no REDIS_URL)
 *  - oversized or garbage output: capped by `maxOutputBytes`
 * Every failure is a PermanentError with a message written for the administrator.
 */
export const extractPdfIsolated = (buffer: Buffer, opts: SandboxOptions = {}) => extractIsolated("pdf", buffer, opts);

export function extractIsolated(kind: SourceKind, buffer: Buffer, opts: SandboxOptions = {}): Promise<Extracted> {
  const timeoutMs = opts.timeoutMs ?? 90_000, maxRssMb = opts.maxRssMb ?? 768, maxOut = opts.maxOutputBytes ?? 32 * 1024 * 1024;
  const entry = opts.entry ?? DEFAULT_ENTRY;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...(entry.endsWith(".ts") ? ["--import", "tsx"] : []), "--max-old-space-size=512", entry, kind], {
      stdio: ["pipe", "pipe", "ignore"],
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" }, // deliberately nothing else
    });
    if (child.pid) opts.onSpawn?.(child.pid);
    const out: Buffer[] = [];
    let size = 0, settled = false;
    const finish = (fn: () => void) => { if (settled) return; settled = true; clearTimeout(timer); clearInterval(watchdog); child.kill("SIGKILL"); fn(); };

    const timer = setTimeout(() => finish(() => reject(new PermanentError("Reading this file took too long."))), timeoutMs);
    const watchdog = setInterval(() => {
      const mb = child.pid ? rssMb(child.pid) : null;
      if (mb !== null && mb > maxRssMb) finish(() => reject(new PermanentError(TOO_HEAVY)));
    }, 50);

    child.stdout!.on("data", (c: Buffer) => {
      size += c.length;
      if (size > maxOut) return finish(() => reject(new PermanentError(TOO_HEAVY)));
      out.push(c);
    });
    child.on("error", () => finish(() => reject(new PermanentError("This file could not be read safely."))));
    child.on("close", () => {
      if (settled) return;
      try {
        const r = JSON.parse(Buffer.concat(out).toString("utf8")) as { ok: boolean; message?: string; pages?: string[]; pageCount?: number | null; paged?: boolean };
        if (r.ok && Array.isArray(r.pages) && (typeof r.pageCount === "number" || r.pageCount === null)) finish(() => resolve({ pages: r.pages!, pageCount: r.pageCount ?? null, paged: r.paged !== false }));
        else finish(() => reject(new PermanentError(r.message ?? "This file could not be read safely.")));
      } catch {
        finish(() => reject(new PermanentError("This file could not be read safely."))); // crashed, killed by the OS (e.g. out of memory) or printed garbage
      }
    });
    child.stdin!.on("error", () => undefined); // the child may die before reading everything
    child.stdin!.end(buffer);
  });
}
