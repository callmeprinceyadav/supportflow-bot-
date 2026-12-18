"use client";
import { Check, Copy } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { originSchema, widgetSettingsSchema, type WidgetSettings } from "@supportflow/shared";
import { api, errorMessage } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { readableOn } from "@/lib/color";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, Label, Textarea } from "@/components/ui/input";

/** Settings card for the website chat widget: on/off, which websites may show it, how many visitor questions per day, how it looks, and the code to paste. */
export function WidgetSettingsCard({ slug, initial, usedToday, onSaved }: { slug: string; initial: WidgetSettings; usedToday: number | null; onSaved: () => void }) {
  const [enabled, setEnabled] = useState(initial.enabled);
  const [sites, setSites] = useState(initial.allowedOrigins.join("\n"));
  const [limit, setLimit] = useState(String(initial.dailyLimit));
  const [color, setColor] = useState(initial.color);
  const [title, setTitle] = useState(initial.title);
  const [msg, setMsg] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  const lines = sites.split("\n").map((l) => l.trim()).filter(Boolean);
  const checked = lines.map((l) => ({ line: l, parsed: originSchema.safeParse(l) }));
  const problems = checked.filter((c) => !c.parsed.success).map((c) => `${c.line}: ${c.parsed.error!.issues[0]!.message}`);
  const valid = widgetSettingsSchema.safeParse({ enabled, allowedOrigins: lines, dailyLimit: Number(limit), color, title });
  const base = typeof window === "undefined" ? "" : window.location.origin;
  const snippet = `<script src="${base}/widget.js" data-org="${slug}" async></script>`;
  const onHttp = typeof window !== "undefined" && window.location.protocol === "http:";

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!valid.success) { setMsg({ tone: "danger", text: valid.error.issues[0]!.message }); return; }
    setBusy(true); setMsg(null);
    try {
      await api("/org", { method: "PATCH", body: { widget: valid.data } });
      setMsg({ tone: "success", text: enabled ? "Saved. The chat button appears on the listed websites." : "Saved. The chat button is switched off. It can take up to 15 seconds to disappear from pages that are already loaded; chats that are open stop working at once." });
      onSaved();
    } catch (err) { setMsg({ tone: "danger", text: errorMessage(err) }); } finally { setBusy(false); }
  }

  return (
    <Card>
      <CardHeader><CardTitle>Website chat widget</CardTitle></CardHeader>
      <CardContent>
        <form onSubmit={save} className="space-y-4">
          {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
          <p className="text-sm text-muted-foreground">Adds a chat button to your own website. Visitors don’t need an account: they can ask questions and get answers from your documents, with sources. They can’t open tickets from the chat; when it can’t answer, it points them to your <Link href={`/portal/${slug}`} className="text-primary underline" target="_blank">support portal</Link>.</p>

          <label className="flex items-start gap-3 text-sm">
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} className="mt-0.5 size-4 accent-[var(--primary)]" />
            <span><span className="font-medium">Show the chat on my website</span><br /><span className="text-muted-foreground">Turn off at any time: the button disappears and open chats stop working.</span></span>
          </label>

          <div>
            <Label htmlFor="widget-sites">Websites allowed to show it</Label>
            <Textarea id="widget-sites" rows={3} value={sites} onChange={(e) => setSites(e.target.value)} placeholder={"https://www.example.com"} aria-describedby="widget-sites-help" spellCheck={false} />
            <p id="widget-sites-help" className="mt-1 text-xs text-muted-foreground">One per line, up to 5, written as in the browser’s address bar without a page: <code>https://www.example.com</code>. The chat refuses to appear anywhere else. <code>www.example.com</code> and <code>example.com</code> are different websites.</p>
            {problems.length > 0 && <ul className="mt-1 space-y-0.5 text-xs text-rose-700">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
            {onHttp && lines.some((l) => l.startsWith("https://")) && (
              <p className="mt-2 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-900">This dashboard is served over <code>http://</code>. A website on <code>https://</code> cannot show a chat that is served over <code>http://</code> (browsers block it), so it will not appear there until SupportFlow itself is served over https.</p>
            )}
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <Label htmlFor="widget-limit">Visitor questions per day</Label>
              <Input id="widget-limit" type="number" min={10} max={2000} step={1} value={limit} onChange={(e) => setLimit(e.target.value)} aria-describedby="widget-limit-help" />
              <p id="widget-limit-help" className="mt-1 text-xs text-muted-foreground">Each question uses your Gemini quota. When today’s limit is reached, visitors are pointed to your support portal. 10–2000.{usedToday !== null && <> <strong className="text-foreground">Used today: {usedToday} of {Number(limit) || initial.dailyLimit}.</strong></>}</p>
            </div>
            <div>
              <Label htmlFor="widget-title">Chat title</Label>
              <Input id="widget-title" value={title} maxLength={40} onChange={(e) => setTitle(e.target.value)} placeholder="Your company name" />
              <p className="mt-1 text-xs text-muted-foreground">Shown at the top of the chat. Leave empty to use your company name.</p>
            </div>
          </div>

          <div>
            <Label htmlFor="widget-color">Accent colour</Label>
            <div className="flex items-center gap-3">
              <input id="widget-color" type="color" value={/^#[0-9a-fA-F]{6}$/.test(color) ? color : "#4338ca"} onChange={(e) => setColor(e.target.value)} className="h-10 w-14 cursor-pointer rounded-md border border-input bg-card p-1" />
              <span aria-hidden className="inline-flex size-10 items-center justify-center rounded-full text-xs font-semibold shadow" style={{ background: color, color: readableOn(/^#[0-9a-fA-F]{6}$/.test(color) ? color : "#4338ca") }}>Chat</span>
              <code className="text-xs text-muted-foreground">{color}</code>
            </div>
          </div>

          <Button type="submit" disabled={busy || problems.length > 0}>{busy ? "Saving…" : "Save widget settings"}</Button>
        </form>

        <div className="mt-6 space-y-2 border-t border-border pt-4">
          <h3 className="text-sm font-semibold">Add it to your website</h3>
          <p className="text-sm text-muted-foreground">Paste this once, just before <code>&lt;/body&gt;</code> on every page that should show the chat.</p>
          <div className="flex items-start gap-2">
            <textarea readOnly aria-label="Widget code" rows={2} value={snippet} onFocus={(e) => e.currentTarget.select()} className="w-full resize-none rounded-md border border-input bg-muted px-3 py-2 font-mono text-xs" />
            <Button type="button" variant="outline" size="sm" className="shrink-0 gap-1.5" onClick={async () => { if (await copyText(snippet)) { setCopied(true); setTimeout(() => setCopied(false), 1500); } }}>
              {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}{copied ? "Copied" : "Copy"}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">No website to try it on yet? Add this dashboard’s own address{base ? <> (<code className="select-all">{base}</code>)</> : null} to the list above, save, then open the <Link href={`/widget-demo/${slug}`} target="_blank" className="text-primary underline">demo page</Link>. Visitors’ questions also appear under Analytics → Knowledge gaps when they can’t be answered, and are deleted after 90 days.</p>
        </div>
      </CardContent>
    </Card>
  );
}
