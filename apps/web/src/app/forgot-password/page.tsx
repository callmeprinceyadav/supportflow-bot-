import { AuthLayout } from "@/components/auth-layout";
import { ForgotForm } from "@/components/auth-forms";

export const metadata = { title: "Reset password · SupportFlow AI" };

export default function ForgotPage() {
  return <AuthLayout title="Reset your password" subtitle="Enter your email and we will prepare a reset link."><ForgotForm /></AuthLayout>;
}
