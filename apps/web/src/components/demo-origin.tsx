"use client";
import { useSyncExternalStore } from "react";

/** The address of the page the visitor is on, exactly as it must be written in the "allowed websites" list. */
export function DemoOrigin() {
  const origin = useSyncExternalStore(() => () => undefined, () => window.location.origin, () => "");
  return <code className="select-all rounded bg-slate-100 px-1.5 py-0.5">{origin}</code>;
}
