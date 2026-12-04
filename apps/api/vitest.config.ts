import { defineConfig } from "vitest/config";

// Tests need DATABASE_URL_TEST etc. from the monorepo-root .env (workers inherit process.env).
try { process.loadEnvFile(new URL("../../.env", import.meta.url).pathname); } catch { /* CI sets real env vars */ }

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // All files share ONE test database that each file truncates, so files must not run concurrently.
    fileParallelism: false,
    testTimeout: 20000,
    hookTimeout: 30000,
  },
});
