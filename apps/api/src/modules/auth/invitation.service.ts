import type { RoleName } from "@supportflow/shared";
import type { AppContext } from "../../lib/context.ts";
import { writeAudit } from "../../lib/audit.ts";
import { badRequest, conflict, isUniqueViolation, notFound, unauthorized } from "../../lib/errors.ts";
import { invitationEmail } from "../../lib/mail-templates.ts";
import { publicLink } from "../../lib/mail-send.ts";
import { generateToken, hashPassword, hashToken } from "./crypto.ts";
import { invalidateMembership } from "./membership.service.ts";
import { createSession } from "./session.service.ts";

const INVITE_TTL_MS = 7 * 24 * 3600 * 1000;

export async function createInvitation(ctx: AppContext, scope: { organisationId: string; userId: string }, email: string, role: "ADMIN" | "AGENT") {
  const existingUser = await ctx.prisma.user.findUnique({ where: { email }, select: { id: true } });
  if (existingUser) {
    const m = await ctx.prisma.organisationMembership.findUnique({
      where: { organisationId_userId: { organisationId: scope.organisationId, userId: existingUser.id } },
    });
    if (m?.status === "ACTIVE" && (m.role === role || m.role === "ADMIN")) {
      throw conflict("ALREADY_MEMBER", "This person is already a member with that access");
    }
  }
  const token = generateToken();
  const invitation = await ctx.prisma.$transaction(async (tx) => {
    const inv = await tx.invitation.create({
      data: {
        organisationId: scope.organisationId,
        email,
        role,
        tokenHash: hashToken(token),
        invitedById: scope.userId,
        expiresAt: new Date(Date.now() + INVITE_TTL_MS),
      },
    });
    await writeAudit(tx, { organisationId: scope.organisationId, actorId: scope.userId, action: "invitation.created", targetType: "invitation", targetId: inv.id, metadata: { role } });
    return inv;
  });
  // Emailed here and the admin WAITS for the outcome (unlike a password reset, nothing is being hidden), so they can be told honestly.
  // If email is off or the send failed, `emailed` is false and the route hands the admin the link to pass on themselves.
  let emailed = false;
  const url = publicLink(ctx, "/accept-invitation", { token });
  if (ctx.mailer.enabled && url) {
    const [org, inviter] = await Promise.all([
      ctx.prisma.organisation.findUnique({ where: { id: scope.organisationId }, select: { name: true } }),
      ctx.prisma.user.findUnique({ where: { id: scope.userId }, select: { name: true } }),
    ]);
    try {
      await ctx.mailer.send({ to: email, ...invitationEmail({ orgName: org?.name ?? "your team", inviterName: inviter?.name ?? "A colleague", role, url, days: INVITE_TTL_MS / 86_400_000 }) });
      emailed = true;
    } catch { /* logged by the mailer; the admin gets the link instead */ }
  }
  // The raw token exists only in memory here (and in the email): only its hash is stored.
  return { id: invitation.id, email, role, expiresAt: invitation.expiresAt, token, emailed };
}

export function listPendingInvitations(ctx: AppContext, organisationId: string) {
  return ctx.prisma.invitation.findMany({
    where: { organisationId, acceptedAt: null, expiresAt: { gt: new Date() } },
    select: { id: true, email: true, role: true, expiresAt: true, createdAt: true },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
}

export async function revokeInvitation(ctx: AppContext, scope: { organisationId: string; userId: string }, id: string): Promise<void> {
  // organisationId in the WHERE clause = an admin can only revoke their own org's invitations.
  await ctx.prisma.$transaction(async (tx) => {
    const { count } = await tx.invitation.deleteMany({ where: { id, organisationId: scope.organisationId, acceptedAt: null } });
    if (count === 0) throw notFound("Invitation not found");
    await writeAudit(tx, { organisationId: scope.organisationId, actorId: scope.userId, action: "invitation.revoked", targetType: "invitation", targetId: id });
  });
}

export async function acceptInvitation(
  ctx: AppContext,
  input: { token: string; name?: string; password?: string },
  currentUserId: string | undefined,
): Promise<{ token: string | null; organisationId: string; role: RoleName }> {
  const inv = await ctx.prisma.invitation.findUnique({ where: { tokenHash: hashToken(input.token) } });
  // One generic message for unknown / used / expired: don't let callers probe tokens.
  if (!inv || inv.acceptedAt || inv.expiresAt.getTime() <= Date.now()) throw badRequest("This invitation is invalid or has expired");

  const existingUser = await ctx.prisma.user.findUnique({ where: { email: inv.email } });
  if (existingUser && currentUserId !== existingUser.id) {
    // Having the emailed token is not enough to take over an existing account's membership.
    throw unauthorized("Log in as the invited account to accept this invitation");
  }
  if (!existingUser && (!input.name || !input.password)) throw badRequest("Name and password are required to create your account");

  const passwordHash = existingUser ? null : await hashPassword(input.password!);
  try {
    const userId = await ctx.prisma.$transaction(async (tx) => {
      // Atomic single-use: only one concurrent request can flip acceptedAt from null.
      const claimed = await tx.invitation.updateMany({ where: { id: inv.id, acceptedAt: null, expiresAt: { gt: new Date() } }, data: { acceptedAt: new Date() } });
      if (claimed.count !== 1) throw badRequest("This invitation is invalid or has expired");

      const user = existingUser ?? (await tx.user.create({ data: { email: inv.email, name: input.name!, passwordHash: passwordHash! } }));
      const current = await tx.organisationMembership.findUnique({ where: { organisationId_userId: { organisationId: inv.organisationId, userId: user.id } } });
      // An invitation can only raise access: someone who became ADMIN after it was sent is not demoted by accepting it.
      const role: RoleName = current?.status === "ACTIVE" && current.role === "ADMIN" ? "ADMIN" : inv.role;
      await tx.organisationMembership.upsert({
        where: { organisationId_userId: { organisationId: inv.organisationId, userId: user.id } },
        create: { organisationId: inv.organisationId, userId: user.id, role },
        update: { role, status: "ACTIVE" }, // upgrades a customer, or re-activates a removed member
      });
      await writeAudit(tx, { organisationId: inv.organisationId, actorId: user.id, action: "invitation.accepted", targetType: "invitation", targetId: inv.id, metadata: { role } });
      return user.id;
    });
    await invalidateMembership(ctx, inv.organisationId, userId);
    // New accounts get logged in; an already-logged-in user keeps their current session.
    const token = existingUser ? null : await createSession(ctx, userId, inv.organisationId);
    return { token, organisationId: inv.organisationId, role: inv.role };
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict("EMAIL_TAKEN", "An account with this email already exists");
    throw err;
  }
}
