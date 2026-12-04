"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Bell } from "lucide-react";
import { api } from "@/lib/api";
import type { NotificationList } from "@/lib/types";
import { timeAgo } from "@/lib/utils";
import { Button } from "@/components/ui/button";

const POLL_MS = 20_000;

/**
 * Notifications by POLLING, not push. Every open page asks one tiny endpoint (served from Redis) for the unread count every
 * 20 s, only while the tab is visible. At this scale that is a few requests per minute per person and a notification shows up
 * within ~20 s. Server-sent events would add long-lived connections for a latency nobody here needs yet (see docs/decisions.md).
 */
export function NotificationBell() {
  const router = useRouter();
  const [unread, setUnread] = useState(0);
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<NotificationList["notifications"] | null>(null);
  const root = useRef<HTMLDivElement>(null);

  const refreshCount = useCallback(async () => {
    try { setUnread((await api<{ unread: number }>("/notifications/unread-count")).unread); } catch { /* transient: try again at the next tick */ }
  }, []);
  const loadList = useCallback(async () => {
    try { const r = await api<NotificationList>("/notifications?limit=15"); setItems(r.notifications); setUnread(r.unread); } catch { setItems([]); }
  }, []);

  useEffect(() => {
    void refreshCount();
    const tick = () => { if (!document.hidden) void refreshCount(); };
    const t = setInterval(tick, POLL_MS);
    document.addEventListener("visibilitychange", tick); // catch up the moment the tab becomes visible again
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", tick); };
  }, [refreshCount]);

  useEffect(() => {
    if (!open) return;
    void loadList();
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    const onClick = (e: MouseEvent) => { if (root.current && !root.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("keydown", onKey); document.addEventListener("mousedown", onClick);
    return () => { document.removeEventListener("keydown", onKey); document.removeEventListener("mousedown", onClick); };
  }, [open, loadList]);

  async function go(n: NotificationList["notifications"][number]) {
    setOpen(false);
    if (!n.readAt) { setUnread((u) => Math.max(0, u - 1)); await api(`/notifications/${n.id}/read`, { method: "POST", body: {} }).catch(() => undefined); }
    if (n.data?.ticketId) router.push(`/app/tickets/${n.data.ticketId}`);
  }
  async function markAll() {
    await api("/notifications/read-all", { method: "POST", body: {} }).catch(() => undefined);
    setUnread(0); setItems((all) => all?.map((n) => ({ ...n, readAt: n.readAt ?? new Date().toISOString() })) ?? null);
  }

  return (
    <div ref={root} className="relative">
      <button type="button" aria-label={unread ? `Notifications, ${unread} unread` : "Notifications"} aria-expanded={open} aria-haspopup="true" onClick={() => setOpen((o) => !o)}
        className="relative inline-flex size-9 cursor-pointer items-center justify-center rounded-md hover:bg-muted">
        <Bell className="size-5" aria-hidden />
        {unread > 0 && <span aria-hidden className="absolute -right-0.5 -top-0.5 flex min-w-4 items-center justify-center rounded-full bg-danger px-1 text-[10px] font-semibold leading-4 text-white">{unread > 99 ? "99+" : unread}</span>}
      </button>
      {open && (
        <div role="region" aria-label="Notifications" className="absolute right-0 z-20 mt-2 w-80 max-w-[90vw] rounded-lg border border-border bg-card shadow-lg">
          <div className="flex items-center justify-between border-b border-border px-3 py-2">
            <p className="text-sm font-semibold">Notifications</p>
            <Button variant="ghost" size="sm" disabled={unread === 0} onClick={() => void markAll()}>Mark all read</Button>
          </div>
          <ul className="max-h-96 overflow-y-auto">
            {items === null ? <li className="p-4 text-sm text-muted-foreground">Loading…</li> : items.length === 0 ? <li className="p-4 text-sm text-muted-foreground">Nothing yet. You’ll see assignments, replies and status changes here.</li> :
              items.map((n) => (
                <li key={n.id} className="border-b border-border last:border-0">
                  <button type="button" onClick={() => void go(n)} className="flex w-full cursor-pointer gap-2 px-3 py-2 text-left hover:bg-muted">
                    <span aria-hidden className={`mt-1.5 size-2 shrink-0 rounded-full ${n.readAt ? "bg-transparent" : "bg-primary"}`} />
                    <span className="min-w-0">
                      <span className={`block text-sm ${n.readAt ? "" : "font-semibold"}`}>{n.title}{!n.readAt && <span className="sr-only"> (unread)</span>}</span>
                      {n.body && <span className="block truncate text-xs text-muted-foreground">{n.body}</span>}
                      <span className="block text-xs text-muted-foreground">{timeAgo(n.createdAt)}</span>
                    </span>
                  </button>
                </li>
              ))}
          </ul>
          <div className="border-t border-border px-3 py-2 text-center"><Link href="/app/notifications" onClick={() => setOpen(false)} className="text-xs font-medium text-primary underline">View all notifications</Link></div>
        </div>
      )}
    </div>
  );
}
