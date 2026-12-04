import Link from "next/link";
import { redirect } from "next/navigation";
import { AuthLayout } from "@/components/auth-layout";
import { LoginForm } from "@/components/auth-forms";
import { getMe } from "@/lib/server-session";

export const metadata = { title: "Sign in · SupportFlow AI" };

export default async function LoginPage() {
  if (await getMe()) redirect("/app");
  return (
    <AuthLayout title="Sign in" subtitle="Support team? Sign in here. Customers: use your company's portal link."
      footer={<>New company? <Link href="/register" className="text-primary underline">Create a workspace</Link></>}>
      <LoginForm />
    </AuthLayout>
  );
}
