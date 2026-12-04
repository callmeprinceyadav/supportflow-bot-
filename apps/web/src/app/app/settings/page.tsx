import { SettingsView } from "@/components/settings-view";
import { requireRole } from "@/lib/server-session";

export default async function SettingsPage() {
  await requireRole("ADMIN");
  return <SettingsView />;
}
