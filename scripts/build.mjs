// Production build: compiles the API, worker and PDF child to plain JavaScript in dist/ (so production needs no tsx and no TypeScript).
// Workspace packages (@supportflow/*) are bundled in; every third-party dependency stays external and is loaded from node_modules at runtime.
import { build } from "esbuild";
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const workspaces = ["apps/api", "apps/worker", "packages/db", "packages/shared", "packages/integrations"];
const external = new Set(["tsx"]);
for (const w of workspaces) {
  const pkg = JSON.parse(readFileSync(path.join(root, w, "package.json"), "utf8"));
  for (const d of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) if (!d.startsWith("@supportflow/")) external.add(d);
}
// Subpath imports like "pino/file" or "@prisma/client/runtime/x" must stay external too.
const externals = [...external].flatMap((d) => [d, `${d}/*`]);

rmSync(path.join(root, "dist"), { recursive: true, force: true });
await build({
  entryPoints: {
    "api/server": path.join(root, "apps/api/src/server.ts"),
    "worker/worker": path.join(root, "apps/worker/src/worker.ts"),
    "worker/pdf-extract-child": path.join(root, "apps/worker/src/ingest/pdf-extract-child.ts"),
  },
  outdir: path.join(root, "dist"),
  outExtension: { ".js": ".mjs" },
  bundle: true, platform: "node", target: "node22", format: "esm", sourcemap: true, external: externals,
  // Some CommonJS dependencies are bundled through the generated Prisma client; give them require().
  banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
  logLevel: "info",
});
console.log("built dist/api/server.mjs, dist/worker/worker.mjs, dist/worker/pdf-extract-child.mjs");
