"use client";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";
import { ADMIN_ONLY_TRANSITIONS, TICKET_TRANSITIONS, type TicketPriority, type TicketStatus } from "@supportflow/shared";
import { api, errorMessage } from "@/lib/api";
import type { Me, Member, TicketDetail } from "@/lib/types";
import { useFetch } from "@/lib/use-fetch";
import { formatDateTime, label, timeAgo } from "@/lib/utils";
import { Alert, Loading } from "@/components/ui/alert";
import { PriorityBadge, StatusBadge } from "@/components/ui/badges";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, Label, Select, Textarea } from "@/components/ui/input";

export function TicketDetailView({ me }: { me: Me }) {
  const { id } = useParams<{ id: string }>();
  const isStaff = me.role !== "CUSTOMER";
  const ticket = useFetch<TicketDetail>(`/tickets/${id}`);
  const members = useFetch<{ members: Member[] }>(isStaff ? "/org/members" : null);
  const [actionError, setActionError] = useState<string | null>(null);

  /** Runs a mutation, then reloads the ticket so the screen shows what the server actually stored. */
  async function act(fn: () => Promise<unknown>): Promise<boolean> {
    setActionError(null);
    try { await fn(); await ticket.reload(); return true; } catch (e) { setActionError(errorMessage(e)); await ticket.reload(); return false; }
  }

  if (ticket.loading && !ticket.data) return <Loading />;
  if (ticket.error || !ticket.data) {
    return (<div className="space-y-3"><Alert>{ticket.error ?? "Ticket not found"}</Alert><Link href="/app/tickets" className="text-sm text-primary underline">Back to tickets</Link></div>);
  }
  const t = ticket.data;
  const staff = (members.data?.members ?? []).filter((m) => m.role !== "CUSTOMER");
  const names = new Map(staff.map((m) => [m.userId, m.name]));
  const nextStatuses: TicketStatus[] = [...TICKET_TRANSITIONS[t.status], ...(me.role === "ADMIN" ? (ADMIN_ONLY_TRANSITIONS[t.status] ?? []) : [])];
  const closed = t.status === "CLOSED";
  const mine = t.assignee?.id === me.user.id;

  return (
    <>
      <Link href="/app/tickets" className="text-sm text-muted-foreground hover:underline">← {isStaff ? "All tickets" : "My requests"}</Link>
      <div className="mt-2 mb-5 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight break-words">{t.subject}</h1>
          <p className="mt-1 text-sm text-muted-foreground"><span className="font-mono">{t.ref}</span> · Opened {formatDateTime(t.createdAt)}{t.customer && isStaff ? ` by ${t.customer.name}` : ""}{t.category ? ` · ${t.category}` : ""}</p>
        </div>
        <div className="flex items-center gap-2"><StatusBadge status={t.status} />{isStaff && <PriorityBadge priority={t.priority} />}</div>
      </div>
      {actionError && <Alert className="mb-4">{actionError}</Alert>}

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="space-y-5">
          <Card><CardHeader><CardTitle>Original request</CardTitle></CardHeader><CardContent><p className="whitespace-pre-wrap break-words text-sm">{t.description}</p></CardContent></Card>

          <section aria-labelledby="conv">
            <h2 id="conv" className="mb-3 text-sm font-semibold">Conversation</h2>
            {t.comments.length === 0 ? <p className="text-sm text-muted-foreground">No replies yet.</p> : (
              <ol className="space-y-3">
                {t.comments.map((c) => {
                  const fromStaff = c.author.role !== "CUSTOMER";
                  return (
                    <li key={c.id} className={`rounded-lg border p-4 ${c.isInternal ? "border-amber-300 bg-amber-50" : fromStaff ? "border-indigo-200 bg-indigo-50/50" : "border-border bg-card"}`}>
                      <div className="mb-1 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                        <span className="font-medium text-foreground">{c.author.name}</span>
                        <span>{fromStaff ? "Support" : "Customer"}</span>
                        {c.isInternal && <span className="rounded bg-amber-200 px-1.5 py-0.5 font-medium text-amber-900">Internal note · customers can’t see this</span>}
                        <time dateTime={c.createdAt} title={formatDateTime(c.createdAt)}>{timeAgo(c.createdAt)}</time>
                      </div>
                      <p className="whitespace-pre-wrap break-words text-sm">{c.body}</p>
                    </li>
                  );
                })}
              </ol>
            )}
          </section>

          {closed ? <Alert tone="warning">This ticket is closed. Open a new request if you need more help.</Alert> :
            <ReplyBox isStaff={isStaff} onSend={(body, isInternal) => act(() => api(`/tickets/${id}/comments`, { method: "POST", body: { body, isInternal } }))} />}
        </div>

        <aside className="space-y-5">
          {isStaff ? (
            <Card>
              <CardHeader><CardTitle>Manage</CardTitle></CardHeader>
              <CardContent className="space-y-4">
                <div>
                  <p className="mb-1 text-sm font-medium">Status</p>
                  {nextStatuses.length === 0 ? <p className="text-sm text-muted-foreground">Closed tickets can’t change status.</p> : (
                    <div className="flex flex-wrap gap-2">
                      {nextStatuses.map((s) => <Button key={s} size="sm" variant="outline" onClick={() => act(() => api(`/tickets/${id}/status`, { method: "POST", body: { status: s } }))}>{label(s)}</Button>)}
                    </div>
                  )}
                </div>
                <div>
                  <Label htmlFor="priority">Priority</Label>
                  <Select id="priority" value={t.priority} onChange={(e) => act(() => api(`/tickets/${id}`, { method: "PATCH", body: { priority: e.target.value as TicketPriority } }))}>
                    {(["LOW", "MEDIUM", "HIGH", "URGENT"] as const).map((p) => <option key={p} value={p}>{label(p)}</option>)}
                  </Select>
                </div>
                <div>
                  <Label htmlFor="assignee">Assigned to</Label>
                  {me.role === "ADMIN" ? (
                    <Select id="assignee" value={t.assignee?.id ?? ""} onChange={(e) => act(() => api(`/tickets/${id}/assign`, { method: "POST", body: { assigneeId: e.target.value || null } }))}>
                      <option value="">Unassigned</option>
                      {staff.map((m) => <option key={m.userId} value={m.userId}>{m.name}</option>)}
                    </Select>
                  ) : !t.assignee ? (
                    <Button size="sm" onClick={() => act(() => api(`/tickets/${id}/assign`, { method: "POST", body: { assigneeId: me.user.id } }))}>Assign to me</Button>
                  ) : mine ? (
                    <div className="space-y-2">
                      <Select id="assignee" value={me.user.id} onChange={(e) => act(() => api(`/tickets/${id}/assign`, { method: "POST", body: { assigneeId: e.target.value || null } }))}>
                        <option value="">Release (unassign)</option>
                        {staff.map((m) => <option key={m.userId} value={m.userId}>{m.userId === me.user.id ? "Me" : `Hand over to ${m.name}`}</option>)}
                      </Select>
                    </div>
                  ) : <p className="text-sm">{t.assignee.name} <span className="text-muted-foreground">(only they or an admin can reassign)</span></p>}
                </div>
                <CategoryField key={t.category ?? ""} value={t.category ?? ""} onSave={(category) => act(() => api(`/tickets/${id}`, { method: "PATCH", body: { category: category || null } }))} />
              </CardContent>
            </Card>
          ) : (
            <Card><CardHeader><CardTitle>Details</CardTitle></CardHeader><CardContent className="space-y-2 text-sm">
              <p><span className="text-muted-foreground">Handled by:</span> {t.assignee ? t.assignee.name : "Waiting for an agent"}</p>
              <p><span className="text-muted-foreground">Last update:</span> {timeAgo(t.updatedAt)}</p>
              {t.resolvedAt && <p><span className="text-muted-foreground">Resolved:</span> {formatDateTime(t.resolvedAt)}</p>}
              {t.status === "WAITING_FOR_CUSTOMER" && <Alert tone="warning">We’re waiting for your reply.</Alert>}
            </CardContent></Card>
          )}

          {isStaff && t.conversation && t.conversation.length > 0 && (
            <Card>
              <CardHeader><CardTitle>Assistant conversation</CardTitle></CardHeader>
              <CardContent>
                <details>
                  <summary className="cursor-pointer text-xs text-muted-foreground">What the customer asked the assistant before this ticket ({t.conversation.length} messages)</summary>
                  <ol className="mt-2 space-y-2 text-xs">{t.conversation.map((m, i) => (
                    <li key={i} className={m.role === "CUSTOMER" ? "font-medium" : "text-muted-foreground"}><span className="uppercase">{m.role === "CUSTOMER" ? "Customer" : "Assistant"}:</span> {m.content}</li>
                  ))}</ol>
                </details>
              </CardContent>
            </Card>
          )}

          {isStaff && t.customer && (
            <Card><CardHeader><CardTitle>Customer</CardTitle></CardHeader><CardContent className="text-sm"><p className="font-medium">{t.customer.name}</p><p className="break-all text-muted-foreground">{t.customer.email}</p></CardContent></Card>
          )}

          {isStaff && (
            <Card>
              <CardHeader><CardTitle>History</CardTitle></CardHeader>
              <CardContent>
                <ol className="space-y-2 text-xs">
                  {t.events.map((e) => (
                    <li key={e.id} className="text-muted-foreground">
                      <span className="text-foreground">{describeEvent(e, names)}</span>{" "}
                      <span>by {e.actor?.name ?? "system"} · <time dateTime={e.createdAt} title={formatDateTime(e.createdAt)}>{timeAgo(e.createdAt)}</time></span>
                    </li>
                  ))}
                </ol>
              </CardContent>
            </Card>
          )}
        </aside>
      </div>
    </>
  );
}

function describeEvent(e: TicketDetail["events"][number], names: Map<string, string>): string {
  const who = (id: string | null) => (id ? (names.get(id) ?? "a team member") : "nobody");
  switch (e.type) {
    case "CREATED": return "Ticket opened";
    case "STATUS_CHANGED": return `Status ${label(e.fromValue ?? "")} → ${label(e.toValue ?? "")}`;
    case "ASSIGNED": return `Assignee ${who(e.fromValue)} → ${who(e.toValue)}`;
    case "PRIORITY_CHANGED": return `Priority ${label(e.fromValue ?? "")} → ${label(e.toValue ?? "")}`;
    case "COMMENT_ADDED": return e.toValue === "internal" ? "Internal note added" : "Reply added";
    default: return label(e.type);
  }
}

function ReplyBox({ isStaff, onSend }: { isStaff: boolean; onSend: (body: string, internal: boolean) => Promise<boolean> }) {
  const [body, setBody] = useState("");
  const [internal, setInternal] = useState(false);
  const [busy, setBusy] = useState(false);
  async function send(e: React.FormEvent) {
    e.preventDefault();
    if (!body.trim()) return;
    setBusy(true);
    const sent = await onSend(body, internal);
    if (sent) { setBody(""); setInternal(false); } // a failed send keeps the text so nothing the user typed is lost
    setBusy(false);
  }
  return (
    <form onSubmit={send} className={`rounded-lg border p-4 ${internal ? "border-amber-300 bg-amber-50" : "border-border bg-card"}`}>
      <Label htmlFor="reply">{internal ? "Internal note" : "Reply"}</Label>
      <Textarea id="reply" value={body} onChange={(e) => setBody(e.target.value)} maxLength={5000} rows={4} placeholder={internal ? "Only your team will see this." : isStaff ? "Write a reply to the customer…" : "Write your reply…"} />
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        {isStaff ? <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={internal} onChange={(e) => setInternal(e.target.checked)} className="size-4" /> Internal note (hidden from customer)</label> : <span />}
        <Button type="submit" disabled={busy || !body.trim()}>{busy ? "Sending…" : internal ? "Add note" : "Send reply"}</Button>
      </div>
    </form>
  );
}

function CategoryField({ value, onSave }: { value: string; onSave: (v: string) => void }) {
  const [v, setV] = useState(value);
  return (
    <div>
      <Label htmlFor="category">Category</Label>
      <Input id="category" value={v} maxLength={50} placeholder="None" onChange={(e) => setV(e.target.value)} onBlur={() => { if (v.trim() !== value) onSave(v.trim()); }} />
    </div>
  );
}
