import { randomBytes } from "node:crypto";
import type { Prisma } from "@supportflow/db";
import type { LoginInput, RegisterCustomerInput, RegisterOrganisationInput, RoleName } from "@supportflow/shared";
import type { AppContext } from "../../lib/context.ts";
import { writeAudit } from "../../lib/audit.ts";
import { conflict, forbidden, isUniqueViolation, notFound, unauthorized } from "../../lib/errors.ts";
import { burnPasswordCheck, hashPassword, verifyPassword } from "./crypto.ts";
import { invalidate, keys } from "../../lib/cache.ts";
import { invalidateMembership, listMemberships, getUserProfile, type MembershipSummary } from "./membership.service.ts";
import { createSession, setActiveOrganisation } from "./session.service.ts";

export interface LoginResult {
  token: string;
  user: { id: string; email: string; name: string };
  activeOrganisationId: string | null;
}

function slugify(name: string): string {
  const base = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return base || "org";
}

async function uniqueSlug(tx: Prisma.TransactionClient, name: string): Promise<string> {
  const base = slugify(name);
  if (!(await tx.organisation.findUnique({ where: { slug: base }, select: { id: true } }))) return base;
  return `${base}-${randomBytes(3).toString("hex")}`;
}

/** New company: creates the user, the organisation and the ADMIN membership atomically. */
export async function registerOrganisation(ctx: AppContext, input: RegisterOrganisationInput): Promise<LoginResult> {
  const passwordHash = await hashPassword(input.password);
  try {
    const { user, organisation } = await ctx.prisma.$transaction(async (tx) => {
      const user = await tx.user.create({ data: { email: input.email, name: input.name, passwordHash } });
      const organisation = await tx.organisation.create({
        data: { name: input.organisationName, slug: await uniqueSlug(tx, input.organisationName) },
      });
      await tx.organisationMembership.create({ data: { organisationId: organisation.id, userId: user.id, role: "ADMIN" } });
      await writeAudit(tx, { organisationId: organisation.id, actorId: user.id, action: "org.created", targetType: "organisation", targetId: organisation.id });
      return { user, organisation };
    });
    const token = await createSession(ctx, user.id, organisation.id);
    return { token, user: { id: user.id, email: user.email, name: user.name }, activeOrganisationId: organisation.id };
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict("EMAIL_TAKEN", "An account with this email already exists. Log in instead.");
    throw err;
  }
}

/** Customer self-registration through an organisation's portal. */
export async function registerCustomer(ctx: AppContext, input: RegisterCustomerInput): Promise<LoginResult> {
  const org = await ctx.prisma.organisation.findUnique({ where: { slug: input.organisationSlug }, select: { id: true } });
  if (!org) throw notFound("Organisation not found");
  const passwordHash = await hashPassword(input.password);
  try {
    const user = await ctx.prisma.$transaction(async (tx) => {
      const user = await tx.user.create({ data: { email: input.email, name: input.name, passwordHash } });
      await tx.organisationMembership.create({ data: { organisationId: org.id, userId: user.id, role: "CUSTOMER" } });
      await writeAudit(tx, { organisationId: org.id, actorId: user.id, action: "customer.registered", targetType: "user", targetId: user.id });
      return user;
    });
    const token = await createSession(ctx, user.id, org.id);
    return { token, user: { id: user.id, email: user.email, name: user.name }, activeOrganisationId: org.id };
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict("EMAIL_TAKEN", "An account with this email already exists. Log in, then join the organisation.");
    throw err;
  }
}

/** An existing, logged-in user joins an organisation as a CUSTOMER. */
export async function joinOrganisationAsCustomer(ctx: AppContext, userId: string, slug: string): Promise<void> {
  const org = await ctx.prisma.organisation.findUnique({ where: { slug }, select: { id: true } });
  if (!org) throw notFound("Organisation not found");
  const existing = await ctx.prisma.organisationMembership.findUnique({
    where: { organisationId_userId: { organisationId: org.id, userId } },
  });
  if (existing?.status === "REMOVED") throw forbidden("Your access to this organisation was removed");
  if (existing) throw conflict("ALREADY_MEMBER", "You are already a member of this organisation");
  try {
    await ctx.prisma.$transaction(async (tx) => {
      await tx.organisationMembership.create({ data: { organisationId: org.id, userId, role: "CUSTOMER" } });
      await writeAudit(tx, { organisationId: org.id, actorId: userId, action: "customer.joined", targetType: "user", targetId: userId });
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict("ALREADY_MEMBER", "You are already a member of this organisation"); // a double click raced the check above
    throw err;
  }
  await invalidateMembership(ctx, org.id, userId);
}

function pickActiveOrganisation(memberships: MembershipSummary[], preferredSlug?: string): string | null {
  if (preferredSlug) {
    const match = memberships.find((m) => m.organisation.slug === preferredSlug);
    if (match) return match.organisation.id;
  }
  // Prefer staff roles over customer, then oldest membership.
  const rank: Record<RoleName, number> = { ADMIN: 0, AGENT: 1, CUSTOMER: 2, GUEST: 3 };
  const sorted = [...memberships].sort((a, b) => rank[a.role] - rank[b.role]);
  return sorted[0]?.organisation.id ?? null;
}

export async function login(ctx: AppContext, input: LoginInput): Promise<LoginResult> {
  const user = await ctx.prisma.user.findUnique({ where: { email: input.email } });
  if (!user) {
    await burnPasswordCheck(input.password); // equalise timing with the wrong-password path
    throw unauthorized("Invalid email or password");
  }
  if (!(await verifyPassword(user.passwordHash, input.password))) throw unauthorized("Invalid email or password");

  const memberships = await listMemberships(ctx, user.id);
  const activeOrganisationId = pickActiveOrganisation(memberships, input.organisationSlug);
  const token = await createSession(ctx, user.id, activeOrganisationId);
  return { token, user: { id: user.id, email: user.email, name: user.name }, activeOrganisationId };
}

export async function switchOrganisation(ctx: AppContext, sessionTokenHash: string, userId: string, organisationId: string): Promise<void> {
  const memberships = await listMemberships(ctx, userId);
  // The target must be one of THIS user's ACTIVE memberships, checked server-side.
  if (!memberships.some((m) => m.organisation.id === organisationId)) throw forbidden("You are not a member of that organisation");
  await setActiveOrganisation(ctx, sessionTokenHash, organisationId);
}

export async function setEmailNotifications(ctx: AppContext, userId: string, on: boolean): Promise<void> {
  await ctx.prisma.user.update({ where: { id: userId }, data: { emailNotifications: on } });
  await invalidate(ctx.redis, ctx.logger, keys.userProfile(userId)); // /auth/me serves the profile from Redis
}

export async function getMe(ctx: AppContext, userId: string, activeOrganisationId: string | undefined, role: RoleName | undefined) {
  const [user, memberships] = await Promise.all([getUserProfile(ctx, userId), listMemberships(ctx, userId)]);
  if (!user) throw unauthorized();
  return { user, activeOrganisationId: activeOrganisationId ?? null, role: role ?? null, memberships };
}
