import { AnalyticsView } from "@/components/analytics-view";
import { requireRole } from "@/lib/server-session";

export default async function AnalyticsPage() {
  await requireRole("ADMIN");
  return <AnalyticsView />;
}
