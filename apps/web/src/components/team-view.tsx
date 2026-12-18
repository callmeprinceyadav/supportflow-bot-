"use client";
import { useState } from "react";
import { api, errorMessage } from "@/lib/api";
import type { Invitation, Me, Member, Role } from "@/lib/types";
import { useFetch } from "@/lib/use-fetch";
import { label, timeAgo } from "@/lib/utils";
import { Alert, Loading } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, Label, Select } from "@/components/ui/input";
import { PageHeader } from "@/components/page-header";

export function TeamView({ me }: { me: Me }) {
  const members = useFetch<{ members: Member[] }>("/org/members");
  const invites = useFetch<{ invitations: Invitation[] }>("/org/invitations");
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [emailedTo, setEmailedTo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function run(fn: () => Promise<unknown>) {
    setError(null);
    try { await fn(); await Promise.all([members.reload(), invites.reload()]); } catch (e) { setError(errorMessage(e)); await members.reload(); }
  }
  async function invite(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const d = new FormData(form);
    setBusy(true); setError(null); setLink(null); setEmailedTo(null);
    try {
      const to = String(d.get("email"));
      const res = await api<{ emailed: boolean; devToken?: string }>("/org/invitations", { method: "POST", body: { email: to, role: String(d.get("role")) } });
      if (res.emailed) setEmailedTo(to);
      else if (res.devToken) setLink(`${window.location.origin}/accept-invitation?token=${encodeURIComponent(res.devToken)}`);
      form.reset();
      await invites.reload();
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }

  if (members.loading && !members.data) return <Loading />;
  if (members.error) return <Alert>{members.error}</Alert>;
  const staff = (members.data?.members ?? []).filter((m) => m.role !== "CUSTOMER");
  const customers = (members.data?.members ?? []).filter((m) => m.role === "CUSTOMER");

  return (
    <>
      <PageHeader title="Team" description="Invite support staff and manage who can do what." />
      {error && <Alert className="mb-4">{error}</Alert>}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0 space-y-5">
          <Card>
            <CardHeader><CardTitle>Staff ({staff.length})</CardTitle></CardHeader>
            <CardContent className="p-0">
              <ul className="divide-y divide-border">
                {staff.map((m) => (
                  <li key={m.userId} className="flex flex-wrap items-center gap-3 px-5 py-3">
                    <div className="min-w-0 flex-1"><p className="truncate text-sm font-medium">{m.name}{m.userId === me.user.id && <span className="ml-2 text-xs text-muted-foreground">(you)</span>}</p><p className="truncate text-xs text-muted-foreground">{m.email}</p></div>
                    <Select aria-label={`Role for ${m.name}`} className="h-8 w-32 text-xs" value={m.role} onChange={(e) => run(() => api(`/org/members/${m.userId}`, { method: "PATCH", body: { role: e.target.value } }))}>
                      {(["ADMIN", "AGENT", "CUSTOMER"] as Role[]).map((r) => <option key={r} value={r}>{label(r)}</option>)}
                    </Select>
                    <Button variant="outline" size="sm" onClick={() => { if (confirm(`Remove ${m.name} from this workspace?`)) void run(() => api(`/org/members/${m.userId}`, { method: "DELETE" })); }}>Remove</Button>
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle>Customers ({customers.length})</CardTitle></CardHeader>
            <CardContent className="p-0">
              {customers.length === 0 ? <p className="p-5 text-sm text-muted-foreground">No customers yet. Share your portal link (see Settings).</p> : (
                <ul className="divide-y divide-border">{customers.map((m) => <li key={m.userId} className="flex justify-between gap-3 px-5 py-2 text-sm"><span className="truncate">{m.name} <span className="text-muted-foreground">· {m.email}</span></span><span className="shrink-0 text-xs text-muted-foreground">joined {timeAgo(m.joinedAt)}</span></li>)}</ul>
              )}
            </CardContent>
          </Card>
        </div>

        <div className="min-w-0 space-y-5">
          <Card>
            <CardHeader><CardTitle>Invite a team member</CardTitle></CardHeader>
            <CardContent>
              <form onSubmit={invite} className="space-y-3">
                <div><Label htmlFor="inv-email">Email</Label><Input id="inv-email" name="email" type="email" required /></div>
                <div><Label htmlFor="inv-role">Role</Label><Select id="inv-role" name="role" defaultValue="AGENT"><option value="AGENT">Agent</option><option value="ADMIN">Administrator</option></Select></div>
                <Button type="submit" disabled={busy} className="w-full">{busy ? "Creating…" : "Create invitation"}</Button>
              </form>
              {emailedTo && <Alert tone="success" className="mt-3 break-words">Invitation emailed to {emailedTo}. The link works once and expires in 7 days.</Alert>}
              {link && (
                <Alert tone="warning" className="mt-3 break-all">
                  We couldn’t email this invitation (email isn’t set up, or sending failed), so share this one-time link yourself (valid 7 days):
                  <input readOnly aria-label="Invitation link" value={link} onFocus={(e) => e.currentTarget.select()} className="mt-2 w-full rounded border border-input bg-card px-2 py-1 text-xs text-foreground" />
                </Alert>
              )}
            </CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle>Pending invitations</CardTitle></CardHeader>
            <CardContent className="p-0">
              {(invites.data?.invitations ?? []).length === 0 ? <p className="p-5 text-sm text-muted-foreground">None.</p> : (
                <ul className="divide-y divide-border">{invites.data!.invitations.map((i) => (
                  <li key={i.id} className="flex items-center justify-between gap-2 px-5 py-2 text-sm">
                    <span className="min-w-0"><span className="block truncate">{i.email}</span><span className="text-xs text-muted-foreground">{label(i.role)} · sent {timeAgo(i.createdAt)}</span></span>
                    <Button variant="ghost" size="sm" onClick={() => run(() => api(`/org/invitations/${i.id}`, { method: "DELETE" }))}>Revoke</Button>
                  </li>
                ))}</ul>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    </>
  );
}
