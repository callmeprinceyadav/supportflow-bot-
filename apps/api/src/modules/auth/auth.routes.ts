import { Router, type Request, type Response } from "express";
import {
  acceptInvitationSchema, loginSchema, passwordResetConfirmSchema, passwordResetRequestSchema, updatePreferencesSchema,
  registerCustomerSchema, registerOrganisationSchema, switchOrganisationSchema,
} from "@supportflow/shared";
import type { AppContext } from "../../lib/context.ts";
import { enforceRateLimit } from "../../lib/rate-limit.ts";
import { requireAuth } from "../../middleware/auth.ts";
import { validateBody } from "../../middleware/validate.ts";
import { destroySession } from "./session.service.ts";
import * as auth from "./auth.service.ts";
import * as invitations from "./invitation.service.ts";
import * as resets from "./password-reset.service.ts";

export function authRouter(ctx: AppContext): Router {
  const router = Router();
  const rl = ctx.config.rateLimits;

  function setSessionCookie(res: Response, token: string) {
    res.cookie(ctx.config.cookieName, token, {
      httpOnly: true, // JavaScript can't read it, so XSS can't steal it
      sameSite: "lax", // not sent on cross-site POSTs (CSRF)
      secure: ctx.config.cookieSecure,
      path: "/",
      maxAge: ctx.config.sessionTtlSeconds * 1000,
    });
  }
  const clearSessionCookie = (res: Response) =>
    res.clearCookie(ctx.config.cookieName, { httpOnly: true, sameSite: "lax", secure: ctx.config.cookieSecure, path: "/" });
  const ip = (req: Request) => req.ip ?? "unknown";

  router.post("/auth/register-organisation", validateBody(registerOrganisationSchema), async (req, res) => {
    await enforceRateLimit(ctx.redis, ctx.logger, "register", ip(req), rl.registerPerIp);
    const result = await auth.registerOrganisation(ctx, req.body);
    setSessionCookie(res, result.token);
    res.status(201).json({ user: result.user, activeOrganisationId: result.activeOrganisationId });
  });

  router.post("/auth/register-customer", validateBody(registerCustomerSchema), async (req, res) => {
    await enforceRateLimit(ctx.redis, ctx.logger, "register", ip(req), rl.registerPerIp);
    const result = await auth.registerCustomer(ctx, req.body);
    setSessionCookie(res, result.token);
    res.status(201).json({ user: result.user, activeOrganisationId: result.activeOrganisationId });
  });

  router.post("/auth/login", validateBody(loginSchema), async (req, res) => {
    // Two buckets: per IP (stops one machine trying many accounts) and per email (stops many machines hammering one account).
    await enforceRateLimit(ctx.redis, ctx.logger, "login-ip", ip(req), rl.loginPerIp);
    await enforceRateLimit(ctx.redis, ctx.logger, "login-email", req.body.email, rl.loginPerEmail);
    const result = await auth.login(ctx, req.body);
    setSessionCookie(res, result.token);
    res.json({ user: result.user, activeOrganisationId: result.activeOrganisationId });
  });

  router.post("/auth/logout", async (req, res) => {
    if (req.auth) await destroySession(ctx, req.auth.sessionTokenHash); // revoked server-side, not just forgotten by the browser
    clearSessionCookie(res);
    res.status(204).end();
  });

  router.get("/auth/me", requireAuth, async (req, res) => {
    const a = req.auth!;
    res.json(await auth.getMe(ctx, a.userId, a.organisationId, a.role));
  });

  router.patch("/auth/me", requireAuth, validateBody(updatePreferencesSchema), async (req, res) => {
    await auth.setEmailNotifications(ctx, req.auth!.userId, req.body.emailNotifications);
    res.status(204).end();
  });

  router.post("/auth/switch-organisation", requireAuth, validateBody(switchOrganisationSchema), async (req, res) => {
    const a = req.auth!;
    await auth.switchOrganisation(ctx, a.sessionTokenHash, a.userId, req.body.organisationId);
    res.status(204).end();
  });

  router.post("/auth/accept-invitation", validateBody(acceptInvitationSchema), async (req, res) => {
    await enforceRateLimit(ctx.redis, ctx.logger, "invite-accept", ip(req), rl.resetPerIp);
    const result = await invitations.acceptInvitation(ctx, req.body, req.auth?.userId);
    if (result.token) setSessionCookie(res, result.token);
    res.json({ organisationId: result.organisationId, role: result.role });
  });

  router.post("/auth/password-reset/request", validateBody(passwordResetRequestSchema), async (req, res) => {
    await enforceRateLimit(ctx.redis, ctx.logger, "reset", ip(req), rl.resetPerIp);
    const token = await resets.requestPasswordReset(ctx, req.body.email);
    // Same 202 + same shape whether or not the account exists.
    res.status(202).json({ ok: true, ...(ctx.config.exposeDevTokens && token ? { devToken: token } : {}) });
  });

  router.post("/auth/password-reset/confirm", validateBody(passwordResetConfirmSchema), async (req, res) => {
    await enforceRateLimit(ctx.redis, ctx.logger, "reset", ip(req), rl.resetPerIp);
    await resets.confirmPasswordReset(ctx, req.body.token, req.body.password);
    res.status(204).end();
  });

  router.post("/orgs/:slug/join", requireAuth, async (req, res) => {
    await auth.joinOrganisationAsCustomer(ctx, req.auth!.userId, String(req.params.slug).toLowerCase());
    res.status(204).end();
  });

  return router;
}
