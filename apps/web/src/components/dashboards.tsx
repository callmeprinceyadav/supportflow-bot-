"use client";
import Link from "next/link";
import { Bar, BarChart, CartesianGrid, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import type { TicketPriority, TicketStatus } from "@supportflow/shared";
import { Alert, Loading } from "@/components/ui/alert";
import { PriorityBadge, StatusBadge } from "@/components/ui/badges";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PageHeader, Stat } from "@/components/page-header";
import type { AdminDashboard, AgentDashboard, Workload } from "@/lib/types";
import { useFetch } from "@/lib/use-fetch";
import { label, timeAgo } from "@/lib/utils";

const PRIORITY_COLOR: Record<TicketPriority, string> = { LOW: "#94a3b8", MEDIUM: "#38bdf8", HIGH: "#fb923c", URGENT: "#ef4444" };
const STATUS_COLOR: Record<TicketStatus, string> = { OPEN: "#3b82f6", IN_PROGRESS: "#8b5cf6", WAITING_FOR_CUSTOMER: "#f59e0b", RESOLVED: "#22c55e", CLOSED: "#94a3b8" };

function WorkloadTable({ rows }: { rows: Workload[] }) {
  return (
    <table className="w-full text-sm">
      <caption className="sr-only">Active tickets per staff member</caption>
      <thead><tr className="text-left text-xs text-muted-foreground"><th className="pb-2 font-medium">Name</th><th className="pb-2 font-medium">Role</th><th className="pb-2 text-right font-medium">Active tickets</th></tr></thead>
      <tbody>{rows.map((w) => (
        <tr key={w.userId} className="border-t border-border"><td className="py-2">{w.name}</td><td className="py-2 text-muted-foreground">{label(w.role)}</td><td className="py-2 text-right tabular-nums">{w.activeTickets}</td></tr>
      ))}</tbody>
    </table>
  );
}

const SHORT: Record<string, string> = { IN_PROGRESS: "In progress", WAITING_FOR_CUSTOMER: "Waiting" }; // keeps x-axis labels from colliding

function CountChart<T extends string>({ data, colors, title }: { data: { name: T; count: number }[]; colors?: Record<T, string>; title: string }) {
  return (
    <div role="img" aria-label={`${title}: ${data.map((d) => `${label(d.name)} ${d.count}`).join(", ")}`} className="h-56">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data.map((d) => ({ ...d, display: SHORT[d.name] ?? label(d.name) }))} margin={{ left: -20, right: 8, top: 8 }}>
          <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e2e8f0" />
          <XAxis dataKey="display" tick={{ fontSize: 12 }} interval={0} />
          <YAxis allowDecimals={false} tick={{ fontSize: 12 }} />
          <Tooltip cursor={{ fill: "#f1f5f9" }} />
          <Bar dataKey="count" radius={[4, 4, 0, 0]}>{data.map((d) => <Cell key={d.name} fill={colors?.[d.name] ?? "#4338ca"} />)}</Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

export function AgentDashboardView() {
  const { data, error, loading } = useFetch<AgentDashboard>("/dashboard/agent");
  if (loading) return <Loading />;
  if (error || !data) return <Alert>{error ?? "Could not load the dashboard"}</Alert>;
  return (
    <>
      <PageHeader title="Your dashboard" description="What needs attention right now." />
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Assigned to me" value={data.assignedToMe.active} hint="open, in progress or waiting" href="/app/tickets?assignee=me" />
        <Stat label="Unassigned" value={data.unassigned} hint="waiting to be claimed" href="/app/tickets?assignee=unassigned" />
        <Stat label="Open (new)" value={data.openTotal} hint="not yet started" href="/app/tickets?status=OPEN" />
        <Stat label="My urgent" value={data.myActiveByPriority.URGENT} hint="active urgent tickets" href="/app/tickets?assignee=me&priority=URGENT" />
      </div>
      <div className="mt-6 grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader><CardTitle>Recently updated</CardTitle></CardHeader>
          <CardContent className="p-0">
            {data.recentlyUpdated.length === 0 ? <p className="p-5 text-sm text-muted-foreground">No tickets yet.</p> : (
              <ul className="divide-y divide-border">{data.recentlyUpdated.map((t) => (
                <li key={t.id}>
                  <Link href={`/app/tickets/${t.id}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-5 py-3 hover:bg-muted">
                    <span className="min-w-0 flex-1 truncate text-sm font-medium">{t.subject}</span>
                    <StatusBadge status={t.status} /><PriorityBadge priority={t.priority} />
                    <span className="w-full text-xs text-muted-foreground sm:w-auto">{t.customer} · {t.assignee ? `with ${t.assignee.name}` : "unassigned"} · {timeAgo(t.updatedAt)}</span>
                  </Link>
                </li>
              ))}</ul>
            )}
          </CardContent>
        </Card>
        <Card><CardHeader><CardTitle>Team workload</CardTitle></CardHeader><CardContent><WorkloadTable rows={data.workload} /></CardContent></Card>
      </div>
    </>
  );
}

export function AdminDashboardView() {
  const { data, error, loading } = useFetch<AdminDashboard>("/dashboard/admin");
  if (loading) return <Loading />;
  if (error || !data) return <Alert>{error ?? "Could not load the dashboard"}</Alert>;
  const priority = (Object.keys(data.byPriority) as TicketPriority[]).map((name) => ({ name, count: data.byPriority[name] }));
  const status = (Object.keys(data.byStatus) as TicketStatus[]).map((name) => ({ name, count: data.byStatus[name] }));
  return (
    <>
      <PageHeader title="Overview" description="Live figures from your tickets." />
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Total tickets" value={data.totals.total} href="/app/tickets" />
        <Stat label="Open" value={data.totals.open} hint="not yet started" href="/app/tickets?status=OPEN" />
        <Stat label="Pending" value={data.totals.pending} hint="in progress or waiting on customer" />
        <Stat label="Resolved" value={data.totals.resolved} hint="resolved or closed" />
      </div>
      <div className="mt-6 grid gap-4 lg:grid-cols-2">
        <Card><CardHeader><CardTitle>Tickets by status</CardTitle></CardHeader><CardContent><CountChart data={status} colors={STATUS_COLOR} title="Tickets by status" /></CardContent></Card>
        <Card><CardHeader><CardTitle>Tickets by priority</CardTitle></CardHeader><CardContent><CountChart data={priority} colors={PRIORITY_COLOR} title="Tickets by priority" /></CardContent></Card>
        <Card>
          <CardHeader><CardTitle>Tickets by category</CardTitle></CardHeader>
          <CardContent>
            {data.byCategory.length === 0 ? <p className="text-sm text-muted-foreground">No tickets yet.</p> :
              <CountChart data={data.byCategory.map((c) => ({ name: c.category, count: c.count }))} title="Tickets by category" />}
          </CardContent>
        </Card>
        <Card><CardHeader><CardTitle>Agent workload</CardTitle></CardHeader><CardContent><WorkloadTable rows={data.agentWorkload} /></CardContent></Card>
        <Card className="lg:col-span-2">
          <CardHeader><CardTitle>Customer activity</CardTitle></CardHeader>
          <CardContent className="grid gap-6 sm:grid-cols-3">
            <div><p className="text-xs text-muted-foreground">Customers</p><p className="text-2xl font-semibold tabular-nums">{data.customerActivity.totalCustomers}</p></div>
            <div><p className="text-xs text-muted-foreground">New in last 30 days</p><p className="text-2xl font-semibold tabular-nums">{data.customerActivity.newCustomersLast30Days}</p></div>
            <div><p className="text-xs text-muted-foreground">Tickets in last 30 days</p><p className="text-2xl font-semibold tabular-nums">{data.customerActivity.ticketsLast30Days}</p></div>
            <div className="sm:col-span-3">
              <p className="mb-2 text-xs font-medium text-muted-foreground">Most active customers</p>
              {data.customerActivity.topCustomers.length === 0 ? <p className="text-sm text-muted-foreground">No tickets yet.</p> : (
                <ol className="space-y-1 text-sm">{data.customerActivity.topCustomers.map((c, i) => <li key={i} className="flex justify-between"><span>{c.name}</span><span className="tabular-nums text-muted-foreground">{c.tickets} {c.tickets === 1 ? "ticket" : "tickets"}</span></li>)}</ol>
              )}
            </div>
          </CardContent>
        </Card>
      </div>
    </>
  );
}
