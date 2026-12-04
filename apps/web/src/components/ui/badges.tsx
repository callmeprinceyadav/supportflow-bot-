import type { DocumentStatus, TicketPriority, TicketStatus } from "@supportflow/shared";
import { cn, label } from "@/lib/utils";

const base = "inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset whitespace-nowrap";
const STATUS: Record<TicketStatus, string> = {
  OPEN: "bg-blue-50 text-blue-800 ring-blue-200",
  IN_PROGRESS: "bg-violet-50 text-violet-800 ring-violet-200",
  WAITING_FOR_CUSTOMER: "bg-amber-50 text-amber-800 ring-amber-200",
  RESOLVED: "bg-green-50 text-green-800 ring-green-200",
  CLOSED: "bg-slate-100 text-slate-700 ring-slate-300",
};
const PRIORITY: Record<TicketPriority, string> = {
  LOW: "bg-slate-50 text-slate-700 ring-slate-200",
  MEDIUM: "bg-sky-50 text-sky-800 ring-sky-200",
  HIGH: "bg-orange-50 text-orange-800 ring-orange-200",
  URGENT: "bg-red-50 text-red-800 ring-red-200",
};
export const StatusBadge = ({ status }: { status: TicketStatus }) => <span className={cn(base, STATUS[status])}>{label(status)}</span>;
export const PriorityBadge = ({ priority }: { priority: TicketPriority }) => <span className={cn(base, PRIORITY[priority])}>{label(priority)}</span>;

const DOC: Record<DocumentStatus, { text: string; cls: string }> = {
  UPLOADED: { text: "Queued", cls: "bg-slate-100 text-slate-700 ring-slate-300" },
  PROCESSING: { text: "Processing", cls: "bg-violet-50 text-violet-800 ring-violet-200" },
  READY: { text: "Ready", cls: "bg-green-50 text-green-800 ring-green-200" },
  FAILED: { text: "Failed", cls: "bg-red-50 text-red-800 ring-red-200" },
};
export function DocStatusBadge({ status }: { status: DocumentStatus }) {
  const s = DOC[status];
  const busy = status === "UPLOADED" || status === "PROCESSING";
  return (
    <span className={cn(base, "gap-1.5", s.cls)}>
      {busy && <span aria-hidden className="size-2.5 animate-spin rounded-full border-2 border-current border-t-transparent" />}
      {s.text}
    </span>
  );
}
