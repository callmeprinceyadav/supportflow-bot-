import { Router } from "express";
import { z } from "zod";
import { checkGapSchema, resolveGapsSchema } from "@supportflow/shared";
import type { AppContext } from "../../lib/context.ts";
import { orgScope, requireRole } from "../../middleware/auth.ts";
import { parsedQuery, validateBody, validateQuery } from "../../middleware/validate.ts";
import * as gaps from "./gaps.service.ts";

const query = z.object({
  days: z.coerce.number().pipe(z.union([z.literal(7), z.literal(30), z.literal(90)])).default(30),
  status: z.enum(["open", "resolved"]).default("open"),
});

/** Administrators only: the report contains customers' question text (never who asked). */
export function gapsRouter(ctx: AppContext): Router {
  const router = Router();
  const admin = requireRole("ADMIN");
  router.get("/analytics/gaps", admin, validateQuery(query), async (req, res) => {
    const q = parsedQuery<z.infer<typeof query>>(res);
    res.json(await gaps.listGaps(ctx, orgScope(req), q.days, q.status));
  });
  router.post("/analytics/gaps/resolve", admin, validateBody(resolveGapsSchema), async (req, res) => {
    res.json(await gaps.resolveGaps(ctx, orgScope(req), req.body.ids, req.body.resolved));
  });
  router.post("/analytics/gaps/check", admin, validateBody(checkGapSchema), async (req, res) => {
    res.json(await gaps.checkQuestion(ctx, orgScope(req), req.body.question));
  });
  return router;
}
