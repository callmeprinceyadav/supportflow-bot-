import { Router } from "express";
import { z } from "zod";
import type { AppContext } from "../../lib/context.ts";
import { orgScope, requireRole } from "../../middleware/auth.ts";
import { idParam, parsedQuery, validateQuery } from "../../middleware/validate.ts";
import * as notifications from "./notification.service.ts";

const listQuery = z.object({
  unread: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export function notificationRouter(ctx: AppContext): Router {
  const router = Router();
  const anyMember = requireRole("ADMIN", "AGENT", "CUSTOMER");

  router.get("/notifications", anyMember, validateQuery(listQuery), async (req, res) => {
    const q = parsedQuery<z.infer<typeof listQuery>>(res);
    res.json(await notifications.listNotifications(ctx, orgScope(req), { unreadOnly: q.unread, limit: q.limit }));
  });
  // Polled by every open page: kept tiny and served from Redis.
  router.get("/notifications/unread-count", anyMember, async (req, res) => {
    res.json({ unread: await notifications.unreadCount(ctx, orgScope(req)) });
  });
  router.post("/notifications/read-all", anyMember, async (req, res) => {
    res.json({ marked: await notifications.markAllRead(ctx, orgScope(req)) });
  });
  router.post("/notifications/:id/read", anyMember, async (req, res) => {
    await notifications.markRead(ctx, orgScope(req), idParam(req.params.id));
    res.status(204).end();
  });
  return router;
}
