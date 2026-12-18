import { z } from "zod";

/**
 * Settings of the website chat widget (Phase 12). Stored inside the organisation's `settings` JSON and edited only by admins.
 *
 * Websites are written as ORIGINS (scheme + host [+ port], nothing else) because that is exactly what a browser compares when it
 * decides whether a page may embed the chat. The origins end up in a Content-Security-Policy header, so they are normalised
 * through the URL parser AND checked against a strict pattern: anything that could smuggle a second directive (";", spaces,
 * quotes, wildcards) is refused rather than escaped.
 */
const SAFE_ORIGIN = /^https?:\/\/[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/;
export const isSafeOrigin = (o: string): boolean => o.length <= 120 && SAFE_ORIGIN.test(o);

export const originSchema = z.string().trim().max(120).transform((value, ctx) => {
  const bad = (message: string) => { ctx.addIssue({ code: "custom", message }); return z.NEVER; };
  let url: URL;
  try { url = new URL(value); } catch { return bad(`"${value}" is not a web address. Use something like https://www.example.com`); }
  if (url.protocol !== "http:" && url.protocol !== "https:") return bad("Only http:// and https:// websites can be added");
  if (url.username || url.password) return bad("Remove the username and password from the address");
  if (url.pathname !== "/" || url.search || url.hash) return bad("Use just the site address, like https://www.example.com (no page path)");
  const origin = url.origin; // lower-cased, default port dropped, IDN converted to punycode
  return isSafeOrigin(origin) ? origin : bad(`"${value}" is not a valid website address (wildcards are not allowed)`);
});

export const WIDGET_DEFAULTS = { enabled: false, allowedOrigins: [] as string[], dailyLimit: 200, color: "#4338ca", title: "" };

export const widgetSettingsSchema = z.object({
  enabled: z.boolean(),
  allowedOrigins: z.array(originSchema).max(5, "At most 5 websites").transform((list) => [...new Set(list)]),
  /** Guest questions per day (UTC) that may reach the AI. A question costs real Gemini quota; at the limit visitors are pointed to the support portal. */
  dailyLimit: z.number().int().min(10, "At least 10 per day").max(2000, "At most 2000 per day"),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use a colour like #4338ca").transform((c) => c.toLowerCase()),
  title: z.string().trim().max(40, "Keep the title under 40 characters"),
}).refine((w) => !w.enabled || w.allowedOrigins.length > 0, { message: "Add at least one website before turning the widget on", path: ["allowedOrigins"] });
export type WidgetSettings = z.infer<typeof widgetSettingsSchema>;

/** What the (public) widget needs to know about an organisation. Never contains anything an admin has not chosen to publish. */
export interface EmbedConfig {
  enabled: boolean;
  name?: string;
  title?: string;
  color?: string;
  starterQuestions?: string[];
  allowedOrigins?: string[];
}

export interface GuestSession { token: string; expiresAt: string }
