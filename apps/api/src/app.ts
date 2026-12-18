import cookieParser from "cookie-parser";
import express, { type ErrorRequestHandler, type Express } from "express";
import helmet from "helmet";
import { pinoHttp } from "pino-http";
import type { AppContext } from "./lib/context.ts";
import { AppError } from "./lib/errors.ts";
import { authenticate } from "./middleware/auth.ts";
import { originCheck } from "./middleware/csrf.ts";
import { writeRateLimit } from "./middleware/write-limit.ts";
import { analyticsRouter } from "./modules/analytics/analytics.routes.ts";
import { gapsRouter } from "./modules/gaps/gaps.routes.ts";
import { widgetRouter } from "./modules/widget/widget.routes.ts";
import { assistantRouter } from "./modules/assistant/assistant.routes.ts";
import { authRouter } from "./modules/auth/auth.routes.ts";
import { healthRouter, type HealthDeps } from "./modules/health/health.routes.ts";
import { dashboardRouter } from "./modules/dashboard/dashboard.routes.ts";
import { knowledgeRouter } from "./modules/knowledge/knowledge.routes.ts";
import { notificationRouter } from "./modules/notifications/notification.routes.ts";
import { orgRouter } from "./modules/orgs/org.routes.ts";
import { ticketRouter } from "./modules/tickets/ticket.routes.ts";

/** Removes the value of any query parameter that looks like a secret (token, key, password, code). */
export function redactUrl(url: string | undefined): string | undefined {
  return url?.replace(/([?&](?:token|key|apikey|api_key|password|secret|code)=)[^&]*/gi, "$1[redacted]");
}

/**
 * Builds the Express app from an explicit context. Separate from server.ts (which
 * opens the port) so tests can build it against a test database.
 * `health` can be overridden to simulate a broken dependency.
 */
export function createApp(ctx: AppContext, overrides: { health?: HealthDeps } = {}): Express {
  const app = express();

  app.disable("x-powered-by");
  // Needed so req.ip is the real client (for rate limiting) when behind Next.js/nginx.
  app.set("trust proxy", ctx.config.trustProxyHops);
  app.use(helmet());
  app.use(pinoHttp({
    logger: ctx.logger,
    autoLogging: { ignore: (req) => req.url === "/api/health/live" },
    // The default request serializer logs EVERY header, including `cookie` (the live session token). Log an allowlist instead:
    // no headers except the user agent, no bodies, and no secret-looking query parameters.
    serializers: {
      req: (req: { id?: unknown; method?: string; url?: string; remoteAddress?: string; headers?: Record<string, unknown>; raw?: { headers?: Record<string, unknown> } }) => ({
        id: req.id, method: req.method, url: redactUrl(req.url), remoteAddress: req.remoteAddress,
        userAgent: (req.headers ?? req.raw?.headers ?? {})["user-agent"],
      }),
      res: (res: { statusCode?: number }) => ({ statusCode: res.statusCode }),
    },
  }));
  app.use(express.json({ limit: "100kb" }));
  app.use(cookieParser());

  const health: HealthDeps = overrides.health ?? {
    checkDatabase: () => ctx.prisma.$queryRaw`SELECT 1`,
    checkRedis: () => ctx.redis.ping(),
  };
  app.use("/api", healthRouter(health, ctx.logger));

  app.use("/api", originCheck(ctx.config.webOrigins), authenticate(ctx), writeRateLimit(ctx));
  app.use("/api", authRouter(ctx));
  app.use("/api", orgRouter(ctx));
  app.use("/api", ticketRouter(ctx));
  app.use("/api", dashboardRouter(ctx));
  app.use("/api", knowledgeRouter(ctx));
  app.use("/api", assistantRouter(ctx));
  app.use("/api", notificationRouter(ctx));
  app.use("/api", analyticsRouter(ctx));
  app.use("/api", gapsRouter(ctx));
  app.use("/api", widgetRouter(ctx));

  app.use((_req, res) => {
    res.status(404).json({ error: { code: "NOT_FOUND", message: "Route not found" } });
  });

  // Central error handler: expected errors keep their status/code; everything else is a
  // bug -> logged in full, returned as a generic 500 (never leak stack traces or SQL).
  const onError: ErrorRequestHandler = (err, req, res, _next) => {
    if (err instanceof AppError) {
      const retry = err.code === "RATE_LIMITED" ? (err.details as { retryAfterSeconds?: number } | undefined)?.retryAfterSeconds : undefined;
      if (retry) res.setHeader("Retry-After", String(retry));
      res.status(err.status).json({ error: { code: err.code, message: err.message, ...(err.status === 400 && err.details ? { details: err.details } : {}) } });
      return;
    }
    if (err?.type === "entity.parse.failed") {
      res.status(400).json({ error: { code: "BAD_REQUEST", message: "Malformed JSON body" } });
      return;
    }
    if (err?.name === "MulterError") { // upload limits (size, field/part counts, unexpected field name)
      const tooBig = err.code === "LIMIT_FILE_SIZE";
      res.status(tooBig ? 413 : 400).json({ error: { code: tooBig ? "FILE_TOO_LARGE" : "BAD_UPLOAD", message: tooBig ? "File is too large (max 20 MB)" : "Invalid upload" } });
      return;
    }
    if (err?.type === "entity.too.large") {
      res.status(413).json({ error: { code: "PAYLOAD_TOO_LARGE", message: "Request body too large" } });
      return;
    }
    req.log.error({ err }, "unhandled error");
    res.status(500).json({ error: { code: "INTERNAL", message: "Something went wrong" } });
  };
  app.use(onError);

  return app;
}
