import { Suspense } from "react";
import { Loading } from "@/components/ui/alert";
import { TicketsView } from "@/components/tickets-view";
import { getMe } from "@/lib/server-session";

export default async function TicketsPage() {
  const me = (await getMe())!; // layout already guaranteed a session
  return <Suspense fallback={<Loading />}><TicketsView me={me} /></Suspense>;
}
