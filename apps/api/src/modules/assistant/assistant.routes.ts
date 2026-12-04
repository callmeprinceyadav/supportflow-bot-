import { Router } from "express";
import { answerFeedbackSchema, askQuestionSchema, confirmActionSchema } from "@supportflow/shared";
import type { AppContext } from "../../lib/context.ts";
import { orgScope, requireRole } from "../../middleware/auth.ts";
import { idParam, validateBody } from "../../middleware/validate.ts";
import * as assistant from "./assistant.service.ts";
import * as actions from "./tools/actions.service.ts";

export function assistantRouter(ctx: AppContext): Router {
  const router = Router();
  const customer = requireRole("CUSTOMER"); // the assistant serves customers; staff use the ticket tools

  router.post("/assistant/messages", customer, validateBody(askQuestionSchema), async (req, res) => {
    res.json(await assistant.sendMessage(ctx, orgScope(req), req.body));
  });
  router.post("/assistant/messages/:id/feedback", customer, validateBody(answerFeedbackSchema), async (req, res) => {
    res.json(await assistant.setFeedback(ctx, orgScope(req), idParam(req.params.id), req.body.helpful));
  });
  router.get("/assistant/conversations", customer, async (req, res) => {
    res.json(await assistant.listConversations(ctx, orgScope(req)));
  });
  router.get("/assistant/conversations/:id", customer, async (req, res) => {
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
