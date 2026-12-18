import type { Logger } from "pino";
import type { Redis } from "ioredis";
import type { PrismaClient } from "@supportflow/db";
import type { EmbeddingProvider, GenerationProvider, StorageProvider } from "@supportflow/integrations";
import type { RagConfig } from "../modules/assistant/rag-config.ts";
import type { ApiConfig } from "../config.ts";
import type { Mailer } from "./mailer.ts";

/** Everything a service needs, passed explicitly (no hidden globals, easy to test). */
export interface AppContext {
  prisma: PrismaClient;
  redis: Redis;
  logger: Logger;
  config: ApiConfig;
  storage: StorageProvider;
  jobs: JobQueue;
  mailer: Mailer;
  ai: { embedder: EmbeddingProvider; generator: GenerationProvider };
  rag: RagConfig;
}

/** What the API can ask the background worker to do. Tests substitute a recording fake. */
export interface JobQueue {
  /** Safe to call repeatedly: a duplicate for the same (document, version) is ignored. */
  enqueueIngest(documentId: string, version: number): Promise<void>;
}
