import { AuthLayout } from "@/components/auth-layout";
import { ResetForm } from "@/components/auth-forms";
import { Alert } from "@/components/ui/alert";

export const metadata = { title: "Choose a new password · SupportFlow AI" };

export default async function ResetPage({ searchParams }: { searchParams: Promise<{ token?: string }> }) {
  const { token } = await searchParams;
  return (
    <AuthLayout title="Choose a new password">
      {token ? <ResetForm token={token} /> : <Alert>This reset link is missing its token. Request a new one.</Alert>}
    </AuthLayout>
  );
}
