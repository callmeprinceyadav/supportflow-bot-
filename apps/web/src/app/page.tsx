import Link from "next/link";
import { redirect } from "next/navigation";
import { buttonVariants } from "@/components/ui/button";
import { getMe } from "@/lib/server-session";

export const dynamic = "force-dynamic";

export default async function Home() {
  if (await getMe()) redirect("/app");
  return (
    <main className="mx-auto flex min-h-screen max-w-3xl flex-col justify-center px-4 py-16">
      <p className="text-sm font-semibold tracking-tight text-primary">SupportFlow AI</p>
      <h1 className="mt-3 text-4xl font-semibold tracking-tight">Customer support your whole team can run.</h1>
      <p className="mt-4 max-w-xl text-lg text-muted-foreground">
        Each company gets a private workspace: customers raise requests, agents work them through a clear workflow,
        and administrators see what is happening. An AI assistant answers customers from your own documentation, with sources, and
        hands over to a person when it cannot.
      </p>
      <div className="mt-8 flex flex-wrap gap-3">
        <Link href="/register" className={buttonVariants({ size: "lg" })}>Create a workspace</Link>
        <Link href="/login" className={buttonVariants({ size: "lg", variant: "outline" })}>Sign in</Link>
      </div>
      <p className="mt-10 text-sm text-muted-foreground">Customers: open the support link your company gave you (it looks like <code className="rounded bg-muted px-1">/portal/your-company</code>).</p>
    </main>
  );
}
