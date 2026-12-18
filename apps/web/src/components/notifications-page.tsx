"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { api, errorMessage } from "@/lib/api";
import type { Me, NotificationItem, NotificationList } from "@/lib/types";
import { useFetch } from "@/lib/use-fetch";
import { cn, formatDateTime, timeAgo } from "@/lib/utils";
import { Alert, Loading } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/page-header";

/** Customers can switch off the "support replied" emails. (Staff are never emailed about tickets, so they don't see this.) */
function EmailPreference() {
  const me = useFetch<Me>("/auth/me");
  const [on, setOn] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!me.data || me.data.role !== "CUSTOMER") return null;
  const value = on ?? me.data.user.emailNotifications;
  async function change(next: boolean) {
    setBusy(true); setError(null);
    setOn(next); // the box moves at once; it goes back if saving fails
    try { await api("/auth/me", { method: "PATCH", body: { emailNotifications: next } }); }
    catch (e) { setOn(!next); setError(errorMessage(e)); } finally { setBusy(false); }
  }
  return (
    <div className="mb-4 rounded-lg border border-border bg-card p-4">
      <label className="flex items-start gap-2.5 text-sm">
        <input type="checkbox" checked={value} disabled={busy} onChange={(e) => void change(e.target.checked)} className="mt-0.5 size-4 accent-[var(--primary)]" />
        <span><span className="font-medium">Email me when support replies to my requests</span><span className="block text-muted-foreground">At most one email per request every 10 minutes. Password and invitation emails are always sent.</span></span>
      </label>
      {error && <Alert className="mt-2">{error}</Alert>}
    </div>
  );
}

export function NotificationsPage() {
  const router = useRouter();
  const [unreadOnly, setUnreadOnly] = useState(false);
  const { data, error, loading, reload } = useFetch<NotificationList>(`/notifications?limit=50${unreadOnly ? "&unread=true" : ""}`);
  const [actionError, setActionError] = useState<string | null>(null);
  async function open(n: NotificationItem) {
    if (!n.readAt) await api(`/notifications/${n.id}/read`, { method: "POST", body: {} }).catch(() => undefined);
    if (n.data?.ticketId) router.push(`/app/tickets/${n.data.ticketId}`); else await reload();
  }
  async function markAllRead() {
    setActionError(null);
    try { await api("/notifications/read-all", { method: "POST", body: {} }); await reload(); } catch (e) { setActionError(errorMessage(e)); }
  }
  return (
    <>
      <PageHeader title="Notifications" description="Updates about your tickets. Read notifications are removed after 30 days."
        actions={<div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={() => setUnreadOnly((v) => !v)} aria-pressed={unreadOnly}>{unreadOnly ? "Showing unread" : "Show unread only"}</Button>
          <Button size="sm" disabled={!data || data.unread === 0} onClick={() => void markAllRead()}>Mark all read</Button>
        </div>} />
      <EmailPreference />
      {actionError && <Alert>{actionError}</Alert>}
      {loading && !data ? <Loading /> : error ? <Alert>{error}</Alert> : !data || data.notifications.length === 0 ? (
        <div className="rounded-lg border border-dashed border-input p-10 text-center"><p className="font-medium">{unreadOnly ? "Nothing unread" : "No notifications yet"}</p></div>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card" aria-label="Notifications">
          {data.notifications.map((n) => (
            <li key={n.id}>
              <button type="button" onClick={() => void open(n)} className={cn("flex w-full cursor-pointer gap-3 px-4 py-3 text-left hover:bg-muted", !n.readAt && "bg-indigo-50/60")}>
                <span aria-hidden className={cn("mt-1.5 size-2 shrink-0 rounded-full", n.readAt ? "bg-transparent" : "bg-primary")} />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium">{n.title}{!n.readAt && <span className="sr-only"> (unread)</span>}</span>
                  {n.body && <span className="mt-0.5 block text-sm break-words text-muted-foreground">{n.body}</span>}
                </span>
                <time dateTime={n.createdAt} title={formatDateTime(n.createdAt)} className="shrink-0 text-xs text-muted-foreground">{timeAgo(n.createdAt)}</time>
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
