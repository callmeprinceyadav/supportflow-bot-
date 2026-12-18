import { GapsView } from "@/components/gaps-view";
import { requireRole } from "@/lib/server-session";

export default async function GapsPage() {
  await requireRole("ADMIN");
  return <GapsView />;
}
