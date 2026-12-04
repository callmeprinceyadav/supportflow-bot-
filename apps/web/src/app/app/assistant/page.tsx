import { AssistantChat } from "@/components/assistant-chat";
import { requireRole } from "@/lib/server-session";

export default async function AssistantPage() {
  const me = await requireRole("CUSTOMER");
  const orgName = me.memberships.find((m) => m.organisation.id === me.activeOrganisationId)?.organisation.name ?? "our";
  return <AssistantChat orgName={orgName} />;
}
