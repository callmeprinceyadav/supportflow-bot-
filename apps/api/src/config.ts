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
}

export interface ApiConfig {
  base: BaseEnv;
  webOrigins: string[];
  cookieSecure: boolean;
  cookieName: string;
  sessionTtlSeconds: number;
  trustProxyHops: number;
  /** In non-production, invitation/reset tokens are returned in the response (no email sender yet). */
  exposeDevTokens: boolean;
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
};

export function loadApiConfig(source: Record<string, string | undefined> = process.env): ApiConfig {
  const base = loadBaseEnv(source);
  const parsed = apiEnvSchema.safeParse(source);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid environment: ${problems}`);
  }
  const env = parsed.data;
  return {
    base,
    webOrigins: env.WEB_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean),
    cookieSecure: env.COOKIE_SECURE,
    cookieName: "sf_session",
    sessionTtlSeconds: env.SESSION_TTL_DAYS * 86400,
    trustProxyHops: env.TRUST_PROXY_HOPS,
    exposeDevTokens: base.NODE_ENV !== "production",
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
