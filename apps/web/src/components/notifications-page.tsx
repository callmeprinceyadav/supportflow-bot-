"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { api, errorMessage } from "@/lib/api";
import type { NotificationItem, NotificationList } from "@/lib/types";
import { useFetch } from "@/lib/use-fetch";
import { cn, formatDateTime, timeAgo } from "@/lib/utils";
import { Alert, Loading } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/page-header";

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
