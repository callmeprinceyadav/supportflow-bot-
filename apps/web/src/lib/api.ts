/** Browser-side API client. Same-origin `/api/*` (Next proxies it to Express), cookie sent automatically. */
export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: { field: string; message: string }[]) {
    super(message);
  }
}

/**
 * The website chat widget's visitors are not signed in: the chat iframe holds a guest token and sends it as a bearer header (cookies are
 * unreliable inside an iframe on another website). The server then ignores any cookie. Never set in the normal app.
 */
let bearer: string | null = null;
export const setBearerToken = (token: string | null) => { bearer = token; };

export async function api<T = unknown>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (init.body !== undefined) headers["content-type"] = "application/json";
  if (bearer) headers["authorization"] = `Bearer ${bearer}`;
  const res = await fetch(`/api${path}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    credentials: "same-origin",
  });
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const e = data?.error;
    throw new ApiError(res.status, e?.code ?? "ERROR", e?.message ?? "Something went wrong", e?.details);
  }
  return data as T;
}

/** A readable message for forms: field-level details when the API sent them. */
export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 429) return "Too many attempts. Please wait a few minutes and try again.";
    if (err.details?.length) return err.details.map((d) => `${d.field}: ${d.message}`).join(". ");
    return err.message;
  }
  return "Could not reach the server. Please try again.";
}

/** multipart upload (browser sets the boundary header itself, so we must NOT set content-type). */
export async function apiUpload<T = unknown>(path: string, form: FormData): Promise<T> {
  const res = await fetch(`/api${path}`, { method: "POST", body: form, credentials: "same-origin" });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const e = data?.error;
    throw new ApiError(res.status, e?.code ?? "ERROR", e?.message ?? "Upload failed", e?.details);
  }
  return data as T;
}
