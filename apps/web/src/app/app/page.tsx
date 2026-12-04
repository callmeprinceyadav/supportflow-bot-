import { redirect } from "next/navigation";
import { AdminDashboardView, AgentDashboardView } from "@/components/dashboards";
import { getMe } from "@/lib/server-session";

export default async function AppHome() {
  const me = await getMe();
  if (me?.role === "CUSTOMER") redirect("/app/assistant");
  return me?.role === "ADMIN" ? <AdminDashboardView /> : <AgentDashboardView />;
}
