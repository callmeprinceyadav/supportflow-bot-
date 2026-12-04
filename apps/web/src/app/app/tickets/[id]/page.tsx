import { TicketDetailView } from "@/components/ticket-detail";
import { getMe } from "@/lib/server-session";

export default async function TicketPage() {
  const me = (await getMe())!;
  return <TicketDetailView me={me} />;
}
