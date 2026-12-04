import { NewTicketForm } from "@/components/new-ticket-form";
import { PageHeader } from "@/components/page-header";
import { requireRole } from "@/lib/server-session";

export default async function NewTicketPage({ searchParams }: { searchParams: Promise<{ subject?: string; description?: string }> }) {
  const q = await searchParams;
  await requireRole("CUSTOMER", "/app/tickets"); // only customers open tickets
  return (<><PageHeader title="New request" description="Tell us what you need help with." /><NewTicketForm initialSubject={(q.subject ?? "").slice(0, 200)} initialDescription={(q.description ?? "").slice(0, 5000)} /></>);
}
