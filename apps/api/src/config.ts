import { z } from "zod";
import { loadBaseEnv, type BaseEnv } from "@supportflow/shared";

const boolish = z.enum(["true", "false"]).transform((v) => v === "true");

const apiEnvSchema = z.object({
  // Origins allowed to send state-changing requests (CSRF defence). Comma separated.
  WEB_ORIGINS: z.string().default("http://127.0.0.1:3100,http://localhost:3100"),
  // MUST be true once the site is served over HTTPS, false on plain http (browsers drop Secure cookies on http).
  COOKIE_SECURE: boolish.default(false),
  SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(7),
  // How many reverse proxies sit in front of the API (Next.js proxy = 1, + nginx = 2).
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(1),
  // Optional price list for cost ESTIMATES: JSON like {"gemini:gemini-3.5-flash-lite":{"inPerMTok":0.1,"outPerMTok":0.4}} (USD per million tokens).
  // We never ship prices: they change and we would be guessing. Without this, only tokens and request counts are shown.
  AI_PRICING: z.string().optional(),
  // Return reset/invite tokens IN THE HTTP RESPONSE instead of relying on email. For automated tests and local development ONLY:
  // with this on, anyone who can call the API can reset any account's password. Off unless explicitly turned on, and refused in production.
  EXPOSE_DEV_TOKENS: boolish.default(false),
  // The address people type to reach the site (e.g. https://support.example.com). Every link in an email is built from THIS, never from the
  // request's Host header (which an attacker controls). Required when email is on.
  PUBLIC_URL: z.string().url().optional(),
  // Email through any SMTP server. Leave SMTP_HOST empty to run without email.
  SMTP_HOST: z.string().trim().min(1).optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  // starttls: connect plain, then REQUIRE an upgrade to TLS (port 587, the default). tls: encrypted from the first byte (port 465).
  // none: no encryption, accepted only for a server on this same machine.
  SMTP_TLS: z.enum(["starttls", "tls", "none"]).default("starttls"),
  SMTP_USER: z.string().min(1).optional(),
  SMTP_PASS: z.string().min(1).optional(),
  // Shown as the sender, e.g. SupportFlow <support@example.com>
  MAIL_FROM: z.string().trim().min(3).max(200).optional(),
});
const pricingSchema = z.record(z.string(), z.object({ inPerMTok: z.number().min(0), outPerMTok: z.number().min(0) }));

export interface RateLimitConfig {
  loginPerIp: { limit: number; windowSec: number };
  loginPerEmail: { limit: number; windowSec: number };
  registerPerIp: { limit: number; windowSec: number };
  resetPerIp: { limit: number; windowSec: number };
  uploadPerUser: { limit: number; windowSec: number };
  assistantPerUser: { limit: number; windowSec: number };
  ticketCreatePerUser: { limit: number; windowSec: number };
  /** Every state-changing request (POST/PATCH/DELETE) counts, whatever it does: a blanket cap on abuse by one account or one address. */
  writePerUser: { limit: number; windowSec: number };
  writePerIp: { limit: number; windowSec: number };
  /** Website-widget visitors (Phase 12). They are anonymous and every question spends Gemini quota, so these are tight. */
  guestSessionPerIp: { limit: number; windowSec: number };
  guestSessionsPerOrg: { limit: number; windowSec: number };
  guestAssistantPerGuest: { limit: number; windowSec: number };
  guestAssistantPerIp: { limit: number; windowSec: number };
  /** Rating answers: a thumbs-down costs one embedding call, so guests get their own limit (and the daily budget, see widget.service). */
  guestVotePerGuest: { limit: number; windowSec: number };
}

export interface MailConfig {
  host: string; port: number; tls: "starttls" | "tls" | "none"; user?: string; pass?: string; from: string;
}

export interface ApiConfig {
  base: BaseEnv;
  webOrigins: string[];
  cookieSecure: boolean;
  cookieName: string;
  sessionTtlSeconds: number;
  trustProxyHops: number;
  /** Only when EXPOSE_DEV_TOKENS=true: reset/invite tokens are returned in responses. Never on by default, never in production. */
  exposeDevTokens: boolean;
  /** The site's public address (no trailing slash), the only base for links in emails. Null when not configured. */
  publicUrl: string | null;
  /** Null = email is off (SMTP_HOST not set). */
  mail: MailConfig | null;
  /** model id → USD per million tokens, from AI_PRICING. Empty = no cost estimates are shown. */
  aiPricing: Record<string, { inPerMTok: number; outPerMTok: number }>;
  rateLimits: RateLimitConfig;
}

export const defaultRateLimits: RateLimitConfig = {
  loginPerIp: { limit: 30, windowSec: 15 * 60 },
  loginPerEmail: { limit: 10, windowSec: 15 * 60 },
  registerPerIp: { limit: 20, windowSec: 60 * 60 },
  resetPerIp: { limit: 10, windowSec: 60 * 60 },
  uploadPerUser: { limit: 30, windowSec: 60 * 60 },
  // each question costs an embedding + a model call: bounded per customer so one account can't run up the bill
  assistantPerUser: { limit: 60, windowSec: 60 * 60 },
  // tickets reach humans: bound how many one customer can create per hour, however they are created (form or assistant)
  ticketCreatePerUser: { limit: 10, windowSec: 60 * 60 },
  writePerUser: { limit: 120, windowSec: 60 },
  writePerIp: { limit: 120, windowSec: 60 },
  guestSessionPerIp: { limit: 10, windowSec: 60 * 60 },
  guestSessionsPerOrg: { limit: 60, windowSec: 60 * 60 },
  guestAssistantPerGuest: { limit: 15, windowSec: 60 * 60 },
  guestAssistantPerIp: { limit: 40, windowSec: 60 * 60 },
  guestVotePerGuest: { limit: 30, windowSec: 60 * 60 },
};

export function loadApiConfig(source: Record<string, string | undefined> = process.env): ApiConfig {
  const base = loadBaseEnv(source);
  // A blank line like `SMTP_HOST=` (copied from a template) means "not set", not "set to nothing".
  const blankIsUnset = ["EXPOSE_DEV_TOKENS", "PUBLIC_URL", "SMTP_HOST", "SMTP_PORT", "SMTP_TLS", "SMTP_USER", "SMTP_PASS", "MAIL_FROM"];
  const parsed = apiEnvSchema.safeParse(Object.fromEntries(Object.entries(source).filter(([k, v]) => !(blankIsUnset.includes(k) && (v ?? "").trim() === ""))));
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid environment: ${problems}`);
  }
  const env = parsed.data;
  if (env.EXPOSE_DEV_TOKENS && base.NODE_ENV === "production") throw new Error("Invalid environment: EXPOSE_DEV_TOKENS=true is refused when NODE_ENV=production (it would let anyone reset any password)");
  const mail = parseMail(env);
  const publicUrl = env.PUBLIC_URL ? parsePublicUrl(env.PUBLIC_URL) : null;
  if (mail && !publicUrl) throw new Error("Invalid environment: PUBLIC_URL is required when SMTP_HOST is set (emails need a trustworthy base address for their links)");
  return {
    base,
    webOrigins: env.WEB_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean),
    cookieSecure: env.COOKIE_SECURE,
    cookieName: "sf_session",
    sessionTtlSeconds: env.SESSION_TTL_DAYS * 86400,
    trustProxyHops: env.TRUST_PROXY_HOPS,
    exposeDevTokens: env.EXPOSE_DEV_TOKENS,
    publicUrl,
    mail,
    aiPricing: parsePricing(env.AI_PRICING),
    rateLimits: defaultRateLimits,
  };
}

function parsePricing(raw: string | undefined): ApiConfig["aiPricing"] {
  if (!raw?.trim()) return {};
  try {
    return pricingSchema.parse(JSON.parse(raw));
  } catch {
    throw new Error("Invalid environment: AI_PRICING must be JSON like {\"model-id\":{\"inPerMTok\":0.1,\"outPerMTok\":0.4}}");
  }
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function parsePublicUrl(raw: string): string {
  const u = new URL(raw);
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("Invalid environment: PUBLIC_URL must start with http:// or https://");
  if (u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) throw new Error("Invalid environment: PUBLIC_URL must be just the address, like https://support.example.com (no path, query or login)");
  return u.origin;
}

function parseMail(env: { SMTP_HOST?: string; SMTP_PORT: number; SMTP_TLS: "starttls" | "tls" | "none"; SMTP_USER?: string; SMTP_PASS?: string; MAIL_FROM?: string }): MailConfig | null {
  if (!env.SMTP_HOST) {
    if (env.SMTP_USER || env.SMTP_PASS || env.MAIL_FROM) throw new Error("Invalid environment: SMTP_USER / SMTP_PASS / MAIL_FROM are set but SMTP_HOST is not, so email would silently stay off");
    return null;
  }
  if (!env.MAIL_FROM) throw new Error("Invalid environment: MAIL_FROM is required when SMTP_HOST is set");
  if (!/^[^\r\n<>]*(<[^\s<>@]+@[^\s<>@]+>|[^\s<>@]+@[^\s<>@]+)$/.test(env.MAIL_FROM)) throw new Error("Invalid environment: MAIL_FROM must look like support@example.com or SupportFlow <support@example.com>");
  if (!!env.SMTP_USER !== !!env.SMTP_PASS) throw new Error("Invalid environment: SMTP_USER and SMTP_PASS must be set together");
  if (env.SMTP_TLS === "none" && !LOOPBACK.has(env.SMTP_HOST.toLowerCase())) throw new Error("Invalid environment: SMTP_TLS=none is only allowed for a server on this machine (localhost); use starttls or tls so the password and the emails are not readable on the network");
  return { host: env.SMTP_HOST, port: env.SMTP_PORT, tls: env.SMTP_TLS, user: env.SMTP_USER, pass: env.SMTP_PASS, from: env.MAIL_FROM };
}
