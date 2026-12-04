"use client";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { Alert, Loading } from "@/components/ui/alert";
import { PriorityBadge, StatusBadge } from "@/components/ui/badges";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";
import { PageHeader } from "@/components/page-header";
import type { Me, TicketList } from "@/lib/types";
import { useFetch } from "@/lib/use-fetch";
import { timeAgo } from "@/lib/utils";

const FILTER_KEYS = ["q", "status", "priority", "assignee", "sort", "page"] as const;

export function TicketsView({ me }: { me: Me }) {
  const isStaff = me.role !== "CUSTOMER";
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [search, setSearch] = useState(params.get("q") ?? "");

  const setParam = (key: (typeof FILTER_KEYS)[number], value: string) => {
    const next = new URLSearchParams(params.toString());
    if (value) next.set(key, value); else next.delete(key);
    if (key !== "page") next.delete("page"); // any filter change returns to page 1
    router.replace(`${pathname}?${next.toString()}`);
  };

  // Debounce typing so we don't query on every keystroke.
  useEffect(() => {
    const t = setTimeout(() => { if (search !== (params.get("q") ?? "")) setParam("q", search); }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

  const qs = new URLSearchParams();
  for (const k of FILTER_KEYS) { const v = params.get(k); if (v) qs.set(k, v); }
  const { data, error, loading } = useFetch<TicketList>(`/tickets?${qs.toString()}`);
  const page = Number(params.get("page") ?? 1);
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const hasFilters = FILTER_KEYS.some((k) => k !== "sort" && k !== "page" && params.get(k));

  return (
    <>
      <PageHeader title={isStaff ? "Tickets" : "My requests"} description={isStaff ? "Everything in your workspace." : "Your conversations with our support team."}
        actions={!isStaff && <Link href="/app/tickets/new" className={buttonVariants()}>New request</Link>} />

      <form role="search" onSubmit={(e) => e.preventDefault()} className="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <Input aria-label="Search tickets" type="search" placeholder="Search subject or description…" value={search} onChange={(e) => setSearch(e.target.value)} className="lg:col-span-2" />
        <Select aria-label="Status" value={params.get("status") ?? ""} onChange={(e) => setParam("status", e.target.value)}>
          <option value="">All statuses</option><option value="OPEN">Open</option><option value="IN_PROGRESS">In progress</option>
          <option value="WAITING_FOR_CUSTOMER">Waiting for customer</option><option value="RESOLVED">Resolved</option><option value="CLOSED">Closed</option>
        </Select>
        {isStaff ? (
          <>
            <Select aria-label="Priority" value={params.get("priority") ?? ""} onChange={(e) => setParam("priority", e.target.value)}>
              <option value="">All priorities</option><option value="URGENT">Urgent</option><option value="HIGH">High</option><option value="MEDIUM">Medium</option><option value="LOW">Low</option>
            </Select>
            <Select aria-label="Assignee" value={params.get("assignee") ?? ""} onChange={(e) => setParam("assignee", e.target.value)}>
              <option value="">Anyone</option><option value="me">Assigned to me</option><option value="unassigned">Unassigned</option>
            </Select>
          </>
        ) : (
          <Select aria-label="Sort" value={params.get("sort") ?? ""} onChange={(e) => setParam("sort", e.target.value)}>
            <option value="">Recently updated</option><option value="created">Newest first</option>
          </Select>
        )}
      </form>

      {hasFilters && <Button variant="ghost" size="sm" className="mb-3" onClick={() => { setSearch(""); router.replace(pathname); }}>Clear filters</Button>}
      {loading && !data ? <Loading /> : error ? <Alert>{error}</Alert> : !data || data.items.length === 0 ? (
        <div className="rounded-lg border border-dashed border-input p-10 text-center">
          <p className="font-medium">{hasFilters ? "No tickets match these filters" : isStaff ? "No tickets yet" : "You have no requests yet"}</p>
          {!isStaff && !hasFilters && <p className="mt-1 text-sm text-muted-foreground">Need help? <Link className="text-primary underline" href="/app/tickets/new">Send us a request</Link>.</p>}
        </div>
      ) : (
        <div className="overflow-hidden rounded-lg border border-border bg-card">
          <ul className="divide-y divide-border" aria-label="Tickets">
            {data.items.map((t) => (
              <li key={t.id}>
                <Link href={`/app/tickets/${t.id}`} className="grid gap-x-4 gap-y-1 px-4 py-3 hover:bg-muted sm:grid-cols-[1fr_auto]">
                  <span className="truncate font-medium">{t.subject} <span className="font-mono text-xs font-normal text-muted-foreground">{t.ref}</span></span>
                  <span className="flex flex-wrap items-center gap-2 sm:justify-end"><StatusBadge status={t.status} />{isStaff && <PriorityBadge priority={t.priority} />}</span>
                  <span className="text-xs text-muted-foreground sm:col-span-2">
                    {isStaff && <>{t.customer?.name} · </>}{t.category ? `${t.category} · ` : ""}
                    {t.assignee ? `with ${t.assignee.name}` : "unassigned"} · updated {timeAgo(t.updatedAt)}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
          <div className="flex items-center justify-between border-t border-border px-4 py-2 text-sm">
            <span className="text-muted-foreground">{data.total} ticket{data.total === 1 ? "" : "s"}</span>
            <nav aria-label="Pagination" className="flex items-center gap-2">
              <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setParam("page", String(page - 1))}>Previous</Button>
              <span aria-live="polite">Page {page} of {pages}</span>
              <Button variant="outline" size="sm" disabled={page >= pages} onClick={() => setParam("page", String(page + 1))}>Next</Button>
            </nav>
          </div>
        </div>
      )}
    </>
  );
}
