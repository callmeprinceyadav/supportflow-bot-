import { TeamView } from "@/components/team-view";
import { requireRole } from "@/lib/server-session";

export default async function TeamPage() {
  const me = await requireRole("ADMIN");
  return <TeamView me={me} />;
}
