import { Router } from "express";
import type { AppContext } from "../../lib/context.ts";
import { orgScope, requireRole } from "../../middleware/auth.ts";
import * as dashboards from "./dashboard.service.ts";

export function dashboardRouter(ctx: AppContext): Router {
  const router = Router();
  router.get("/dashboard/agent", requireRole("ADMIN", "AGENT"), async (req, res) => {
    res.json(await dashboards.agentDashboard(ctx, orgScope(req)));
  });
  router.get("/dashboard/admin", requireRole("ADMIN"), async (req, res) => {
    res.json(await dashboards.adminDashboard(ctx, orgScope(req)));
  });
  return router;
}
