import { notFound, redirect } from "next/navigation";
import { AuthLayout } from "@/components/auth-layout";
import { PortalAuth } from "@/components/auth-forms";
import { getMe, getPublicOrg } from "@/lib/server-session";

export default async function PortalPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const org = await getPublicOrg(slug);
  if (!org) notFound();
  if (await getMe()) redirect("/app");
  return (
    <AuthLayout title={`${org.name} support`} subtitle="Sign in to view your requests, or create an account to contact us.">
      <PortalAuth orgSlug={org.slug} orgName={org.name} />
    </AuthLayout>
  );
}
