import { Router, type Request } from "express";
import multer from "multer";
import { MAX_UPLOAD_BYTES, faqItemsSchema, faqSchema, listDocumentsQuerySchema, updateDocumentSchema, uploadFieldsSchema, webPageSchema, type ListDocumentsQuery } from "@supportflow/shared";
import type { AppContext } from "../../lib/context.ts";
import { badRequest } from "../../lib/errors.ts";
import { enforceRateLimit } from "../../lib/rate-limit.ts";
import { orgScope, requireRole } from "../../middleware/auth.ts";
import { idParam, parsedQuery, validateBody, validateQuery } from "../../middleware/validate.ts";
import * as kb from "./knowledge.service.ts";

export function knowledgeRouter(ctx: AppContext): Router {
  const router = Router();
  const admin = requireRole("ADMIN"); // knowledge-base management is administrator-only

  // Memory storage: simple, and bounded by the size limit below. (A streaming-to-disk setup is the upgrade path.)
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 5, parts: 8 },
    defParamCharset: "utf8", // so "résumé.pdf" isn't mangled
  }).single("file");

  const fileOrFail = (req: Request): kb.UploadedFile => {
    if (!req.file) throw badRequest('Attach a file in the "file" field');
    return { buffer: req.file.buffer, originalname: req.file.originalname };
  };
  const fieldsOrFail = (req: Request): kb.UploadFields => {
    const p = uploadFieldsSchema.safeParse(req.body ?? {});
    if (!p.success) throw badRequest("Invalid fields", p.error.issues.map((i) => ({ field: i.path.join("."), message: i.message })));
    return p.data;
  };

  // Order matters: authenticate + authorise BEFORE multer, so an anonymous caller can't make us buffer 20 MB.
  router.post("/knowledge/documents", admin, upload, async (req, res) => {
    const scope = orgScope(req);
    await enforceRateLimit(ctx.redis, ctx.logger, "upload", scope.userId, ctx.config.rateLimits.uploadPerUser);
    res.status(202).json(await kb.createDocument(ctx, scope, fileOrFail(req), fieldsOrFail(req))); // 202: accepted, processing happens in the background
  });
  router.post("/knowledge/documents/:id/replace", admin, upload, async (req, res) => {
    const scope = orgScope(req);
    await enforceRateLimit(ctx.redis, ctx.logger, "upload", scope.userId, ctx.config.rateLimits.uploadPerUser);
    res.status(202).json(await kb.replaceDocument(ctx, scope, idParam(req.params.id), fileOrFail(req)));
  });
  router.post("/knowledge/web", admin, validateBody(webPageSchema), async (req, res) => {
    const scope = orgScope(req);
    await enforceRateLimit(ctx.redis, ctx.logger, "upload", scope.userId, ctx.config.rateLimits.uploadPerUser);
    res.status(202).json(await kb.createWebDocument(ctx, scope, req.body));
  });
  router.post("/knowledge/faq", admin, validateBody(faqSchema), async (req, res) => {
    const scope = orgScope(req);
    await enforceRateLimit(ctx.redis, ctx.logger, "upload", scope.userId, ctx.config.rateLimits.uploadPerUser);
    res.status(202).json(await kb.createFaq(ctx, scope, req.body));
  });
  router.get("/knowledge/faq/:id", admin, async (req, res) => {
    res.json(await kb.getFaqItems(ctx, orgScope(req), idParam(req.params.id)));
  });
  router.put("/knowledge/faq/:id", admin, validateBody(faqItemsSchema), async (req, res) => {
    const scope = orgScope(req);
    await enforceRateLimit(ctx.redis, ctx.logger, "upload", scope.userId, ctx.config.rateLimits.uploadPerUser);
    res.status(202).json(await kb.replaceFaqItems(ctx, scope, idParam(req.params.id), req.body.items));
  });
  router.post("/knowledge/documents/:id/reprocess", admin, async (req, res) => {
    res.status(202).json(await kb.reprocessDocument(ctx, orgScope(req), idParam(req.params.id)));
  });
  router.get("/knowledge/documents", admin, validateQuery(listDocumentsQuerySchema), async (req, res) => {
    res.json(await kb.listDocuments(ctx, orgScope(req), parsedQuery<ListDocumentsQuery>(res)));
  });
  router.get("/knowledge/categories", admin, async (req, res) => {
    res.json({ categories: await kb.listCategories(ctx, orgScope(req)) });
  });
  router.get("/knowledge/documents/:id", admin, async (req, res) => {
    res.json(await kb.getDocument(ctx, orgScope(req), idParam(req.params.id)));
  });
  router.patch("/knowledge/documents/:id", admin, validateBody(updateDocumentSchema), async (req, res) => {
    res.json(await kb.updateDocument(ctx, orgScope(req), idParam(req.params.id), req.body));
  });
  router.delete("/knowledge/documents/:id", admin, async (req, res) => {
    await kb.deleteDocument(ctx, orgScope(req), idParam(req.params.id));
    res.status(204).end();
  });

  return router;
}
