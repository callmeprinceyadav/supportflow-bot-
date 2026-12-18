"use client";
import { useState } from "react";
import type { WidgetSettings } from "@supportflow/shared";
import { api, errorMessage } from "@/lib/api";
import { useFetch } from "@/lib/use-fetch";
import { Alert, Loading } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, Label, Textarea } from "@/components/ui/input";
import { PageHeader } from "@/components/page-header";
import { WidgetSettingsCard } from "@/components/widget-settings";

export function SettingsView() {
  const org = useFetch<{ id: string; name: string; slug: string; starterQuestions: string[]; widget: WidgetSettings; widgetUsedToday: number | null }>("/org");
  const [msg, setMsg] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  if (org.loading && !org.data) return <Loading />;
  if (!org.data) return <Alert>{org.error}</Alert>;
  const portal = typeof window === "undefined" ? "" : `${window.location.origin}/portal/${org.data.slug}`;

  async function save(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true); setMsg(null);
    try {
      await api("/org", { method: "PATCH", body: { name: String(new FormData(e.currentTarget).get("name")) } });
      setMsg({ tone: "success", text: "Saved." });
      await org.reload();
    } catch (err) { setMsg({ tone: "danger", text: errorMessage(err) }); } finally { setBusy(false); }
  }

  return (
    <>
      <PageHeader title="Settings" />
      <div className="grid max-w-2xl gap-5">
        <Card>
          <CardHeader><CardTitle>Organisation</CardTitle></CardHeader>
          <CardContent>
            <form onSubmit={save} className="space-y-3">
              {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
              <div><Label htmlFor="name">Name</Label><Input id="name" name="name" defaultValue={org.data.name} required minLength={2} maxLength={100} /></div>
              <Button type="submit" disabled={busy}>{busy ? "Saving…" : "Save"}</Button>
            </form>
          </CardContent>
        </Card>
        <StarterQuestions key={org.data.id} initial={org.data.starterQuestions} onSaved={() => void org.reload()} />
        <WidgetSettingsCard key={`widget-${org.data.id}`} slug={org.data.slug} initial={org.data.widget} usedToday={org.data.widgetUsedToday} onSaved={() => void org.reload()} />
        <Card>
          <CardHeader><CardTitle>Customer portal</CardTitle></CardHeader>
          <CardContent className="space-y-2 text-sm">
            <p className="text-muted-foreground">Share this link with your customers so they can sign up and send requests to your team.</p>
            <input readOnly aria-label="Customer portal link" value={portal} onFocus={(e) => e.currentTarget.select()} className="w-full rounded-md border border-input bg-muted px-3 py-2" />
          </CardContent>
        </Card>
      </div>
    </>
  );
}

/** The questions customers see on an empty chat and after saying "hi". One per line, up to 6. */
function StarterQuestions({ initial, onSaved }: { initial: string[]; onSaved: () => void }) {
  const [text, setText] = useState(initial.join("\n"));
  const [msg, setMsg] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const questions = text.split("\n").map((q) => q.trim()).filter(Boolean);
  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setMsg(null);
    try {
      await api("/org", { method: "PATCH", body: { starterQuestions: questions } });
      setMsg({ tone: "success", text: "Saved. Customers will see these in the assistant." });
      onSaved();
    } catch (err) { setMsg({ tone: "danger", text: errorMessage(err) }); } finally { setBusy(false); }
  }
  return (
    <Card>
      <CardHeader><CardTitle>Assistant: suggested questions</CardTitle></CardHeader>
      <CardContent>
        <form onSubmit={save} className="space-y-3">
          {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
          <p className="text-sm text-muted-foreground">Shown to customers as buttons when they open the assistant or say “hi”. Use questions your documents answer. One per line, up to 6.</p>
          <div>
            <Label htmlFor="starters">Suggested questions</Label>
            <Textarea id="starters" rows={5} value={text} onChange={(e) => setText(e.target.value)} placeholder={"How do refunds work?\nHow long does delivery take?"} />
            <p className={`mt-1 text-xs ${questions.length > 6 ? "text-rose-700" : "text-muted-foreground"}`}>{questions.length}/6</p>
          </div>
          {questions.length > 0 && (
            <div aria-hidden className="flex flex-wrap gap-2">{questions.slice(0, 6).map((q) => <span key={q} className="rounded-full border border-primary/25 px-3 py-1 text-xs text-primary">{q}</span>)}</div>
          )}
          <Button type="submit" disabled={busy || questions.length > 6}>{busy ? "Saving…" : "Save questions"}</Button>
        </form>
      </CardContent>
    </Card>
  );
}
