"use client";
import { useEffect, useRef, useState } from "react";
import { MAX_UPLOAD_BYTES } from "@supportflow/shared";
import { api, apiUpload, errorMessage } from "@/lib/api";
import type { KnowledgeDoc, KnowledgeList } from "@/lib/types";
import { useFetch } from "@/lib/use-fetch";
import { timeAgo } from "@/lib/utils";
import { Alert, Loading } from "@/components/ui/alert";
import { DocStatusBadge } from "@/components/ui/badges";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, Label, Select } from "@/components/ui/input";
import { PageHeader } from "@/components/page-header";

const formatSize = (b: number) => (b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);

/** Friendly pre-check so people don't wait for an upload the server will refuse. The server re-checks everything. */
function precheck(file: File | undefined): string | null {
  if (!file) return "Choose a PDF file first.";
  if (!/\.pdf$/i.test(file.name)) return "Only PDF files are supported.";
  if (file.size === 0) return "That file is empty.";
  if (file.size > MAX_UPLOAD_BYTES) return `That file is ${formatSize(file.size)}; the limit is ${MAX_UPLOAD_BYTES / 1024 / 1024} MB.`;
  return null;
}

export function KnowledgeView() {
  const [q, setQ] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const [status, setStatus] = useState("");
  const [category, setCategory] = useState("");
  const [page, setPage] = useState(1);
  useEffect(() => { const t = setTimeout(() => { setDebouncedQ(q); setPage(1); }, 300); return () => clearTimeout(t); }, [q]);

  const qs = new URLSearchParams({ page: String(page), pageSize: "20" });
  if (debouncedQ) qs.set("q", debouncedQ);
  if (status) qs.set("status", status);
  if (category) qs.set("category", category);
  const docs = useFetch<KnowledgeList>(`/knowledge/documents?${qs}`);
  const cats = useFetch<{ categories: string[] }>("/knowledge/categories");
  const [message, setMessage] = useState<{ tone: "danger" | "success"; text: string } | null>(null);

  // While anything is queued/processing, refresh every 2.5 s so status changes appear by themselves.
  const processing = docs.data?.items.some((d) => d.status === "UPLOADED" || d.status === "PROCESSING") ?? false;
  const reloadDocs = docs.reload;
  useEffect(() => {
    if (!processing) return;
    const t = setTimeout(() => void reloadDocs(), 2500);
    return () => clearTimeout(t);
  }, [processing, docs.data, reloadDocs]);

  async function refresh() { await Promise.all([docs.reload(), cats.reload()]); }
  async function run(label: string, fn: () => Promise<unknown>) {
    setMessage(null);
    try { await fn(); await refresh(); if (label) setMessage({ tone: "success", text: label }); } catch (e) { setMessage({ tone: "danger", text: errorMessage(e) }); await refresh(); }
  }

  return (
    <>
      <PageHeader title="Knowledge base" description="The AI assistant answers customers using only these documents, and cites them. Each organisation only ever sees its own." />
      {message && <Alert tone={message.tone} className="mb-4">{message.text}</Alert>}
      <UploadCard categories={cats.data?.categories ?? []} onUploaded={async (text) => { setMessage({ tone: "success", text }); await refresh(); }} onError={(text) => setMessage({ tone: "danger", text })} />

      <div className="mt-6 mb-3 grid gap-3 sm:grid-cols-[1fr_auto_auto]">
        <Input type="search" aria-label="Search documents" placeholder="Search titles and document text…" value={q} onChange={(e) => setQ(e.target.value)} />
        <Select aria-label="Filter by status" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
          <option value="">All statuses</option><option value="READY">Ready</option><option value="UPLOADED">Queued</option><option value="PROCESSING">Processing</option><option value="FAILED">Failed</option>
        </Select>
        <Select aria-label="Filter by category" value={category} onChange={(e) => { setCategory(e.target.value); setPage(1); }}>
          <option value="">All categories</option>{(cats.data?.categories ?? []).map((c) => <option key={c} value={c}>{c}</option>)}
        </Select>
      </div>

      {docs.loading && !docs.data ? <Loading /> : docs.error ? <Alert>{docs.error}</Alert> : !docs.data || docs.data.items.length === 0 ? (
        <div className="rounded-lg border border-dashed border-input p-10 text-center">
          <p className="font-medium">{q || status || category ? "No documents match these filters" : "No documents yet"}</p>
          {!(q || status || category) && <p className="mt-1 text-sm text-muted-foreground">Upload your FAQs, policies or manuals as PDFs.</p>}
        </div>
      ) : (
        <ul className="space-y-3" aria-label="Documents">
          {docs.data.items.map((d) => <DocRow key={d.id} doc={d} categories={cats.data?.categories ?? []} run={run} />)}
          <li className="flex items-center justify-between pt-1 text-sm text-muted-foreground">
            <span>{docs.data.total} document{docs.data.total === 1 ? "" : "s"}</span>
            <span className="flex items-center gap-2">
              <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button>
              <span aria-live="polite">Page {page} of {Math.max(1, Math.ceil(docs.data.total / docs.data.pageSize))}</span>
              <Button variant="outline" size="sm" disabled={page * docs.data.pageSize >= docs.data.total} onClick={() => setPage(page + 1)}>Next</Button>
            </span>
          </li>
        </ul>
      )}
    </>
  );
}

function UploadCard({ categories, onUploaded, onError }: { categories: string[]; onUploaded: (msg: string) => Promise<void>; onError: (msg: string) => void }) {
  const [busy, setBusy] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const bad = precheck(form.get("file") as File | undefined);
    if (bad) return onError(bad);
    setBusy(true);
    try {
      const res = await apiUpload<KnowledgeDoc>("/knowledge/documents", form);
      formRef.current?.reset();
      await onUploaded(`Uploaded “${res.title}”. It is being processed in the background.`);
    } catch (err) { onError(errorMessage(err)); } finally { setBusy(false); }
  }
  return (
    <Card>
      <CardHeader><CardTitle>Upload a document</CardTitle></CardHeader>
      <CardContent>
        <form ref={formRef} onSubmit={submit} className="grid gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2"><Label htmlFor="file">PDF file <span className="font-normal text-muted-foreground">(up to {MAX_UPLOAD_BYTES / 1024 / 1024} MB, text-based)</span></Label>
            <Input id="file" name="file" type="file" accept="application/pdf,.pdf" required className="h-auto py-2" /></div>
          <div><Label htmlFor="kb-title">Title <span className="font-normal text-muted-foreground">(optional)</span></Label><Input id="kb-title" name="title" maxLength={200} placeholder="Defaults to the file name" /></div>
          <div><Label htmlFor="kb-category">Category <span className="font-normal text-muted-foreground">(optional)</span></Label>
            <Input id="kb-category" name="category" list="kb-cats" maxLength={50} placeholder="e.g. Billing" /><datalist id="kb-cats">{categories.map((c) => <option key={c} value={c} />)}</datalist></div>
          <div className="sm:col-span-2"><Button type="submit" disabled={busy}>{busy ? "Uploading…" : "Upload"}</Button></div>
        </form>
      </CardContent>
    </Card>
  );
}

function DocRow({ doc: d, categories, run }: { doc: KnowledgeDoc; categories: string[]; run: (label: string, fn: () => Promise<unknown>) => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const replaceInput = useRef<HTMLInputElement>(null);
  const busy = d.status === "UPLOADED" || d.status === "PROCESSING";
  const fake = d.embeddingModel?.startsWith("fake:");

  function onReplace(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    const bad = precheck(file);
    if (bad || !file) return void run("", async () => { throw new Error(bad ?? "No file"); });
    const form = new FormData();
    form.append("file", file);
    void run(`Replacing “${d.title}”. The old text stays searchable until the new version is ready.`, () => apiUpload(`/knowledge/documents/${d.id}/replace`, form));
  }

  return (
    <li className="rounded-lg border border-border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="truncate font-medium">{d.title}</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {d.originalFilename} · {formatSize(d.sizeBytes)}{d.pageCount ? ` · ${d.pageCount} page${d.pageCount === 1 ? "" : "s"}` : ""}
            {d.status === "READY" || d.chunkCount > 0 ? ` · ${d.chunkCount} searchable section${d.chunkCount === 1 ? "" : "s"}` : ""}
            {d.version > 1 ? ` · version ${d.version}` : ""} · {d.status === "READY" && d.processedAt ? `indexed ${timeAgo(d.processedAt)}` : `uploaded ${timeAgo(d.createdAt)}`} by {d.uploadedBy}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {d.category && <span className="rounded-full bg-muted px-2 py-0.5 text-xs">{d.category}</span>}
          <DocStatusBadge status={d.status} />
        </div>
      </div>
      {d.status === "FAILED" && d.errorMessage && <Alert className="mt-3">{d.errorMessage}</Alert>}
      {d.status === "FAILED" && d.chunkCount > 0 && <p className="mt-2 text-xs text-muted-foreground">The previous version of this document is still searchable.</p>}
      {fake && <p className="mt-2 text-xs text-warning">Indexed with offline test embeddings (no Gemini key configured): search only matches shared words, not meaning.</p>}

      {editing ? (
        <form className="mt-3 grid gap-3 sm:grid-cols-[1fr_1fr_auto]" onSubmit={(e) => { e.preventDefault(); const f = new FormData(e.currentTarget); const category = String(f.get("category")).trim(); setEditing(false); void run("Saved.", () => api(`/knowledge/documents/${d.id}`, { method: "PATCH", body: { title: String(f.get("title")).trim(), category: category || null } })); }}>
          <div><Label htmlFor={`t-${d.id}`}>Title</Label><Input id={`t-${d.id}`} name="title" defaultValue={d.title} required maxLength={200} /></div>
          <div><Label htmlFor={`c-${d.id}`}>Category</Label><Input id={`c-${d.id}`} name="category" defaultValue={d.category ?? ""} list="kb-cats-edit" maxLength={50} /><datalist id="kb-cats-edit">{categories.map((c) => <option key={c} value={c} />)}</datalist></div>
          <div className="flex items-end gap-2"><Button type="submit" size="sm">Save</Button><Button type="button" variant="ghost" size="sm" onClick={() => setEditing(false)}>Cancel</Button></div>
        </form>
      ) : (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => setEditing(true)}>Edit</Button>
          <Button variant="outline" size="sm" onClick={() => replaceInput.current?.click()}>Replace file</Button>
          <input ref={replaceInput} type="file" accept="application/pdf,.pdf" className="sr-only" aria-label={`Replacement file for ${d.title}`} tabIndex={-1} onChange={onReplace} />
          {(d.status === "FAILED" || d.status === "READY") && <Button variant="outline" size="sm" onClick={() => void run("Reprocessing started.", () => api(`/knowledge/documents/${d.id}/reprocess`, { method: "POST", body: {} }))}>{d.status === "FAILED" ? "Retry processing" : "Reprocess"}</Button>}
          <Button variant="outline" size="sm" onClick={() => { if (confirm(`Delete “${d.title}”? Its text will no longer be searchable. This cannot be undone.`)) void run(`Deleted “${d.title}”.`, () => api(`/knowledge/documents/${d.id}`, { method: "DELETE" })); }}>Delete</Button>
          {busy && <span className="self-center text-xs text-muted-foreground">Working on it…</span>}
        </div>
      )}
    </li>
  );
}
