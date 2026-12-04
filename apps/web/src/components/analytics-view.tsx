"use client";
import { useState } from "react";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Alert, Loading } from "@/components/ui/alert";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Select } from "@/components/ui/input";
import { PageHeader, Stat } from "@/components/page-header";
import type { AnalyticsOverview } from "@/lib/types";
import { useFetch } from "@/lib/use-fetch";
import { label } from "@/lib/utils";

const pct = (r: number | null) => (r === null ? "–" : `${Math.round(r * 100)}%`);
const num = (n: number) => n.toLocaleString("en");
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
function duration(min: number | null): string {
  if (min === null) return "–";
  if (min < 1) return "under a minute"; // sub-minute values are real, but "0 min" would read like missing data
  if (min < 90) return `${Math.round(min)} min`;
  const h = min / 60;
  return h < 36 ? `${h.toFixed(1)} h` : `${(h / 24).toFixed(1)} days`;
}
const REASONS: Record<string, string> = {
  no_relevant_documents: "Nothing relevant in the documents", low_relevance: "Documents only loosely related", model_declined: "Documents found, but not enough to answer",
  no_knowledge_base: "No documents uploaded", knowledge_base_needs_reindex: "Documents need reprocessing", invalid_citation: "Answer cited a source that does not exist",
  no_citations: "Answer had no citation", unsupported_figures: "Answer contained a number not in the documents", invalid_model_output: "Unusable model output", provider_blocked: "Blocked by the AI provider",
};

function DayChart({ data, title, color }: { data: { date: string; count: number }[]; title: string; color: string }) {
  const total = data.reduce((n, d) => n + d.count, 0);
  return (
    <div role="img" aria-label={`${title}: ${total} in total over ${data.length} days`} className="h-52">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data.map((d) => ({ ...d, day: d.date.slice(5) }))} margin={{ left: -20, right: 8, top: 8 }}>
          <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e2e8f0" />
          <XAxis dataKey="day" tick={{ fontSize: 11 }} interval="preserveStartEnd" minTickGap={24} />
          <YAxis allowDecimals={false} tick={{ fontSize: 12 }} />
          <Tooltip cursor={{ fill: "#f1f5f9" }} />
          <Bar dataKey="count" name={title} fill={color} radius={[3, 3, 0, 0]} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

export function AnalyticsView() {
  const [days, setDays] = useState<7 | 30 | 90>(30);
  const { data, error, loading } = useFetch<AnalyticsOverview>(`/analytics/overview?days=${days}`);

  return (
    <>
      <PageHeader title="Analytics" description="Real figures from your tickets, assistant conversations and AI usage. Nothing here is estimated unless it says so."
        actions={<div><label htmlFor="range" className="sr-only">Date range</label><Select id="range" value={days} onChange={(e) => setDays(Number(e.target.value) as 7 | 30 | 90)} className="w-40"><option value={7}>Last 7 days</option><option value={30}>Last 30 days</option><option value={90}>Last 90 days</option></Select></div>} />
      {loading && !data ? <Loading /> : error || !data ? <Alert>{error ?? "Could not load analytics"}</Alert> : (() => {
        const { tickets: t, assistant: a, usage: u } = data;
        return (
          <div className="space-y-6">
            <section aria-labelledby="h-tickets" className="space-y-3">
              <h2 id="h-tickets" className="text-lg font-semibold">Tickets</h2>
              <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
                <Stat label="Created" value={num(t.created)} hint={`${t.createdViaAssistant} via assistant · ${t.createdDirectly} direct`} />
                <Stat label="Asked for a person" value={num(t.handoffsRequested)} hint="handoff requests" />
                <Stat label="First reply (median)" value={duration(t.medianFirstResponseMinutes)} hint={`from ${plural(t.firstResponseSample, "ticket")} with a public reply`} />
                <Stat label="Resolution (median)" value={duration(t.medianResolutionMinutes)} hint={`from ${plural(t.resolutionSample, "resolved ticket")}`} />
              </div>
              <Card><CardHeader><CardTitle>Tickets created per day</CardTitle></CardHeader><CardContent><DayChart data={t.createdPerDay} title="Tickets created" color="#4338ca" /></CardContent></Card>
            </section>

            <section aria-labelledby="h-assistant" className="space-y-3">
              <h2 id="h-assistant" className="text-lg font-semibold">Assistant</h2>
              <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-6">
                <Stat label="Questions asked" value={num(a.questions)} hint={a.byKind.GREETING ? `+ ${plural(a.byKind.GREETING, "greeting")}` : undefined} />
                <Stat label="Rated helpful" value={pct(a.feedback.helpfulRate)} hint={`${a.feedback.helpful} 👍 · ${a.feedback.notHelpful} 👎`} />
                <Stat label="Answered from documents" value={pct(a.rates.answered)} hint={plural(a.byKind.ANSWER!, "turn")} />
                <Stat label="Refused (no reliable answer)" value={pct(a.rates.refused)} hint={plural(a.byKind.ABSTAIN!, "turn")} />
                <Stat label="Offered a person" value={pct(a.rates.escalated)} hint={plural(a.byKind.PROPOSAL!, "proposal")} />
                <Stat label="Clarifying question" value={pct(a.rates.clarified)} hint={plural(a.byKind.CLARIFY!, "turn")} />
              </div>
              <div className="grid gap-4 lg:grid-cols-2">
                <Card><CardHeader><CardTitle>Assistant turns per day</CardTitle></CardHeader><CardContent><DayChart data={a.turnsPerDay} title="Assistant turns" color="#0ea5e9" /></CardContent></Card>
                <Card>
                  <CardHeader><CardTitle>Why the documents could not answer</CardTitle></CardHeader>
                  <CardContent>
                    {a.unansweredReasons.length === 0 ? <p className="text-sm text-muted-foreground">No unanswered questions in this period.</p> : (
                      <ul className="space-y-1 text-sm">{a.unansweredReasons.map((r) => <li key={r.reason} className="flex justify-between gap-3"><span>{REASONS[r.reason] ?? label(r.reason)}</span><span className="tabular-nums text-muted-foreground">{r.n}</span></li>)}</ul>
                    )}
                    <p className="mt-3 text-xs text-muted-foreground">Counts only: customers’ questions are not listed here. Many “not enough” answers usually mean a document is missing.</p>
                  </CardContent>
                </Card>
              </div>
              <Card>
                <CardHeader><CardTitle>Proposed actions (create ticket / talk to a person)</CardTitle></CardHeader>
                <CardContent className="grid gap-4 sm:grid-cols-6">
                  {([["Proposed", a.proposals.total], ["Confirmed", a.proposals.CONFIRMED], ["Cancelled", a.proposals.CANCELLED], ["Expired", a.proposals.EXPIRED], ["Waiting", a.proposals.PENDING]] as const).map(([k, v]) => <div key={k}><p className="text-xs text-muted-foreground">{k}</p><p className="text-2xl font-semibold tabular-nums">{v}</p></div>)}
                  <div><p className="text-xs text-muted-foreground">Confirm rate</p><p className="text-2xl font-semibold tabular-nums">{pct(a.proposals.confirmRate)}</p><p className="text-xs text-muted-foreground">of decided</p></div>
                </CardContent>
              </Card>
            </section>

            <section aria-labelledby="h-usage" className="space-y-3">
              <h2 id="h-usage" className="text-lg font-semibold">AI usage</h2>
              <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
                <Stat label="Model requests" value={num(u.totals.requests)} />
                <Stat label="Tokens in" value={num(u.totals.tokensIn)} />
                <Stat label="Tokens out" value={num(u.totals.tokensOut)} />
                <Stat label="Estimated cost" value={u.estimatedCostUsd === null ? "–" : `$${u.estimatedCostUsd.toFixed(4)}`} hint={u.pricingConfigured ? "tokens × your configured prices" : "set AI_PRICING to enable"} />
              </div>
              <Card>
                <CardContent className="overflow-x-auto p-0">
                  {u.byModel.length === 0 ? <p className="p-5 text-sm text-muted-foreground">No AI requests in this period.</p> : (
                    <table className="w-full min-w-[640px] text-sm">
                      <caption className="sr-only">AI usage by model</caption>
                      <thead><tr className="border-b border-border text-left text-xs text-muted-foreground"><th className="px-4 py-2 font-medium">Model</th><th className="px-2 py-2 font-medium">Kind</th><th className="px-2 py-2 text-right font-medium">Requests</th><th className="px-2 py-2 text-right font-medium">Tokens in</th><th className="px-2 py-2 text-right font-medium">Tokens out</th><th className="px-2 py-2 text-right font-medium">Avg ms</th><th className="px-4 py-2 text-right font-medium">p95 ms</th></tr></thead>
                      <tbody>{u.byModel.map((m) => (
                        <tr key={`${m.model}-${m.kind}`} className="border-b border-border last:border-0">
                          <td className="break-all px-4 py-2 font-mono text-xs">{m.model}</td><td className="px-2 py-2">{label(m.kind)}</td>
                          <td className="px-2 py-2 text-right tabular-nums">{num(m.requests)}</td>
                          <td className="px-2 py-2 text-right tabular-nums">{num(m.tokensIn)}{m.tokensAreEstimates && <abbr title="Estimated: the embedding API reports no usage, so tokens are characters ÷ 4" className="ml-0.5 no-underline">*</abbr>}</td>
                          <td className="px-2 py-2 text-right tabular-nums">{num(m.tokensOut)}</td><td className="px-2 py-2 text-right tabular-nums">{num(m.avgLatencyMs)}</td><td className="px-4 py-2 text-right tabular-nums">{num(m.p95LatencyMs)}</td>
                        </tr>
                      ))}</tbody>
                    </table>
                  )}
                </CardContent>
              </Card>
              <p className="text-xs text-muted-foreground">* Embedding token counts are estimates (characters ÷ 4). {u.costNote}</p>
            </section>
          </div>
        );
      })()}
    </>
  );
}
