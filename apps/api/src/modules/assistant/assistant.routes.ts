import { Router } from "express";
import { answerFeedbackSchema, askQuestionSchema, confirmActionSchema } from "@supportflow/shared";
import type { AppContext } from "../../lib/context.ts";
import { enforceRateLimit } from "../../lib/rate-limit.ts";
import { orgScope, requireRole } from "../../middleware/auth.ts";
import { idParam, validateBody } from "../../middleware/validate.ts";
import * as assistant from "./assistant.service.ts";
import * as actions from "./tools/actions.service.ts";

export function assistantRouter(ctx: AppContext): Router {
  const router = Router();
  const customer = requireRole("CUSTOMER"); // the assistant serves customers; staff use the ticket tools
  // Website-widget visitors (GUEST) may ask, read their own history and rate answers: nothing else, and never the action routes below.
  const chatter = requireRole("CUSTOMER", "GUEST");

  router.post("/assistant/messages", chatter, validateBody(askQuestionSchema), async (req, res) => {
    const scope = orgScope(req);
    // Anonymous visitors are also limited per network address, so one person cannot mint many guests to multiply the per-guest limit.
    if (scope.role === "GUEST") await enforceRateLimit(ctx.redis, ctx.logger, "guest-msg-ip", req.ip ?? "unknown", ctx.config.rateLimits.guestAssistantPerIp);
    res.json(await assistant.sendMessage(ctx, scope, req.body));
  });
  router.post("/assistant/messages/:id/feedback", chatter, validateBody(answerFeedbackSchema), async (req, res) => {
    res.json(await assistant.setFeedback(ctx, orgScope(req), idParam(req.params.id), req.body.helpful));
  });
  router.get("/assistant/conversations", chatter, async (req, res) => {
    res.json(await assistant.listConversations(ctx, orgScope(req)));
  });
  router.get("/assistant/conversations/:id", chatter, async (req, res) => {
    res.json(await assistant.getConversation(ctx, orgScope(req), idParam(req.params.id)));
  });

  // Confirming or cancelling is a SEPARATE authenticated request from the chat, made by the customer clicking a button.
  // Nothing the model writes can call these endpoints: they are reached only through the customer's own session.
  router.post("/assistant/actions/:id/confirm", customer, validateBody(confirmActionSchema), async (req, res) => {
    res.json(await actions.confirmAction(ctx, orgScope(req), idParam(req.params.id), req.body));
  });
  router.post("/assistant/actions/:id/cancel", customer, async (req, res) => {
    res.json(await actions.cancelAction(ctx, orgScope(req), idParam(req.params.id)));
  });
  return router;
}
