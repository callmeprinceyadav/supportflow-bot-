import { cn } from "@/lib/utils";

/** role="alert" so screen readers announce errors as they appear. */
export function Alert({ tone = "danger", className, ...p }: React.ComponentProps<"div"> & { tone?: "danger" | "success" | "warning" }) {
  const tones = { danger: "border-danger/30 bg-danger-soft text-danger", success: "border-success/30 bg-success-soft text-success", warning: "border-warning/30 bg-warning-soft text-warning" };
  return <div role={tone === "danger" ? "alert" : "status"} className={cn("rounded-md border px-3 py-2 text-sm", tones[tone], className)} {...p} />;
}
export const Spinner = () => <div role="status" aria-label="Loading" className="size-5 animate-spin rounded-full border-2 border-input border-t-primary" />;
export const Loading = () => <div className="flex justify-center py-12"><Spinner /></div>;
