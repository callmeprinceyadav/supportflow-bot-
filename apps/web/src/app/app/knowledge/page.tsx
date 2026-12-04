import { KnowledgeView } from "@/components/knowledge-view";
import { requireRole } from "@/lib/server-session";

export default async function KnowledgePage() {
  await requireRole("ADMIN");
  return <KnowledgeView />;
}
