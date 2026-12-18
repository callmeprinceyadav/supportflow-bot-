import { NextResponse, type NextRequest } from "next/server";
import { isSafeOrigin } from "@supportflow/shared";

/**
 * Decides which websites may put the chat in an iframe. The chat page (/embed/<slug>) is the only page that may be framed; the
 * browser enforces the answer through `Content-Security-Policy: frame-ancestors`. The allowed list is the organisation's own
 * "websites" setting, read from the API on every load of the iframe (one local request; the API caches it for 15 s).
 *
 * Fails CLOSED: widget off, unknown organisation, API down, or a slug that is not a plain slug all give `frame-ancestors 'none'`.
 * Every origin is re-checked with the same strict pattern the API used when saving it, so nothing but `scheme://host[:port]`
 * can ever reach the header. Every other page keeps `frame-ancestors 'none'` plus X-Frame-Options (next.config.ts).
 */
const API = process.env.API_INTERNAL_URL ?? "http://127.0.0.1:4100";
const BASE = "object-src 'none'; base-uri 'self'; form-action 'self'";

export async function proxy(request: NextRequest) {
  const slug = request.nextUrl.pathname.split("/")[2] ?? "";
  let ancestors = "'none'";
  if (/^[A-Za-z0-9][A-Za-z0-9-]{0,79}$/.test(slug)) {
    try {
      const res = await fetch(`${API}/api/embed/${slug.toLowerCase()}/config`, { cache: "no-store", signal: AbortSignal.timeout(2000) });
      if (res.ok) {
        const cfg = (await res.json()) as { enabled?: boolean; allowedOrigins?: unknown };
        const origins = Array.isArray(cfg.allowedOrigins) ? cfg.allowedOrigins.filter((o): o is string => typeof o === "string" && isSafeOrigin(o)) : [];
        if (cfg.enabled && origins.length > 0) ancestors = origins.join(" ");
      }
    } catch { /* fail closed */ }
  }
  const response = NextResponse.next();
  response.headers.set("Content-Security-Policy", `${BASE}; frame-ancestors ${ancestors}`);
  return response;
}

export const config = { matcher: "/embed/:slug" };
