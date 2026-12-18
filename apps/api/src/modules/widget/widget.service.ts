import type { EmbedConfig, GuestSession } from "@supportflow/shared";
import type { AppContext } from "../../lib/context.ts";
import { cached, keys } from "../../lib/cache.ts";
import { AppError } from "../../lib/errors.ts";
import { enforceRateLimit } from "../../lib/rate-limit.ts";
import { generateToken } from "../auth/crypto.ts";
import { hashPassword } from "../auth/crypto.ts";
import { createSession } from "../auth/session.service.ts";
import { starterQuestionsOf, widgetOf } from "../orgs/org.settings.ts";

/**
 * The website chat widget (Phase 12). Visitors are anonymous GUESTS: a real user + a GUEST membership + a session whose token the
 * chat iframe keeps in its own storage and sends as a bearer header. GUEST passes no requireRole except the assistant's question,
 * history and feedback routes, and the assistant skips every ticket tool for them.
 *
 * Because anonymous strangers can spend your Gemini quota, there are four independent brakes (all in config.rateLimits except the
 * budget): new guests per address and per organisation per hour, questions per guest and per address per hour, and a per-organisation
 * DAILY budget of questions that reach the AI. The budget is the hard ceiling: whatever an attacker does, one organisation's spend
 * for a day is at most `dailyLimit` questions.
 */

export const GUEST_SESSION_DAYS = 30;
/** Guests (and everything they asked) are deleted this long after they were created: the same as the longest analytics range. */
export const GUEST_RETENTION_DAYS = 90;

const UNAVAILABLE = () => new AppError(403, "WIDGET_UNAVAILABLE", "This chat is not available.");

export interface WidgetOrg { id: string; name: string; slug: string; enabled: boolean; title: string; color: string; dailyLimit: number; allowedOrigins: string[]; starterQuestions: string[] }

/** One cached read serves config, session creation and the per-question checks (settings changes invalidate it; 15 s backstop). */
export function loadWidgetOrg(ctx: AppContext, slug: string): Promise<WidgetOrg | null> {
  return cached(ctx.redis, ctx.logger, keys.widget(slug), 15, async () => {
    const org = await ctx.prisma.organisation.findUnique({ where: { slug }, select: { id: true, name: true, slug: true, settings: true } });
    if (!org) return null;
    const w = widgetOf(org.settings);
    return { id: org.id, name: org.name, slug: org.slug, enabled: w.enabled, title: w.title || org.name, color: w.color, dailyLimit: w.dailyLimit, allowedOrigins: w.allowedOrigins, starterQuestions: starterQuestionsOf(org.settings) };
  });
}

/** Slug and settings by organisation id (the assistant only has the id): the slug is cached for good, the settings through loadWidgetOrg. */
export async function widgetOrgById(ctx: AppContext, organisationId: string): Promise<WidgetOrg | null> {
  const slug = await cached(ctx.redis, ctx.logger, keys.orgSlug(organisationId), 300, async () => (await ctx.prisma.organisation.findUniqueOrThrow({ where: { id: organisationId }, select: { slug: true } })).slug);
  return loadWidgetOrg(ctx, slug);
}

/** Public. Unknown organisation and "widget off" look the same, so this does not reveal which slugs exist or who has the widget on. */
export async function getEmbedConfig(ctx: AppContext, slug: string): Promise<EmbedConfig> {
  const o = await loadWidgetOrg(ctx, slug);
  if (!o?.enabled) return { enabled: false };
  return { enabled: true, name: o.name, title: o.title, color: o.color, starterQuestions: o.starterQuestions, allowedOrigins: o.allowedOrigins };
}

// One valid hash of a random secret nobody knows, reused for every guest: nobody can sign in as a guest, and creating a guest costs no hashing.
let unusableHash: Promise<string> | undefined;

export async function createGuestSession(ctx: AppContext, slug: string, ip: string): Promise<GuestSession> {
  const o = await loadWidgetOrg(ctx, slug);
  if (!o?.enabled) throw UNAVAILABLE();
  const rl = ctx.config.rateLimits;
  await enforceRateLimit(ctx.redis, ctx.logger, "guest-session-ip", ip, rl.guestSessionPerIp);
  await enforceRateLimit(ctx.redis, ctx.logger, "guest-session-org", o.id, rl.guestSessionsPerOrg);

  unusableHash ??= hashPassword(generateToken());
  const passwordHash = await unusableHash;
  const user = await ctx.prisma.$transaction(async (tx) => {
    const u = await tx.user.create({ data: { email: `guest-${crypto.randomUUID()}@guest.invalid`, name: "Website visitor", passwordHash }, select: { id: true } });
    await tx.organisationMembership.create({ data: { organisationId: o.id, userId: u.id, role: "GUEST" } });
    return u;
  });
  const token = await createSession(ctx, user.id, o.id, GUEST_SESSION_DAYS * 86400);
  return { token, expiresAt: new Date(Date.now() + GUEST_SESSION_DAYS * 86_400_000).toISOString() };
}

const today = () => new Date().toISOString().slice(0, 10); // UTC day

/**
 * Counts one guest question against today's budget, or refuses it. Fails CLOSED: if the counter cannot be read the question is not
 * answered (unlike the rate limiters, which fail open), because this is the spending ceiling.
 */
export async function consumeGuestBudget(ctx: AppContext, organisationId: string, dailyLimit: number): Promise<void> {
  const key = keys.guestBudget(organisationId, today());
  let used: number;
  try {
    await ctx.redis.set(key, "0", "EX", 2 * 86400, "NX"); // creates the key WITH its expiry in one step; no-op when it exists
    used = await ctx.redis.incr(key);
  } catch (err) {
    ctx.logger.error({ err: err instanceof Error ? err.message : String(err) }, "guest budget unavailable: refusing the question");
    throw new AppError(503, "WIDGET_UNAVAILABLE", "The assistant is temporarily unavailable. Please try again in a few minutes.");
  }
  if (used > dailyLimit) throw new AppError(429, "WIDGET_DAILY_LIMIT", "Our assistant has reached today's limit for website visitors. Please try again tomorrow, or contact our team through the support portal.");
}

/** A guest action that costs a little AI (a thumbs-down is embedded once) draws one unit from the same daily budget. False = do not spend: budget used up, unreadable, or the widget is off. */
export async function tryConsumeGuestBudget(ctx: AppContext, organisationId: string): Promise<boolean> {
  const w = await widgetOrgById(ctx, organisationId);
  if (!w?.enabled) return false;
  try { await consumeGuestBudget(ctx, organisationId, w.dailyLimit); return true; } catch { return false; }
}

/** For the admin's settings page: how much of today's budget is used. Null when it cannot be read (shown as unknown, never as 0). */
export async function guestBudgetUsed(ctx: AppContext, organisationId: string): Promise<number | null> {
  try { return Number((await ctx.redis.get(keys.guestBudget(organisationId, today()))) ?? 0); } catch { return null; }
}

/**
 * Removes guests created more than GUEST_RETENTION_DAYS ago with everything they asked (conversations -> messages -> gap signals and
 * pending actions cascade). Usage records keep their numbers and lose the user link (SetNull). Runs hourly, a bounded batch at a time.
 */
export async function purgeStaleGuests(prisma: AppContext["prisma"], now = Date.now(), batch = 500): Promise<number> {
  const cutoff = new Date(now - GUEST_RETENTION_DAYS * 86_400_000);
  const stale = await prisma.organisationMembership.findMany({ where: { role: "GUEST", createdAt: { lt: cutoff } }, select: { userId: true }, take: batch });
  if (stale.length === 0) return 0;
  const ids = stale.map((m) => m.userId);
  await prisma.$transaction([
    prisma.conversation.deleteMany({ where: { customerId: { in: ids } } }),
    prisma.organisationMembership.deleteMany({ where: { userId: { in: ids }, role: "GUEST" } }),
    prisma.user.deleteMany({ where: { id: { in: ids }, memberships: { none: {} } } }), // sessions go with the user (cascade)
  ]);
  return ids.length;
}
