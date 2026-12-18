import type { AppContext } from "./context.ts";
import type { MailMessage } from "./mailer.ts";

/**
 * Sends without making the caller wait or learn the outcome. Used where the HTTP response must look the same whether or not an email
 * goes out (password reset: otherwise timing would reveal which addresses have accounts) and for courtesy notifications.
 * A failure is logged (what failed, which kind of email, which user id) and dropped: there is no retry queue, by design (see ADR-120).
 */
export function sendInBackground(ctx: AppContext, kind: string, userId: string, message: MailMessage): void {
  if (!ctx.mailer.enabled) return;
  ctx.mailer.send(message).catch(() => ctx.logger.warn({ kind, userId }, "background email was not delivered"));
}

/** `${PUBLIC_URL}/path?x=y`, or null when the site's public address is not configured. */
export function publicLink(ctx: AppContext, path: string, query?: Record<string, string>): string | null {
  if (!ctx.config.publicUrl) return null;
  const u = new URL(path, ctx.config.publicUrl);
  for (const [k, v] of Object.entries(query ?? {})) u.searchParams.set(k, v);
  return u.toString();
}
