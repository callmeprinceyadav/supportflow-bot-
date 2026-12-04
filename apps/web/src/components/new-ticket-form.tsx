"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { api, errorMessage } from "@/lib/api";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input, Label, Textarea } from "@/components/ui/input";

const SUGGESTIONS = ["Billing", "Account", "Technical issue", "Feature request", "Other"];

export function NewTicketForm({ initialSubject = "", initialDescription = "" }: { initialSubject?: string; initialDescription?: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const d = new FormData(e.currentTarget);
    setBusy(true); setError(null);
    try {
      const category = String(d.get("category") ?? "").trim();
      const res = await api<{ id: string }>("/tickets", { method: "POST", body: { subject: String(d.get("subject")), description: String(d.get("description")), ...(category ? { category } : {}) } });
      router.push(`/app/tickets/${res.id}`);
      router.refresh();
    } catch (err) { setError(errorMessage(err)); setBusy(false); }
  }

  return (
    <Card className="max-w-2xl">
      <CardContent>
        <form onSubmit={submit} className="space-y-4">
          {error && <Alert>{error}</Alert>}
          <div><Label htmlFor="subject">Subject</Label><Input id="subject" name="subject" required minLength={3} maxLength={200} defaultValue={initialSubject} placeholder="Briefly, what is the problem?" /></div>
          <div>
            <Label htmlFor="category">Category <span className="font-normal text-muted-foreground">(optional)</span></Label>
            <Input id="category" name="category" list="categories" maxLength={50} />
            <datalist id="categories">{SUGGESTIONS.map((s) => <option key={s} value={s} />)}</datalist>
          </div>
          <div><Label htmlFor="description">Details</Label><Textarea id="description" name="description" required maxLength={5000} rows={7} defaultValue={initialDescription} placeholder="What happened, what you expected, and any error messages." /></div>
          <Button type="submit" disabled={busy}>{busy ? "Sending…" : "Send request"}</Button>
        </form>
      </CardContent>
    </Card>
  );
}
