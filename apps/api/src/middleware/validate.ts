import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { badRequest } from "../lib/errors.ts";

/** Parses req.body with a Zod schema; handlers then receive only validated, typed data. */
export function validateBody<S extends z.ZodType>(schema: S) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      return next(
        badRequest(
          "Invalid request",
          result.error.issues.map((i) => ({ field: i.path.join("."), message: i.message })),
        ),
      );
    }
    req.body = result.data;
    next();
  };
}

/**
 * Validates req.query. Express 5 makes req.query read-only, so the parsed result is
 * placed on res.locals.query (read it with `parsedQuery(res)`).
 */
export function validateQuery<S extends z.ZodType>(schema: S) {
  return (req: Request, res: Response, next: NextFunction) => {
    const result = schema.safeParse(req.query);
    if (!result.success) {
      return next(badRequest("Invalid query", result.error.issues.map((i) => ({ field: i.path.join("."), message: i.message }))));
    }
    res.locals.query = result.data;
    next();
  };
}
export const parsedQuery = <T>(res: Response): T => res.locals.query as T;

const uuid = z.uuid();
/** A path parameter that must be a UUID (400 otherwise). */
export function idParam(value: unknown): string {
  const parsed = uuid.safeParse(value);
  if (!parsed.success) throw badRequest("Invalid id");
  return parsed.data;
}
