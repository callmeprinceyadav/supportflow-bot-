import "server-only";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import type { EmbedConfig } from "@supportflow/shared";
import type { Me } from "./types";

const API = process.env.API_INTERNAL_URL ?? "http://127.0.0.1:4100";

/** Server-side "who am I": forwards the browser's cookie to the API. Null = not logged in. Cached per request (layout and page share one call). */
export const getMe = cache(async (): Promise<Me | null> => {
  const jar = await cookies();
  const header = jar.getAll().map((c) => `${c.name}=${c.value}`).join("; ");
  if (!header) return null;
  try {
    const res = await fetch(`${API}/api/auth/me`, { headers: { cookie: header }, cache: "no-store" });
    return res.ok ? ((await res.json()) as Me) : null;
  } catch {
    return null;
  }
});

/** For pages only one role may open: the current user, or a redirect to `fallback`. (The API enforces the role too; this is navigation.) */
export async function requireRole(role: Me["role"], fallback = "/app"): Promise<Me> {
  const me = await getMe();
  if (!me || me.role !== role) redirect(fallback);
  return me;
}

/** Public, non-sensitive org info for the customer portal page. */
export async function getPublicOrg(slug: string): Promise<{ name: string; slug: string } | null> {
  try {
    const res = await fetch(`${API}/api/orgs/${encodeURIComponent(slug)}/public`, { cache: "no-store" });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

/** What the website widget may show about an organisation (nothing unless its admin turned the widget on). Failure reads as "off". */
export async function getEmbedConfig(slug: string): Promise<EmbedConfig> {
  try {
    const res = await fetch(`${API}/api/embed/${encodeURIComponent(slug)}/config`, { cache: "no-store" });
    return res.ok ? ((await res.json()) as EmbedConfig) : { enabled: false };
  } catch {
    return { enabled: false };
  }
}
