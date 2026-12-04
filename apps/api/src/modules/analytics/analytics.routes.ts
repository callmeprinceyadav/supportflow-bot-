import { Router } from "express";
import { z } from "zod";
import type { AppContext } from "../../lib/context.ts";
import { orgScope, requireRole } from "../../middleware/auth.ts";
import { parsedQuery, validateQuery } from "../../middleware/validate.ts";
import * as analytics from "./analytics.service.ts";

const query = z.object({ days: z.coerce.number().pipe(z.union([z.literal(7), z.literal(30), z.literal(90)])).default(30) });

export function analyticsRouter(ctx: AppContext): Router {
  const router = Router();
  // Administrators only: it includes usage and cost figures for the whole organisation.
  router.get("/analytics/overview", requireRole("ADMIN"), validateQuery(query), async (req, res) => {
    res.json(await analytics.overview(ctx, orgScope(req), parsedQuery<z.infer<typeof query>>(res).days));
  });
  return router;
}
