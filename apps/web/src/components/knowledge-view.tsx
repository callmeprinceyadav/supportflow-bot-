"use client";
import { useEffect, useRef, useState } from "react";
import { MAX_FAQ_ITEMS, MAX_UPLOAD_BYTES, UPLOAD_ACCEPT, type DocumentSource, type FaqItem } from "@supportflow/shared";
import { api, apiUpload, errorMessage } from "@/lib/api";
import type { KnowledgeDoc, KnowledgeList } from "@/lib/types";
import { useFetch } from "@/lib/use-fetch";
import { cn, timeAgo } from "@/lib/utils";
import { Alert, Loading } from "@/components/ui/alert";
import { DocStatusBadge } from "@/components/ui/badges";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, Label, Select, Textarea } from "@/components/ui/input";
import { parseFaqText } from "@/lib/faq-text";
import { PageHeader } from "@/components/page-header";

const formatSize = (b: number) => (b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);

/** Friendly pre-check so people don't wait for an upload the server will refuse. The server re-checks everything. */
function precheck(file: File | undefined): string | null {
  if (!file) return "Choose a file first.";
  if (/\.doc$/i.test(file.name)) return "Old .doc files are not supported. Save the file as .docx and upload it again.";
  if (!/\.(pdf|docx|txt|md)$/i.test(file.name)) return "Supported files are PDF, Word (.docx) and text (.txt or .md).";
  if (file.size === 0) return "That file is empty.";
  if (file.size > MAX_UPLOAD_BYTES) return `That file is ${formatSize(file.size)}; the limit is ${MAX_UPLOAD_BYTES / 1024 / 1024} MB.`;
  return null;
}

const SOURCE_LABEL: Record<DocumentSource, string> = { PDF: "PDF", DOCX: "Word", TEXT: "Text", FAQ: "FAQ", WEB: "Web page" };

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
      <AddCard categories={cats.data?.categories ?? []} onUploaded={async (text) => { setMessage({ tone: "success", text }); await refresh(); }} onError={(text) => setMessage({ tone: "danger", text })} />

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
          {!(q || status || category) && <p className="mt-1 text-sm text-muted-foreground">Add your policies and manuals (PDF, Word, text), pages from your website, or write your most common questions as a FAQ.</p>}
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

type AddTab = "file" | "web" | "faq";
const TAB_LABEL: Record<AddTab, string> = { file: "Upload a file", web: "Add a web page", faq: "Write a FAQ" };

function AddCard({ categories, onUploaded, onError }: { categories: string[]; onUploaded: (msg: string) => Promise<void>; onError: (msg: string) => void }) {
  const [tab, setTab] = useState<AddTab>("file");
  return (
    <Card>
      <CardHeader>
        <CardTitle>Add to the knowledge base</CardTitle>
        <div role="group" aria-label="What to add" className="mt-3 inline-flex flex-wrap rounded-md border border-border bg-card p-0.5">
          {(Object.keys(TAB_LABEL) as AddTab[]).map((t) => (
            <button key={t} type="button" aria-pressed={tab === t} onClick={() => setTab(t)}
              className={cn("rounded px-3 py-1.5 text-sm", tab === t ? "bg-muted font-medium" : "text-muted-foreground hover:text-foreground")}>{TAB_LABEL[t]}</button>
          ))}
        </div>
      </CardHeader>
      <CardContent>
        {tab === "file" ? <UploadForm categories={categories} onUploaded={onUploaded} onError={onError} />
          : tab === "web" ? <WebForm categories={categories} onUploaded={onUploaded} onError={onError} />
          : <FaqForm categories={categories} onUploaded={onUploaded} onError={onError} />}
      </CardContent>
    </Card>
  );
}

interface FormProps { categories: string[]; onUploaded: (msg: string) => Promise<void>; onError: (msg: string) => void }

function Optional({ children }: { children: React.ReactNode }) { return <span className="font-normal text-muted-foreground">{children}</span>; }
function CategoryField({ id, categories }: { id: string; categories: string[] }) {
  return (
    <div><Label htmlFor={id}>Category <Optional>(optional)</Optional></Label>
      <Input id={id} name="category" list={`${id}-list`} maxLength={50} placeholder="e.g. Billing" /><datalist id={`${id}-list`}>{categories.map((c) => <option key={c} value={c} />)}</datalist></div>
  );
}

function UploadForm({ categories, onUploaded, onError }: FormProps) {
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
    <form ref={formRef} onSubmit={submit} className="grid gap-4 sm:grid-cols-2">
      <div className="sm:col-span-2"><Label htmlFor="file">File <Optional>(PDF, Word .docx, or text .txt/.md · up to {MAX_UPLOAD_BYTES / 1024 / 1024} MB · PDFs must contain text, scans are not read)</Optional></Label>
        <Input id="file" name="file" type="file" accept={UPLOAD_ACCEPT} required className="h-auto py-2" /></div>
      <div><Label htmlFor="kb-title">Title <Optional>(optional)</Optional></Label><Input id="kb-title" name="title" maxLength={200} placeholder="Defaults to the file name" /></div>
      <CategoryField id="kb-category" categories={categories} />
      <div className="sm:col-span-2"><Button type="submit" disabled={busy}>{busy ? "Uploading…" : "Upload"}</Button></div>
    </form>
  );
}

function WebForm({ categories, onUploaded, onError }: FormProps) {
  const [busy, setBusy] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const url = String(f.get("url") ?? "").trim(), title = String(f.get("title") ?? "").trim(), category = String(f.get("category") ?? "").trim();
    setBusy(true);
    try {
      const res = await api<KnowledgeDoc>("/knowledge/web", { method: "POST", body: { url, ...(title ? { title } : {}), ...(category ? { category } : {}) } });
      formRef.current?.reset();
      await onUploaded(`Added “${res.title}”. The page is being read in the background.`);
    } catch (err) { onError(errorMessage(err)); } finally { setBusy(false); }
  }
  return (
    <form ref={formRef} onSubmit={submit} className="grid gap-4 sm:grid-cols-2">
      <div className="sm:col-span-2"><Label htmlFor="web-url">Page address</Label>
        <Input id="web-url" name="url" type="url" inputMode="url" required maxLength={2000} placeholder="https://www.example.com/help/shipping" />
        <p className="mt-1.5 text-xs text-muted-foreground">One public page per address (a help article, a policy page). It is read once now and again whenever you press <em>Refresh</em>. Pages that need a login, or that only show their text after JavaScript runs, cannot be read.</p></div>
      <div><Label htmlFor="web-title">Title <Optional>(optional)</Optional></Label><Input id="web-title" name="title" maxLength={200} placeholder="Defaults to the address" /></div>
      <CategoryField id="web-category" categories={categories} />
      <div className="sm:col-span-2"><Button type="submit" disabled={busy}>{busy ? "Adding…" : "Add page"}</Button></div>
    </form>
  );
}

/** The questions of a FAQ: used for a new FAQ and for editing one. Several can be pasted at once ("Q: …" / "A: …"). */
function FaqItemsEditor({ items, setItems, idPrefix, onError }: { items: FaqItem[]; setItems: (i: FaqItem[]) => void; idPrefix: string; onError: (m: string) => void }) {
  const [paste, setPaste] = useState("");
  const [showPaste, setShowPaste] = useState(false);
  const set = (i: number, patch: Partial<FaqItem>) => setItems(items.map((it, j) => (j === i ? { ...it, ...patch } : it)));
  function addPasted() {
    const { items: found, problems } = parseFaqText(paste);
    if (problems.length > 0) return onError(problems.slice(0, 3).join(" ") + (problems.length > 3 ? ` …and ${problems.length - 3} more.` : ""));
    if (found.length === 0) return onError("Nothing to add yet. Paste entries like “Q: …” and “A: …”, with a blank line between them.");
    const kept = items.filter((it) => it.question.trim() || it.answer.trim());
    if (kept.length + found.length > MAX_FAQ_ITEMS) return onError(`A FAQ can have up to ${MAX_FAQ_ITEMS} questions.`);
    setItems([...kept, ...found]); setPaste(""); setShowPaste(false);
  }
  return (
    <div className="space-y-3">
      <ol className="space-y-3" aria-label="Questions">
        {items.map((it, i) => (
          <li key={i} className="rounded-md border border-border p-3">
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1 space-y-2">
                <div><Label htmlFor={`${idPrefix}-q-${i}`}>Question {i + 1}</Label><Input id={`${idPrefix}-q-${i}`} value={it.question} maxLength={300} onChange={(e) => set(i, { question: e.target.value })} placeholder="How do I reset my password?" /></div>
                <div><Label htmlFor={`${idPrefix}-a-${i}`}>Answer {i + 1}</Label><Textarea id={`${idPrefix}-a-${i}`} value={it.answer} rows={3} maxLength={4000} onChange={(e) => set(i, { answer: e.target.value })} placeholder="Click “Forgot password” on the sign-in page…" /></div>
              </div>
              <Button type="button" variant="ghost" size="sm" aria-label={`Remove question ${i + 1}`} disabled={items.length === 1} onClick={() => setItems(items.filter((_, j) => j !== i))}>Remove</Button>
            </div>
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" disabled={items.length >= MAX_FAQ_ITEMS} onClick={() => setItems([...items, { question: "", answer: "" }])}>Add a question</Button>
        <Button type="button" variant="outline" size="sm" aria-expanded={showPaste} onClick={() => setShowPaste(!showPaste)}>Paste several at once</Button>
      </div>
      {showPaste && (
        <div className="space-y-2 rounded-md border border-dashed border-input p-3">
          <Label htmlFor={`${idPrefix}-paste`}>Paste questions and answers</Label>
          <Textarea id={`${idPrefix}-paste`} value={paste} rows={6} onChange={(e) => setPaste(e.target.value)} placeholder={"Q: How do I reset my password?\nA: Click Forgot password on the sign-in page.\n\nQ: Do you ship abroad?\nA: Yes, to 40 countries."} />
          <Button type="button" size="sm" onClick={addPasted}>Add these</Button>
        </div>
      )}
    </div>
  );
}

const cleanItems = (items: FaqItem[]) => items.map((i) => ({ question: i.question.trim(), answer: i.answer.trim() })).filter((i) => i.question || i.answer);
function faqProblem(items: FaqItem[]): string | null {
  if (items.length === 0) return "Add at least one question.";
  const bad = items.findIndex((i) => i.question.length < 3 || !i.answer);
  return bad === -1 ? null : `Question ${bad + 1} needs a question (at least 3 characters) and an answer.`;
}

function FaqForm({ categories, onUploaded, onError }: FormProps) {
  const [busy, setBusy] = useState(false);
  const [items, setItems] = useState<FaqItem[]>([{ question: "", answer: "" }]);
  const [key, setKey] = useState(0); // remounts the title/category fields after a save
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const title = String(f.get("title") ?? "").trim(), category = String(f.get("category") ?? "").trim();
    const list = cleanItems(items), bad = faqProblem(list);
    if (!title) return onError("Give the FAQ a title.");
    if (bad) return onError(bad);
    setBusy(true);
    try {
      const res = await api<KnowledgeDoc>("/knowledge/faq", { method: "POST", body: { title, ...(category ? { category } : {}), items: list } });
      setItems([{ question: "", answer: "" }]); setKey((k) => k + 1);
      await onUploaded(`Saved “${res.title}” with ${list.length} question${list.length === 1 ? "" : "s"}. It is being indexed in the background.`);
    } catch (err) { onError(errorMessage(err)); } finally { setBusy(false); }
  }
  return (
    <form key={key} onSubmit={submit} className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <div><Label htmlFor="faq-title">Title</Label><Input id="faq-title" name="title" required maxLength={200} placeholder="e.g. Billing questions" /></div>
        <CategoryField id="faq-category" categories={categories} />
      </div>
      <FaqItemsEditor items={items} setItems={setItems} idPrefix="faq-new" onError={onError} />
      <Button type="submit" disabled={busy}>{busy ? "Saving…" : "Save FAQ"}</Button>
    </form>
  );
}

function FaqEditor({ doc, onDone, run }: { doc: KnowledgeDoc; onDone: () => void; run: (label: string, fn: () => Promise<unknown>) => Promise<void> }) {
  const loaded = useFetch<{ items: FaqItem[] }>(`/knowledge/faq/${doc.id}`);
  const [items, setItems] = useState<FaqItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const current = items ?? loaded.data?.items ?? null;
  if (loaded.loading && !loaded.data) return <div className="mt-3"><Loading /></div>;
  if (loaded.error || !current) return <Alert className="mt-3">{loaded.error ?? "Could not load the questions"}</Alert>;
  function save() {
    const list = cleanItems(current!), bad = faqProblem(list);
    if (bad) return setError(bad);
    setError(null); onDone();
    void run(`Saved “${doc.title}”. The old answers stay searchable until the new ones are ready.`, () => api(`/knowledge/faq/${doc.id}`, { method: "PUT", body: { items: list } }));
  }
  return (
    <div className="mt-3 space-y-3">
      {error && <Alert>{error}</Alert>}
      <FaqItemsEditor items={current} setItems={setItems} idPrefix={`faq-${doc.id}`} onError={setError} />
      <div className="flex gap-2"><Button size="sm" onClick={save}>Save questions</Button><Button variant="ghost" size="sm" onClick={onDone}>Cancel</Button></div>
    </div>
  );
}

/** "Word · Returns policy.docx · 48 KB · 3 searchable sections · indexed 2 minutes ago by Sam": only what is true for this kind of source. */
function details(d: KnowledgeDoc): string {
  const parts: string[] = [SOURCE_LABEL[d.sourceType]];
  if (d.sourceType !== "FAQ" && d.sourceType !== "WEB") parts.push(d.originalFilename);
  if (d.sourceType === "FAQ" || d.sourceType === "WEB") { if (d.sourceType === "WEB" && d.status === "READY") parts.push(formatSize(d.sizeBytes)); } else parts.push(formatSize(d.sizeBytes));
  if (d.pageCount) parts.push(`${d.pageCount} page${d.pageCount === 1 ? "" : "s"}`);
  if (d.status === "READY" || d.chunkCount > 0) parts.push(d.sourceType === "FAQ" ? `${d.chunkCount} question${d.chunkCount === 1 ? "" : "s"}` : `${d.chunkCount} searchable section${d.chunkCount === 1 ? "" : "s"}`);
  if (d.version > 1) parts.push(`version ${d.version}`);
  const when = d.status === "READY" && d.processedAt ? `${d.sourceType === "WEB" ? "read" : "indexed"} ${timeAgo(d.processedAt)}` : `${d.sourceType === "FAQ" ? "saved" : d.sourceType === "WEB" ? "added" : "uploaded"} ${timeAgo(d.createdAt)}`;
  parts.push(`${when} by ${d.uploadedBy}`);
  return parts.join(" · ");
}

function DocRow({ doc: d, categories, run }: { doc: KnowledgeDoc; categories: string[]; run: (label: string, fn: () => Promise<unknown>) => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const [editingFaq, setEditingFaq] = useState(false);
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
          <p className="mt-0.5 text-xs text-muted-foreground">{details(d)}</p>
          {d.sourceType === "WEB" && d.sourceUrl && <p className="mt-0.5 truncate text-xs"><a className="text-primary hover:underline" href={d.sourceUrl} target="_blank" rel="noopener noreferrer nofollow">{d.sourceUrl}</a></p>}
        </div>
        <div className="flex items-center gap-2">
          {d.category && <span className="rounded-full bg-muted px-2 py-0.5 text-xs">{d.category}</span>}
          <DocStatusBadge status={d.status} />
        </div>
      </div>
      {d.status === "FAILED" && d.errorMessage && <Alert className="mt-3">{d.errorMessage}</Alert>}
      {d.status === "FAILED" && d.chunkCount > 0 && <p className="mt-2 text-xs text-muted-foreground">The previous version of this document is still searchable.</p>}
      {fake && <p className="mt-2 text-xs text-warning">Indexed with offline test embeddings (no Gemini key configured): search only matches shared words, not meaning.</p>}

      {editingFaq && <FaqEditor doc={d} onDone={() => setEditingFaq(false)} run={run} />}
      {editing ? (
        <form className="mt-3 grid gap-3 sm:grid-cols-[1fr_1fr_auto]" onSubmit={(e) => { e.preventDefault(); const f = new FormData(e.currentTarget); const category = String(f.get("category")).trim(); setEditing(false); void run("Saved.", () => api(`/knowledge/documents/${d.id}`, { method: "PATCH", body: { title: String(f.get("title")).trim(), category: category || null } })); }}>
          <div><Label htmlFor={`t-${d.id}`}>Title</Label><Input id={`t-${d.id}`} name="title" defaultValue={d.title} required maxLength={200} /></div>
          <div><Label htmlFor={`c-${d.id}`}>Category</Label><Input id={`c-${d.id}`} name="category" defaultValue={d.category ?? ""} list="kb-cats-edit" maxLength={50} /><datalist id="kb-cats-edit">{categories.map((c) => <option key={c} value={c} />)}</datalist></div>
          <div className="flex items-end gap-2"><Button type="submit" size="sm">Save</Button><Button type="button" variant="ghost" size="sm" onClick={() => setEditing(false)}>Cancel</Button></div>
        </form>
      ) : (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => setEditing(true)}>Edit</Button>
          {d.sourceType === "FAQ" && <Button variant="outline" size="sm" onClick={() => { setEditingFaq(true); setEditing(false); }}>Edit questions</Button>}
          {d.sourceType !== "FAQ" && d.sourceType !== "WEB" && <>
            <Button variant="outline" size="sm" onClick={() => replaceInput.current?.click()}>Replace file</Button>
            <input ref={replaceInput} type="file" accept={UPLOAD_ACCEPT} className="sr-only" aria-label={`Replacement file for ${d.title}`} tabIndex={-1} onChange={onReplace} />
          </>}
          {(d.status === "FAILED" || d.status === "READY") && d.sourceType !== "FAQ" && <Button variant="outline" size="sm" onClick={() => void run(d.sourceType === "WEB" ? "Reading the page again." : "Reprocessing started.", () => api(`/knowledge/documents/${d.id}/reprocess`, { method: "POST", body: {} }))}>{d.status === "FAILED" ? (d.sourceType === "WEB" ? "Try again" : "Retry processing") : d.sourceType === "WEB" ? "Refresh" : "Reprocess"}</Button>}
          {d.status === "FAILED" && d.sourceType === "FAQ" && <Button variant="outline" size="sm" onClick={() => void run("Reprocessing started.", () => api(`/knowledge/documents/${d.id}/reprocess`, { method: "POST", body: {} }))}>Retry processing</Button>}
          <Button variant="outline" size="sm" onClick={() => { if (confirm(`Delete “${d.title}”? Its text will no longer be searchable. This cannot be undone.`)) void run(`Deleted “${d.title}”.`, () => api(`/knowledge/documents/${d.id}`, { method: "DELETE" })); }}>Delete</Button>
          {busy && <span className="self-center text-xs text-muted-foreground">Working on it…</span>}
        </div>
      )}
    </li>
  );
}
