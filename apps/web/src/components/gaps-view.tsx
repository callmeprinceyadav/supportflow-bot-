"use client";
import Link from "next/link";
import { useState } from "react";
import { AnalyticsTabs } from "@/components/analytics-tabs";
import { PageHeader } from "@/components/page-header";
import { RichAnswer } from "@/components/rich-answer";
import { Alert, Loading, Spinner } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Select } from "@/components/ui/input";
import { api, errorMessage } from "@/lib/api";
import { REASONS } from "@/lib/reasons";
import type { GapCheck, GapGroup, GapsReport } from "@/lib/types";
import { useFetch } from "@/lib/use-fetch";
import { cn, label, timeAgo } from "@/lib/utils";

const chip = "inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset whitespace-nowrap";
const times = (n: number) => (n === 1 ? "once" : `${n} times`);
const day = (iso: string) => new Date(iso).toLocaleDateString("en", { day: "numeric", month: "short" });

/** Result of "Try it now": did the assistant answer this question with the documents as they are NOW? */
function CheckResult({ r }: { r: GapCheck }) {
  if (r.kind === "ANSWER") {
    return (
      <div className="rounded-md border border-green-200 bg-green-50/60 p-3 text-sm dark:border-green-900 dark:bg-green-950/30">
        <p className="mb-2 font-medium text-green-800 dark:text-green-300">✓ Answered now</p>
        <RichAnswer text={r.text} />
        {r.citations.length > 0 && <p className="mt-2 text-xs text-muted-foreground">Sources: {[...new Set(r.citations.map((c) => c.title))].join(", ")}</p>}
      </div>
    );
  }
  const why = r.kind === "CLARIFY" ? "The assistant would ask a clarifying question first." : `Still not answered: ${REASONS[r.reason ?? ""] ?? label(r.reason ?? "unknown")}.`;
  return (
    <div className="rounded-md border border-amber-200 bg-amber-50/60 p-3 text-sm dark:border-amber-900 dark:bg-amber-950/30">
      <p className="font-medium text-amber-900 dark:text-amber-300">{why}</p>
      {r.kind === "CLARIFY" && <p className="mt-1">{r.text}</p>}
      {r.kind !== "CLARIFY" && <p className="mt-1 text-muted-foreground">Upload or update a document that covers this, wait until it is <em>Ready</em>, then try again.</p>}
    </div>
  );
}

function GapCard({ g, status, onChanged }: { g: GapGroup; status: "open" | "resolved"; onChanged: () => void }) {
  const [check, setCheck] = useState<GapCheck | null>(null);
  const [busy, setBusy] = useState<"check" | "resolve" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const headingId = `gap-${g.id}`;

  async function tryNow() {
    setBusy("check"); setError(null);
    try { setCheck(await api<GapCheck>("/analytics/gaps/check", { method: "POST", body: { question: g.title } })); }
    catch (e) { setError(errorMessage(e)); }
    finally { setBusy(null); }
  }
  async function resolve(resolved: boolean) {
    setBusy("resolve"); setError(null);
    try { await api("/analytics/gaps/resolve", { method: "POST", body: { ids: g.ids, resolved } }); onChanged(); }
    catch (e) { setError(errorMessage(e)); setBusy(null); }
  }

  return (
    <Card role="article" aria-labelledby={headingId} className="p-4 sm:p-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-2">
          <h3 id={headingId} className="break-words font-medium leading-snug">“{g.title}”</h3>
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className={cn(chip, "bg-primary/10 text-primary ring-primary/20")}>Asked {times(g.count)}</span>
            {g.refused > 0 && <span className={cn(chip, "bg-slate-100 text-slate-700 ring-slate-300 dark:bg-slate-800 dark:text-slate-200 dark:ring-slate-600")}>{g.refused} refused</span>}
            {g.notHelpful > 0 && <span className={cn(chip, "bg-orange-50 text-orange-800 ring-orange-200")}>{g.notHelpful} marked not helpful</span>}
            {g.previouslyResolvedAt && <span className={cn(chip, "bg-amber-50 text-amber-900 ring-amber-300")} title="A similar topic was marked resolved, and customers are still not getting an answer">Back again · resolved {day(g.previouslyResolvedAt)}</span>}
            <span className="text-muted-foreground">last asked {timeAgo(g.lastAsked)}{g.count > 1 && ` · first ${timeAgo(g.firstAsked)}`}</span>
          </div>
        </div>
        <div className="flex shrink-0 gap-2">
          {status === "open" && (
            <Button variant="outline" size="sm" onClick={tryNow} disabled={busy !== null} aria-label={`Try it now: ${g.title}`}>
              {busy === "check" ? <><Spinner /> Checking…</> : "Try it now"}
            </Button>
          )}
          <Button variant={status === "open" ? "default" : "outline"} size="sm" onClick={() => resolve(status === "open")} disabled={busy !== null}>
            {busy === "resolve" ? "Saving…" : status === "open" ? "Mark resolved" : "Reopen"}
          </Button>
        </div>
      </div>

      {(g.examples.length > 0 || g.reasons.length > 0) && (
        <div className="mt-3 grid gap-3 text-sm sm:grid-cols-2">
          {g.examples.length > 0 && (
            <div>
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Also asked as</p>
              <ul className="mt-1 space-y-0.5">{g.examples.map((e) => <li key={e} className="break-words text-muted-foreground">“{e}”</li>)}</ul>
            </div>
          )}
          {g.reasons.length > 0 && (
            <div>
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Why it was refused</p>
              <ul className="mt-1 space-y-0.5">{g.reasons.map((r) => <li key={r.reason} className="flex justify-between gap-3"><span>{REASONS[r.reason] ?? label(r.reason)}</span><span className="tabular-nums text-muted-foreground">{r.n}</span></li>)}</ul>
            </div>
          )}
        </div>
      )}
      {status === "resolved" && g.resolvedAt && <p className="mt-3 text-xs text-muted-foreground">Marked resolved {timeAgo(g.resolvedAt)}.</p>}
      <div aria-live="polite" className="empty:hidden mt-3">
        {error && <Alert>{error}</Alert>}
        {check && <CheckResult r={check} />}
      </div>
    </Card>
  );
}

export function GapsView() {
  const [days, setDays] = useState<7 | 30 | 90>(30);
  const [status, setStatus] = useState<"open" | "resolved">("open");
  const { data, error, loading, reload } = useFetch<GapsReport>(`/analytics/gaps?days=${days}&status=${status}`);

  return (
    <>
      <PageHeader title="Analytics" description="Questions your documents did not answer well, grouped by topic. Fix the biggest ones first."
        actions={<div><label htmlFor="gap-range" className="sr-only">Date range</label><Select id="gap-range" value={days} onChange={(e) => setDays(Number(e.target.value) as 7 | 30 | 90)} className="w-40"><option value={7}>Last 7 days</option><option value={30}>Last 30 days</option><option value={90}>Last 90 days</option></Select></div>} />
      <AnalyticsTabs />

      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div role="group" aria-label="Show" className="inline-flex rounded-md border border-border bg-card p-0.5">
          {(["open", "resolved"] as const).map((s) => (
            <button key={s} type="button" aria-pressed={status === s} onClick={() => setStatus(s)}
              className={cn("rounded px-3 py-1.5 text-sm", status === s ? "bg-muted font-medium" : "text-muted-foreground hover:text-foreground")}>
              {s === "open" ? "Open" : "Resolved"}
            </button>
          ))}
        </div>
        {data && data.totals.signals > 0 && (
          <p className="text-sm text-muted-foreground">
            {data.totals.signals} question{data.totals.signals === 1 ? "" : "s"} in {data.totals.groups} topic{data.totals.groups === 1 ? "" : "s"}
            {data.totals.truncated && " (most recent 300 shown)"}
          </p>
        )}
      </div>

      {loading && !data ? <Loading /> : error || !data ? <Alert>{error ?? "Could not load knowledge gaps"}</Alert> : data.groups.length === 0 ? (
        <Card className="p-8 text-center">
          <p className="font-medium">{status === "open" ? `No open gaps in the last ${days} days.` : `Nothing marked resolved in the last ${days} days.`}</p>
          <p className="mt-1 text-sm text-muted-foreground">
            {status === "open" ? "When the assistant can’t answer a question from your documents, or a customer marks an answer “not helpful”, it shows up here." : "Topics you mark resolved move here. If customers keep asking, they come back to Open, flagged."}
          </p>
        </Card>
      ) : (
        <div className="space-y-3">
          {data.groups.map((g) => <GapCard key={g.ids.join(",")} g={g} status={status} onChanged={reload} />)}
          {data.totals.groups > data.groups.length && <p className="text-xs text-muted-foreground">Showing the {data.groups.length} biggest topics.</p>}
        </div>
      )}

      <p className="mt-6 text-xs text-muted-foreground">
        Only administrators see this page. Who asked is never shown, and questions are deleted after 90 days. Similar questions are grouped automatically, so a topic may occasionally appear twice. After fixing a topic, upload the document on the <Link href="/app/knowledge" className="text-primary hover:underline">Knowledge</Link> page, use <em>Try it now</em>, then mark it resolved.
      </p>
    </>
  );
}
