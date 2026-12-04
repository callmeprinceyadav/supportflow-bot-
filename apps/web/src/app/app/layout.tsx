import { redirect } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { getMe } from "@/lib/server-session";

// The session is checked on the SERVER before any page renders: no flash of protected content.
// (Real authorisation still happens in the API on every request; this is only navigation.)
export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const me = await getMe();
  if (!me) redirect("/login");
  if (!me.role) {
    return (
      <main className="mx-auto max-w-md px-4 py-20 text-center">
        <h1 className="text-xl font-semibold">No active workspace</h1>
        <p className="mt-2 text-muted-foreground">Your account is not a member of any organisation right now. Ask an administrator to invite you.</p>
      </main>
    );
  }
  return <AppShell me={me}>{children}</AppShell>;
}
