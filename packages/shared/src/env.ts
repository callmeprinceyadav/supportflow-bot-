import { z } from "zod";

/**
 * Environment variables are external input too: validate them at startup so a
 * missing or malformed value crashes immediately with a clear message instead
 * of failing mysteriously later.
 */
const baseEnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().startsWith("postgresql://"),
  REDIS_URL: z.string().startsWith("redis://"),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4100),
});

export type BaseEnv = z.infer<typeof baseEnvSchema>;

export function loadBaseEnv(source: Record<string, string | undefined> = process.env): BaseEnv {
  const parsed = baseEnvSchema.safeParse(source);
  if (!parsed.success) {
    // Print only the variable names/problems, never the values (they may be secrets).
    const problems = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid environment: ${problems}`);
  }
  return parsed.data;
}

/**
 * Dimension of the vectors in the database (`document_chunks.embedding vector(768)`).
 * Changing it needs a migration AND re-embedding every document.
 */
export const EMBEDDING_DIMENSIONS = 768;
