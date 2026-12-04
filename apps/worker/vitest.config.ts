import { defineConfig } from "vitest/config";

try { process.loadEnvFile(new URL("../../.env", import.meta.url).pathname); } catch { /* CI sets real env vars */ }

export default defineConfig({
  test: { include: ["test/**/*.test.ts"], fileParallelism: false, testTimeout: 30000, hookTimeout: 30000 },
});
