import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { pino } from "pino";
import { createPrismaClient } from "@supportflow/db";
import { createEmbeddingProvider, createGenerationProvider, createStorage } from "@supportflow/integrations";
import { defaultRagConfig } from "./modules/assistant/rag-config.ts";
import { purgeOldNotifications } from "./modules/notifications/notification.service.ts";
import { purgeOldGapSignals } from "./modules/gaps/gaps.service.ts";
import { purgeStaleGuests } from "./modules/widget/widget.service.ts";
import { INGEST_JOB, INGEST_JOB_OPTIONS, INGEST_QUEUE, ingestJobId, type IngestJobData } from "@supportflow/shared";
import { createApp } from "./app.ts";
import { loadApiConfig } from "./config.ts";
import { createMailer } from "./lib/mailer.ts";

const config = loadApiConfig();
const logger = pino({
  level: config.base.NODE_ENV === "production" ? "info" : "debug",
  base: { service: "api" },
  // Defence in depth: even if some code logs a request/response object, secrets are replaced before they reach the log.
  redact: { paths: ["req.headers.cookie", "req.headers.authorization", 'res.headers["set-cookie"]', "*.password", "*.passwordHash", "*.token", "*.apiKey"], censor: "[redacted]" },
});

const prisma = createPrismaClient(config.base.DATABASE_URL);
const redis = new Redis(config.base.REDIS_URL, { maxRetriesPerRequest: 1 });
redis.on("error", (err) => logger.warn({ err: err.message }, "redis error"));

// BullMQ needs its own connection with maxRetriesPerRequest: null (the app's `redis` fails fast on purpose).
const queueConnection = new Redis(config.base.REDIS_URL, { maxRetriesPerRequest: null });
queueConnection.on("error", (err) => logger.warn({ err: err.message }, "queue redis error"));
const ingestQueue = new Queue<IngestJobData>(INGEST_QUEUE, { connection: queueConnection });

const { provider: embedder, isFake: embedFake } = createEmbeddingProvider();
const { provider: generator, isFake: generateFake } = createGenerationProvider();
if (embedFake || generateFake) logger.warn({ embedder: embedder.id, generator: generator.id }, "assistant is using OFFLINE STAND-INS (no GEMINI_API_KEY): the pipeline is real, answer quality is not");
const rag = defaultRagConfig(embedder.id);
logger.info({ embedder: embedder.id, generator: generator.id, minScore: rag.minScore, verify: rag.verifyAnswers }, "assistant configured");

if (config.mail) logger.info({ host: config.mail.host, port: config.mail.port, tls: config.mail.tls, publicUrl: config.publicUrl }, "email is on");
else logger.warn("email is OFF (SMTP_HOST not set): password-reset emails cannot be sent (use `npm run reset-link` to help someone), and invitations show the link to the admin instead");
if (config.exposeDevTokens) logger.warn("EXPOSE_DEV_TOKENS is ON: reset and invitation tokens are returned in responses. Never run like this on a public server.");

const app = createApp({
  prisma, redis, logger, config, storage: createStorage(), mailer: createMailer(config.mail, logger), ai: { embedder, generator }, rag,
  jobs: {
    enqueueIngest: async (documentId, version) => {
      await ingestQueue.add(INGEST_JOB, { documentId, version }, {
        ...INGEST_JOB_OPTIONS,
        jobId: ingestJobId(documentId, version), // duplicates while waiting/active are ignored
      });
    },
  },
});

const server = app.listen(config.base.API_PORT, "127.0.0.1", () => {
  logger.info({ port: config.base.API_PORT }, "api listening");
});

// Expired sessions/tokens would otherwise pile up in Postgres forever.
const cleanup = setInterval(async () => {
  try {
    const now = new Date();
    const [s, p] = await Promise.all([
      prisma.session.deleteMany({ where: { expiresAt: { lt: now } } }),
      prisma.passwordResetToken.deleteMany({ where: { expiresAt: { lt: now } } }),
    ]);
    const n = await purgeOldNotifications(prisma);
    const g = await purgeOldGapSignals(prisma);
    const guests = await purgeStaleGuests(prisma);
    if (s.count || p.count || n || g || guests) logger.info({ sessions: s.count, resetTokens: p.count, notifications: n, gapSignals: g, guests }, "expired rows cleaned");
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, "cleanup failed");
  }
}, 60 * 60 * 1000);
cleanup.unref();

// Graceful shutdown: stop accepting requests, then release connections.
async function shutdown(signal: string) {
  logger.info({ signal }, "shutting down");
  server.close();
  await Promise.allSettled([prisma.$disconnect(), redis.quit(), ingestQueue.close()]);
  queueConnection.disconnect();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
