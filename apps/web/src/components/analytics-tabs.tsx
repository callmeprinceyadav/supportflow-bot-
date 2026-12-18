"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";

const TABS = [{ href: "/app/analytics", label: "Overview" }, { href: "/app/analytics/gaps", label: "Knowledge gaps" }];

/** Overview / Knowledge gaps switcher shown at the top of both analytics pages. */
export function AnalyticsTabs() {
  const pathname = usePathname();
  return (
    <nav aria-label="Analytics sections" className="-mt-2 mb-6 flex gap-1 border-b border-border">
      {TABS.map((t) => {
        const active = pathname === t.href;
        return (
          <Link key={t.href} href={t.href} aria-current={active ? "page" : undefined}
            className={cn("-mb-px border-b-2 px-3 py-2 text-sm", active ? "border-primary font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground")}>
            {t.label}
          </Link>
        );
      })}
    </nav>
  );
}
