import { Router } from "express";
import type { AppContext } from "../../lib/context.ts";
import * as widget from "./widget.service.ts";

/**
 * PUBLIC routes used by the chat iframe and by the loader script on the customer's website. No session is needed (or looked at).
 * The slug is lower-cased like everywhere else; unknown and "widget off" are indistinguishable.
 */
export function widgetRouter(ctx: AppContext): Router {
  const router = Router();

  router.get("/embed/:slug/config", async (req, res) => {
    // The loader runs on ANOTHER website and must read this, so it is readable cross-origin. It carries no credentials and nothing
    // secret: only what the admin chose to publish (company name, title, colour, suggested questions, allowed websites).
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.setHeader("Cache-Control", "public, max-age=15");
    res.json(await widget.getEmbedConfig(ctx, String(req.params.slug).toLowerCase()));
  });

  router.post("/embed/:slug/session", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.status(201).json(await widget.createGuestSession(ctx, String(req.params.slug).toLowerCase(), req.ip ?? "unknown"));
  });

  return router;
}
