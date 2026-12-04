import { AuthLayout } from "@/components/auth-layout";
import { AcceptInvitationForm } from "@/components/auth-forms";
import { Alert } from "@/components/ui/alert";

export const metadata = { title: "Join your team · SupportFlow AI" };

export default async function AcceptPage({ searchParams }: { searchParams: Promise<{ token?: string }> }) {
  const { token } = await searchParams;
  return (
    <AuthLayout title="You have been invited">
      {token ? <AcceptInvitationForm token={token} /> : <Alert>This invitation link is missing its token.</Alert>}
    </AuthLayout>
  );
}
