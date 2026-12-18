import type { NextFunction, Request, Response } from "express";
import type { RoleName } from "@supportflow/shared";
import type { AppContext } from "../lib/context.ts";
import type { Scope } from "../lib/scope.ts";
import { forbidden, unauthorized } from "../lib/errors.ts";
import { hashToken } from "../modules/auth/crypto.ts";
import { getActiveRole } from "../modules/auth/membership.service.ts";
import { resolveSession } from "../modules/auth/session.service.ts";

/**
 * The ONLY source of identity and tenant for the rest of the app. Handlers read
 * req.auth and never trust a userId / organisationId / role from the request body,
 * query string or headers.
 */
export interface AuthContext {
  userId: string;
  sessionTokenHash: string;
  /** Present only if the session's active organisation still has this user as an ACTIVE member. */
  organisationId?: string;
  role?: RoleName;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

const BEARER = /^Bearer ([A-Za-z0-9_-]{20,200})$/;

/**
 * Runs on every request. Two ways to present a session, and they are deliberately NOT interchangeable:
 *   - the session COOKIE: signed-in people (admin, agent, customer). A GUEST session found in a cookie is ignored.
 *   - an `Authorization: Bearer` header: website-widget visitors only (the chat iframe cannot rely on cookies on another site).
 *     A bearer token that is malformed, unknown, expired or belongs to anyone but a GUEST is treated as "not signed in", and when the
 *     header is present the cookie is ignored altogether, so an admin testing the widget in the same browser still acts as a guest there.
 */
export function authenticate(ctx: AppContext) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const header = req.headers.authorization;
    const viaBearer = header !== undefined;
    let token: unknown;
    if (viaBearer) token = BEARER.exec(header)?.[1];
    else token = req.cookies?.[ctx.config.cookieName];
    if (typeof token !== "string" || token.length === 0 || token.length > 200) return next();

    const sessionTokenHash = hashToken(token);
    const session = await resolveSession(ctx, sessionTokenHash);
    if (!session) return next();

    const auth: AuthContext = { userId: session.userId, sessionTokenHash };
    if (session.activeOrganisationId) {
      // Re-verified on every request (cheap: Redis). A removed/demoted user loses access at once.
      const role = await getActiveRole(ctx, session.activeOrganisationId, session.userId);
      if (role) {
        auth.organisationId = session.activeOrganisationId;
        auth.role = role;
      }
    }
    if (viaBearer !== (auth.role === "GUEST")) return next(); // bearer <=> guest, never the other way round
    req.auth = auth;
    next();
  };
}

/** 401 unless logged in. Website-widget guests are not accounts: they get 403 here (and from every requireRole that does not name GUEST). */
export function requireAuth(req: Request, _res: Response, next: NextFunction) {
  if (!req.auth) return next(unauthorized());
  if (req.auth.role === "GUEST") return next(forbidden());
  next();
}

/** 401 unless logged in, 403 unless the active-organisation role is one of `roles`. */
export function requireRole(...roles: RoleName[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.auth) return next(unauthorized());
    if (!req.auth.organisationId || !req.auth.role || !roles.includes(req.auth.role)) return next(forbidden());
    next();
  };
}

/** For handlers after requireRole: returns the verified org id/role or throws. */
export function orgScope(req: Request): Scope {
  const a = req.auth;
  if (!a?.organisationId || !a.role) throw forbidden();
  return { userId: a.userId, organisationId: a.organisationId, role: a.role };
}
