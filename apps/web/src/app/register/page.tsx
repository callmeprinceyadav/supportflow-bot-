import Link from "next/link";
import { redirect } from "next/navigation";
import { AuthLayout } from "@/components/auth-layout";
import { RegisterOrgForm } from "@/components/auth-forms";
import { getMe } from "@/lib/server-session";

export const metadata = { title: "Create workspace · SupportFlow AI" };

export default async function RegisterPage() {
  if (await getMe()) redirect("/app");
  return (
    <AuthLayout title="Create your workspace" subtitle="You become the administrator. Invite your support team afterwards."
      footer={<>Already have an account? <Link href="/login" className="text-primary underline">Sign in</Link></>}>
      <RegisterOrgForm />
    </AuthLayout>
  );
}
