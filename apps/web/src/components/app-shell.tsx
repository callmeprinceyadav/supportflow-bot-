"use client";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useState } from "react";
import { api } from "@/lib/api";
import type { Me, Role } from "@/lib/types";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/input";
import { NotificationBell } from "@/components/notification-bell";

const NAV: { href: string; label: string; roles: Role[] }[] = [
  { href: "/app", label: "Dashboard", roles: ["ADMIN", "AGENT"] },
  { href: "/app/tickets", label: "Tickets", roles: ["ADMIN", "AGENT"] },
  { href: "/app/assistant", label: "Ask", roles: ["CUSTOMER"] },
  { href: "/app/tickets", label: "My requests", roles: ["CUSTOMER"] },
  { href: "/app/tickets/new", label: "New request", roles: ["CUSTOMER"] },
  { href: "/app/analytics", label: "Analytics", roles: ["ADMIN"] },
  { href: "/app/knowledge", label: "Knowledge", roles: ["ADMIN"] },
  { href: "/app/team", label: "Team", roles: ["ADMIN"] },
  { href: "/app/settings", label: "Settings", roles: ["ADMIN"] },
];

export function AppShell({ me, children }: { me: Me; children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const role = me.role!;
  const orgName = me.memberships.find((m) => m.organisation.id === me.activeOrganisationId)?.organisation.name ?? "";

  const isActive = (href: string) => (href === "/app" ? pathname === "/app" : href === "/app/tickets" ? pathname === href || /^\/app\/tickets\/(?!new)/.test(pathname) : pathname.startsWith(href));

  async function logout() {
    setBusy(true);
    await api("/auth/logout", { method: "POST", body: {} }).catch(() => undefined);
    router.replace("/login");
    router.refresh();
  }
  async function switchOrg(organisationId: string) {
    try {
      await api("/auth/switch-organisation", { method: "POST", body: { organisationId } });
    } catch { return; } // the select snaps back to the current workspace; nothing changed
    router.replace("/app");
    router.refresh();
  }

  return (
    <div className="min-h-screen">
      <header className="border-b border-border bg-card">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3">
          <Link href="/app" className="text-sm font-semibold tracking-tight text-primary">SupportFlow AI</Link>
          <nav aria-label="Main" className="order-last flex w-full gap-1 overflow-x-auto sm:order-none sm:w-auto">
            {NAV.filter((n) => n.roles.includes(role)).map((n) => (
              <Link key={n.label} href={n.href} aria-current={isActive(n.href) ? "page" : undefined}
                className={cn("rounded-md px-3 py-1.5 text-sm whitespace-nowrap", isActive(n.href) ? "bg-muted font-medium" : "text-muted-foreground hover:bg-muted")}>
                {n.label}
              </Link>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-3">
            {me.memberships.length > 1 ? (
              <Select aria-label="Organisation" className="h-8 w-44 text-xs" value={me.activeOrganisationId ?? ""} onChange={(e) => void switchOrg(e.target.value)}>
                {me.memberships.map((m) => <option key={m.organisation.id} value={m.organisation.id}>{m.organisation.name} ({m.role.toLowerCase()})</option>)}
              </Select>
            ) : <span className="hidden text-sm text-muted-foreground sm:inline">{orgName}</span>}
            <NotificationBell key={me.activeOrganisationId ?? "none"} />
            <span className="hidden text-sm sm:inline">{me.user.name}</span>
            <Button variant="outline" size="sm" onClick={logout} disabled={busy}>Sign out</Button>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-4 py-6">{children}</main>
    </div>
  );
}
