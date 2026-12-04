import { Router } from "express";
import type { HealthResponse } from "@supportflow/shared";
import type { Logger } from "pino";
import { probe } from "../../lib/health-check.ts";

/** What the health module needs from the outside world (easy to fake in tests). */
export interface HealthDeps {
  checkDatabase: () => Promise<unknown>;
  checkRedis: () => Promise<unknown>;
}

export function healthRouter(deps: HealthDeps, logger?: Logger): Router {
  const router = Router();

  // Liveness: "is the process up?" No dependencies, so an orchestrator
  // doesn't restart the API just because the database is slow.
  router.get("/health/live", (_req, res) => {
    res.json({ status: "ok" });
  });

  // Readiness: "can it actually serve traffic?" Checks real dependencies.
  router.get("/health", async (_req, res) => {
    const [database, redis] = await Promise.all([probe(deps.checkDatabase), probe(deps.checkRedis)]);
    const allOk = database.ok && redis.ok;
    // This endpoint is PUBLIC. Raw error text can reveal hostnames, ports and driver internals, so it goes to the log, not the response.
    for (const [name, dep] of Object.entries({ database, redis })) if (!dep.ok) logger?.warn({ dependency: name, err: dep.error }, "health check failed");
    const body: HealthResponse = {
      status: allOk ? "ok" : "degraded",
      service: "api",
      uptimeSeconds: Math.round(process.uptime()),
      dependencies: { database: { ok: database.ok, latencyMs: database.latencyMs }, redis: { ok: redis.ok, latencyMs: redis.latencyMs } },
    };
    res.status(allOk ? 200 : 503).json(body);
  });

  return router;
}
