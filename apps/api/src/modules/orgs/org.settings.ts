import { WIDGET_DEFAULTS, widgetSettingsSchema, type WidgetSettings } from "@supportflow/shared";

/**
 * Typed readers for the organisation's `settings` JSON column. Everything reads through these helpers, so an unknown, old or
 * hand-edited value can never reach a response, a header or the widget.
 */

/** Questions the admin suggests to customers (shown as chips on an empty chat and after "hi"). */
export function starterQuestionsOf(settings: unknown): string[] {
  const s = (settings ?? {}) as { starterQuestions?: unknown };
  return Array.isArray(s.starterQuestions) ? s.starterQuestions.filter((q): q is string => typeof q === "string").slice(0, 6) : [];
}

/**
 * The widget settings stored in an organisation's `settings` JSON. Always goes through the schema, so a hand-edited or old value can
 * never reach a Content-Security-Policy header or the widget; anything invalid reads as "widget off, defaults".
 */
export function widgetOf(settings: unknown): WidgetSettings {
  const stored = (settings as { widget?: unknown } | null | undefined)?.widget;
  const parsed = widgetSettingsSchema.safeParse({ ...WIDGET_DEFAULTS, ...(typeof stored === "object" && stored !== null ? stored : {}) });
  return parsed.success ? parsed.data : { ...WIDGET_DEFAULTS, allowedOrigins: [] };
}
