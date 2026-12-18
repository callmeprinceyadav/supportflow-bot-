import type { AppContext } from "../../lib/context.ts";
import { writeAudit } from "../../lib/audit.ts";
import { badRequest } from "../../lib/errors.ts";
import { resetEmail } from "../../lib/mail-templates.ts";
import { publicLink, sendInBackground } from "../../lib/mail-send.ts";
import { generateToken, hashPassword, hashToken } from "./crypto.ts";
import { destroyAllSessions } from "./session.service.ts";

const RESET_TTL_MS = 60 * 60 * 1000;

/**
 * Always "succeeds" from the caller's point of view, whether or not the email exists: the response never says. (Response TIME can
 * differ slightly, since an unknown email skips the insert; the endpoint is rate-limited per IP, which bounds that probing.)
 * The link goes out by email, in the background (the response must not wait for the mail server: that delay would reveal which
 * addresses have accounts). The raw token is returned only so the route can expose it when EXPOSE_DEV_TOKENS is on (tests, local development).
 */
export async function requestPasswordReset(ctx: AppContext, email: string): Promise<string | null> {
  const user = await ctx.prisma.user.findUnique({ where: { email }, select: { id: true, name: true } });
  if (!user) return null;
  const token = generateToken();
  await ctx.prisma.$transaction([
    ctx.prisma.passwordResetToken.deleteMany({ where: { userId: user.id, usedAt: null } }), // only the newest link works
    ctx.prisma.passwordResetToken.create({ data: { userId: user.id, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + RESET_TTL_MS) } }),
  ]);
  ctx.logger.info({ userId: user.id }, "password reset requested"); // never log the token itself
  const url = publicLink(ctx, "/reset-password", { token });
  if (url) sendInBackground(ctx, "password-reset", user.id, { to: email, ...resetEmail({ name: user.name, url, minutes: RESET_TTL_MS / 60000 }) });
  return token;
}

export async function confirmPasswordReset(ctx: AppContext, token: string, newPassword: string): Promise<void> {
  const row = await ctx.prisma.passwordResetToken.findUnique({ where: { tokenHash: hashToken(token) } });
  if (!row || row.usedAt || row.expiresAt.getTime() <= Date.now()) throw badRequest("This reset link is invalid or has expired");
  const passwordHash = await hashPassword(newPassword);

  await ctx.prisma.$transaction(async (tx) => {
    const claimed = await tx.passwordResetToken.updateMany({ where: { id: row.id, usedAt: null }, data: { usedAt: new Date() } });
    if (claimed.count !== 1) throw badRequest("This reset link is invalid or has expired");
    await tx.user.update({ where: { id: row.userId }, data: { passwordHash } });
    await writeAudit(tx, { actorId: row.userId, action: "user.password_reset", targetType: "user", targetId: row.userId });
  });
  // Whoever knew the old password (or stole a session) is logged out everywhere.
  await destroyAllSessions(ctx, row.userId);
}
