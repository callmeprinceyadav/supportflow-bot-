"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { api, errorMessage } from "@/lib/api";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/input";

/** Shared submit handling: busy flag + readable error, redirect on success. */
function useForm(onSubmit: (data: FormData) => Promise<void>) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onSubmit(new FormData(e.currentTarget));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return { error, busy, submit };
}
const str = (d: FormData, k: string) => String(d.get(k) ?? "");

function Field({ id, label, hint, ...props }: { id: string; label: string; hint?: string } & React.ComponentProps<"input">) {
  return (
    <div>
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} name={id} aria-describedby={hint ? `${id}-hint` : undefined} {...props} />
      {hint && <p id={`${id}-hint`} className="mt-1 text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

function useEnterApp() {
  const router = useRouter();
  return () => { router.replace("/app"); router.refresh(); };
}

export function LoginForm({ orgSlug }: { orgSlug?: string }) {
  const enter = useEnterApp();
  const { error, busy, submit } = useForm(async (d) => {
    await api("/auth/login", { method: "POST", body: { email: str(d, "email"), password: str(d, "password"), ...(orgSlug ? { organisationSlug: orgSlug } : {}) } });
    enter();
  });
  return (
    <form onSubmit={submit} className="space-y-4">
      {error && <Alert>{error}</Alert>}
      <Field id="email" label="Email" type="email" autoComplete="email" required />
      <Field id="password" label="Password" type="password" autoComplete="current-password" required />
      <Button type="submit" className="w-full" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</Button>
      <p className="text-center text-sm"><Link href="/forgot-password" className="text-primary underline">Forgot your password?</Link></p>
    </form>
  );
}

export function RegisterOrgForm() {
  const enter = useEnterApp();
  const { error, busy, submit } = useForm(async (d) => {
    await api("/auth/register-organisation", { method: "POST", body: { organisationName: str(d, "organisationName"), name: str(d, "name"), email: str(d, "email"), password: str(d, "password") } });
    enter();
  });
  return (
    <form onSubmit={submit} className="space-y-4">
      {error && <Alert>{error}</Alert>}
      <Field id="organisationName" label="Company name" required minLength={2} maxLength={100} />
      <Field id="name" label="Your name" autoComplete="name" required maxLength={100} />
      <Field id="email" label="Work email" type="email" autoComplete="email" required />
      <Field id="password" label="Password" type="password" autoComplete="new-password" required minLength={10} maxLength={128} hint="At least 10 characters." />
      <Button type="submit" className="w-full" disabled={busy}>{busy ? "Creating…" : "Create workspace"}</Button>
    </form>
  );
}

export function CustomerRegisterForm({ orgSlug }: { orgSlug: string }) {
  const enter = useEnterApp();
  const { error, busy, submit } = useForm(async (d) => {
    await api("/auth/register-customer", { method: "POST", body: { organisationSlug: orgSlug, name: str(d, "name"), email: str(d, "email"), password: str(d, "password") } });
    enter();
  });
  return (
    <form onSubmit={submit} className="space-y-4">
      {error && <Alert>{error}</Alert>}
      <Field id="name" label="Your name" autoComplete="name" required maxLength={100} />
      <Field id="email" label="Email" type="email" autoComplete="email" required />
      <Field id="password" label="Password" type="password" autoComplete="new-password" required minLength={10} maxLength={128} hint="At least 10 characters." />
      <Button type="submit" className="w-full" disabled={busy}>{busy ? "Creating…" : "Create account"}</Button>
    </form>
  );
}

export function ForgotForm() {
  const [devToken, setDevToken] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const { error, busy, submit } = useForm(async (d) => {
    const res = await api<{ devToken?: string }>("/auth/password-reset/request", { method: "POST", body: { email: str(d, "email") } });
    setDevToken(res.devToken ?? null);
    setSent(true);
  });
  if (sent) {
    return (
      <div className="space-y-3">
        <Alert tone="success">If that email has an account, a reset link is on its way. If nothing arrives within a few minutes, check your spam folder or ask your administrator.</Alert>
        {devToken && (
          <Alert tone="warning">
            Development mode (tokens are shown on screen):{" "}
            <Link className="font-medium underline" href={`/reset-password?token=${encodeURIComponent(devToken)}`}>open your reset link</Link>.
          </Alert>
        )}
      </div>
    );
  }
  return (
    <form onSubmit={submit} className="space-y-4">
      {error && <Alert>{error}</Alert>}
      <Field id="email" label="Email" type="email" autoComplete="email" required />
      <Button type="submit" className="w-full" disabled={busy}>{busy ? "Sending…" : "Send reset link"}</Button>
    </form>
  );
}

export function ResetForm({ token }: { token: string }) {
  const [done, setDone] = useState(false);
  const { error, busy, submit } = useForm(async (d) => {
    await api("/auth/password-reset/confirm", { method: "POST", body: { token, password: str(d, "password") } });
    setDone(true);
  });
  if (done) return <Alert tone="success">Password updated. <Link className="font-medium underline" href="/login">Sign in</Link> with your new password.</Alert>;
  return (
    <form onSubmit={submit} className="space-y-4">
      {error && <Alert>{error}</Alert>}
      <Field id="password" label="New password" type="password" autoComplete="new-password" required minLength={10} maxLength={128} hint="At least 10 characters. You will be signed out everywhere." />
      <Button type="submit" className="w-full" disabled={busy}>{busy ? "Saving…" : "Set new password"}</Button>
    </form>
  );
}

export function AcceptInvitationForm({ token }: { token: string }) {
  const enter = useEnterApp();
  const { error, busy, submit } = useForm(async (d) => {
    const name = str(d, "name"), password = str(d, "password");
    await api("/auth/accept-invitation", { method: "POST", body: { token, ...(name ? { name } : {}), ...(password ? { password } : {}) } });
    enter();
  });
  return (
    <form onSubmit={submit} className="space-y-4">
      {error && <Alert>{error} {error.includes("Log in") && <Link className="font-medium underline" href="/login">Sign in</Link>}</Alert>}
      <p className="text-sm text-muted-foreground">New here? Choose a name and password. Already have an account with the invited email? Sign in first, then reopen this link and just press Accept.</p>
      <Field id="name" label="Your name" autoComplete="name" maxLength={100} />
      <Field id="password" label="Password" type="password" autoComplete="new-password" minLength={10} maxLength={128} hint="At least 10 characters." />
      <Button type="submit" className="w-full" disabled={busy}>{busy ? "Joining…" : "Accept invitation"}</Button>
    </form>
  );
}

export function PortalAuth({ orgSlug, orgName }: { orgSlug: string; orgName: string }) {
  const [mode, setMode] = useState<"login" | "register">("login");
  return (
    <div>
      <div role="tablist" aria-label="Account" className="mb-5 grid grid-cols-2 rounded-md bg-muted p-1 text-sm">
        {(["login", "register"] as const).map((m) => (
          <button key={m} role="tab" aria-selected={mode === m} onClick={() => setMode(m)}
            className={`h-9 cursor-pointer rounded ${mode === m ? "bg-card font-medium shadow-sm" : "text-muted-foreground"}`}>
            {m === "login" ? "Sign in" : "Create account"}
          </button>
        ))}
      </div>
      <p className="sr-only">Customer access for {orgName}</p>
      {mode === "login" ? <LoginForm orgSlug={orgSlug} /> : <CustomerRegisterForm orgSlug={orgSlug} />}
    </div>
  );
}
