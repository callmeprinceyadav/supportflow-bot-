import { Router } from "express";
import { inviteMemberSchema, updateMemberRoleSchema, updateOrganisationSchema } from "@supportflow/shared";
import type { AppContext } from "../../lib/context.ts";
import { notFound } from "../../lib/errors.ts";
import { orgScope, requireRole } from "../../middleware/auth.ts";
import { idParam, validateBody } from "../../middleware/validate.ts";
import * as invitations from "../auth/invitation.service.ts";
import * as orgs from "./org.service.ts";

export function orgRouter(ctx: AppContext): Router {
  const router = Router();

  // Public: lets the customer portal show the company name for /portal/<slug>.
  router.get("/orgs/:slug/public", async (req, res) => {
    const org = await orgs.getPublicOrganisation(ctx, String(req.params.slug).toLowerCase());
    if (!org) throw notFound("Organisation not found");
    res.json(org);
  });

  // Everything below operates on the session's verified active organisation. There is
  // deliberately NO :organisationId in these URLs: the tenant comes from req.auth only.
  const staff = requireRole("ADMIN", "AGENT");
  const admin = requireRole("ADMIN");

  router.get("/org", requireRole("ADMIN", "AGENT", "CUSTOMER"), async (req, res) => {
    res.json(await orgs.getOrganisation(ctx, orgScope(req)));
  });
  router.patch("/org", admin, validateBody(updateOrganisationSchema), async (req, res) => {
    res.json(await orgs.updateOrganisation(ctx, orgScope(req), req.body));
  });

  router.get("/org/members", staff, async (req, res) => {
    res.json({ members: await orgs.listMembers(ctx, orgScope(req)) });
  });
  router.patch("/org/members/:userId", admin, validateBody(updateMemberRoleSchema), async (req, res) => {
    await orgs.changeMemberRole(ctx, orgScope(req), idParam(req.params.userId), req.body.role);
    res.status(204).end();
  });
  router.delete("/org/members/:userId", admin, async (req, res) => {
    await orgs.removeMember(ctx, orgScope(req), idParam(req.params.userId));
    res.status(204).end();
  });

  router.post("/org/invitations", admin, validateBody(inviteMemberSchema), async (req, res) => {
    const inv = await invitations.createInvitation(ctx, orgScope(req), req.body.email, req.body.role);
    const { token, emailed, ...safe } = inv;
    // The admin gets the link to pass on only when we could not email it (email off or failed), or in tests/dev (EXPOSE_DEV_TOKENS).
    res.status(201).json({ invitation: safe, emailed, ...(!emailed || ctx.config.exposeDevTokens ? { devToken: token } : {}) });
  });
  router.get("/org/invitations", admin, async (req, res) => {
    res.json({ invitations: await invitations.listPendingInvitations(ctx, orgScope(req).organisationId) });
  });
  router.delete("/org/invitations/:id", admin, async (req, res) => {
    await invitations.revokeInvitation(ctx, orgScope(req), idParam(req.params.id));
    res.status(204).end();
  });

  return router;
}
