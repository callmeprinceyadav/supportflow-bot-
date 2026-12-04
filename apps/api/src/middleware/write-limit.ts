import type { NextFunction, Request, Response } from "express";
import type { AppContext } from "../lib/context.ts";
import { enforceRateLimit } from "../lib/rate-limit.ts";

/**
 * A blanket ceiling on state-changing requests (POST / PATCH / DELETE), per signed-in user, or per IP address when anonymous.
 * Specific endpoints have tighter limits of their own (login, uploads, questions, tickets); this catches everything else
 * (comments, status changes, invitations, notification marks...) so no authenticated account can hammer the API unchecked.
 * It runs AFTER the CSRF origin check, so forged cross-site requests are rejected before they use up anyone's budget.
 */
export function writeRateLimit(ctx: AppContext) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();
    try {
      const rule = req.auth ? ctx.config.rateLimits.writePerUser : ctx.config.rateLimits.writePerIp;
      await enforceRateLimit(ctx.redis, ctx.logger, "write", req.auth ? `u:${req.auth.userId}` : `ip:${req.ip ?? "unknown"}`, rule);
      next();
    } catch (err) {
      next(err);
    }
  };
}
