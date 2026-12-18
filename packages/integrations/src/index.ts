import path from "node:path";
import { fileURLToPath } from "node:url";
import { LocalStorage } from "./storage/local.ts";
import type { StorageProvider } from "./storage/types.ts";

export * from "./ai/index.ts";
export { checkWebUrl, isPublicAddress, normaliseWebUrl, UnsafeUrlError, WEB_PORTS } from "./net/safe-url.ts";
export { LocalStorage } from "./storage/local.ts";
export type { StorageProvider } from "./storage/types.ts";

/** Default: <repo>/.data/storage, resolved from this file so api and worker agree regardless of their cwd. */
const DEFAULT_STORAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../.data/storage");

export function createStorage(env: { STORAGE_DIR?: string; NODE_ENV?: string } = process.env): StorageProvider {
  // The default is derived from this file's location, which differs in a bundled build. In production a silently wrong
  // directory means uploads written where nobody backs them up (or lost on redeploy), so make the choice explicit.
  if (env.NODE_ENV === "production" && !env.STORAGE_DIR) throw new Error("STORAGE_DIR must be set in production (absolute path to a persistent, backed-up directory)");
  return new LocalStorage(env.STORAGE_DIR || DEFAULT_STORAGE_DIR);
}
