import { Router } from "express";
import {
  addCommentSchema, assignTicketSchema, changeStatusSchema, createTicketSchema, listTicketsQuerySchema, updateTicketSchema,
  type ListTicketsQuery,
} from "@supportflow/shared";
import type { AppContext } from "../../lib/context.ts";
import { enforceRateLimit } from "../../lib/rate-limit.ts";
import { orgScope, requireRole } from "../../middleware/auth.ts";
import { idParam, parsedQuery, validateBody, validateQuery } from "../../middleware/validate.ts";
import * as tickets from "./ticket.service.ts";

export function ticketRouter(ctx: AppContext): Router {
  const router = Router();
  const anyMember = requireRole("ADMIN", "AGENT", "CUSTOMER");
  const staff = requireRole("ADMIN", "AGENT");

  // Only customers open tickets (the creator becomes the ticket's customer).
  router.post("/tickets", requireRole("CUSTOMER"), validateBody(createTicketSchema), async (req, res) => {
    const scope = orgScope(req);
    await enforceRateLimit(ctx.redis, ctx.logger, "ticket-create", scope.userId, ctx.config.rateLimits.ticketCreatePerUser);
    res.status(201).json(await tickets.createTicket(ctx, scope, req.body));
  });
  // Customers automatically see only their own; staff see the whole organisation.
  router.get("/tickets", anyMember, validateQuery(listTicketsQuerySchema), async (req, res) => {
    res.json(await tickets.listTickets(ctx, orgScope(req), parsedQuery<ListTicketsQuery>(res)));
  });
  router.get("/tickets/:id", anyMember, async (req, res) => {
    res.json(await tickets.getTicket(ctx, orgScope(req), idParam(req.params.id)));
  });
  router.post("/tickets/:id/status", staff, validateBody(changeStatusSchema), async (req, res) => {
    await tickets.changeStatus(ctx, orgScope(req), idParam(req.params.id), req.body.status);
    res.status(204).end();
  });
  router.post("/tickets/:id/assign", staff, validateBody(assignTicketSchema), async (req, res) => {
    await tickets.assignTicket(ctx, orgScope(req), idParam(req.params.id), req.body.assigneeId);
    res.status(204).end();
  });
  router.patch("/tickets/:id", staff, validateBody(updateTicketSchema), async (req, res) => {
    await tickets.updateTicket(ctx, orgScope(req), idParam(req.params.id), req.body);
    res.status(204).end();
  });
  router.post("/tickets/:id/comments", anyMember, validateBody(addCommentSchema), async (req, res) => {
    res.status(201).json(await tickets.addComment(ctx, orgScope(req), idParam(req.params.id), req.body));
  });

  return router;
}
