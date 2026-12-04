import type { NextFunction, Request, Response } from "express";
import { AppError } from "../lib/errors.ts";

/**
 * CSRF defence in depth for a cookie-authenticated API:
 *  1. the session cookie is SameSite=Lax (not sent on cross-site POSTs),
 *  2. this check rejects any state-changing request whose Origin header is not ours,
 *  3. JSON bodies are only parsed for application/json (a plain <form> can't send that); the multipart upload routes rely on 1 and 2.
 * Requests with no Origin (curl, server-to-server) are allowed: they carry no ambient browser cookies.
 */
export function originCheck(allowedOrigins: string[]) {
  const allowed = new Set(allowedOrigins);
  return (req: Request, _res: Response, next: NextFunction) => {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();
    const origin = req.headers.origin;
    if (origin && !allowed.has(origin)) {
      return next(new AppError(403, "CSRF_ORIGIN", "Cross-site request blocked"));
    }
    next();
  };
}
