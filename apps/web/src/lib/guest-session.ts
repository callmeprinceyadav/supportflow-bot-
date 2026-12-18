import type { GuestSession } from "@supportflow/shared";
import { api, setBearerToken } from "./api";

/**
 * The website chat widget keeps its guest token in the iframe's own localStorage. Storage can be blocked or throw (private windows,
 * blocked site data), so every access is guarded: without it the chat still works, it just starts a fresh guest each time it opens.
 */
const key = (slug: string) => `sf_guest_${slug}`;

function read(slug: string): GuestSession | null {
  try {
    const raw = localStorage.getItem(key(slug));
    if (!raw) return null;
    const s = JSON.parse(raw) as Partial<GuestSession>;
    if (typeof s.token !== "string" || typeof s.expiresAt !== "string") return null;
    return new Date(s.expiresAt).getTime() - Date.now() > 60_000 ? (s as GuestSession) : null; // expired (or about to): start over
  } catch { return null; }
}
const write = (slug: string, s: GuestSession) => { try { localStorage.setItem(key(slug), JSON.stringify(s)); } catch { /* not saved: next visit starts fresh */ } };

/** Uses the stored guest if it is still valid (unless `fresh`), otherwise asks the server for a new one. Sets the bearer token for every later request. */
export async function ensureGuestSession(slug: string, fresh = false): Promise<GuestSession> {
  let s = fresh ? null : read(slug);
  if (!s) {
    setBearerToken(null); // creating a guest is public: never send a stale token with it
    s = await api<GuestSession>(`/embed/${encodeURIComponent(slug)}/session`, { method: "POST", body: {} });
    write(slug, s);
  }
  setBearerToken(s.token);
  return s;
}
