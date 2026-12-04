"use client";
import Link from "next/link";
import { Check, Copy, MessageSquarePlus, Send, Sparkles, ThumbsDown, ThumbsUp } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ActionView, Citation } from "@supportflow/shared";
import { api, ApiError, errorMessage } from "@/lib/api";
import type { ChatMessage, ConfirmResult, ConversationSummary, SendResult } from "@/lib/types";
import { useFetch } from "@/lib/use-fetch";
import { cn, timeAgo } from "@/lib/utils";
import { Alert, Spinner } from "@/components/ui/alert";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input, Label, Select, Textarea } from "@/components/ui/input";
import { PageHeader } from "@/components/page-header";
import { RichAnswer } from "@/components/rich-answer";
import { plainAnswer } from "@/lib/rich-text";

/** The prefilled support request a customer can send when the assistant could not answer. */
function requestLink(question: string): string {
  const q = new URLSearchParams({ subject: question.slice(0, 120), description: `${question}\n\n(I asked the assistant, but it could not find an answer in the documentation.)` });
  return `/app/tickets/new?${q}`;
}

/** Copies text. The async Clipboard API only exists on HTTPS/localhost, so plain-HTTP deployments use the older fallback. */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
    const ta = document.createElement("textarea");
    ta.value = text; ta.setAttribute("readonly", ""); ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch { return false; }
}

/** Numbered sources under an answer. Clicking a [n] marker in the answer opens and scrolls to source n. */
function Sources({ citations, open, setOpen, idPrefix }: { citations: Citation[]; open: number | null; setOpen: (n: number | null) => void; idPrefix: string }) {
  return (
    <div className="mt-4 border-t border-border pt-3">
      <p className="text-xs font-medium text-muted-foreground">Sources</p>
      <ol className="mt-2 grid gap-2">
        {citations.map((c) => (
          <li key={c.chunkId} id={`${idPrefix}-src-${c.n}`} className="scroll-mt-24">
            <details open={open === c.n} onToggle={(e) => { const isOpen = (e.currentTarget as HTMLDetailsElement).open; if (isOpen !== (open === c.n)) setOpen(isOpen ? c.n : null); }}
              className={cn("group rounded-md border bg-background text-xs transition-colors", open === c.n ? "border-primary/40" : "border-border")}>
              <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 [&::-webkit-details-marker]:hidden">
                <span className="inline-flex size-5 shrink-0 items-center justify-center rounded bg-primary/10 text-[10px] font-semibold text-primary">{c.n}</span>
                <span className="min-w-0 flex-1 truncate font-medium">{c.title}{c.page ? ` · page ${c.page}` : ""}</span>
                <span className="text-muted-foreground group-open:rotate-90" aria-hidden>›</span>
              </summary>
              <p className="border-t border-border px-3 py-2 leading-relaxed text-muted-foreground">“{c.snippet}{c.snippet.length >= 180 ? "…" : ""}”</p>
            </details>
          </li>
        ))}
      </ol>
    </div>
  );
}

/** Copy + "was this helpful?" under an answer. The vote is optimistic and rolls back if saving fails. */
function AnswerActions({ m, onVote }: { m: ChatMessage; onVote: (helpful: boolean | null) => Promise<void> }) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const vote = async (helpful: boolean) => {
    setFailed(false);
    try { await onVote((m.feedback === "up") === helpful && m.feedback ? null : helpful); } catch { setFailed(true); }
  };
  return (
    <div className="mt-3 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
      <button type="button" onClick={async () => { if (await copyText(plainAnswer(m.content))) { setCopied(true); setTimeout(() => setCopied(false), 1500); } }}
        className="inline-flex items-center gap-1 rounded px-2 py-1 hover:bg-muted hover:text-foreground">
        {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}{copied ? "Copied" : "Copy"}
      </button>
      <span className="ml-1">Helpful?</span>
      <button type="button" aria-label="Helpful" aria-pressed={m.feedback === "up"} onClick={() => void vote(true)}
        className={cn("rounded p-1.5 hover:bg-muted", m.feedback === "up" && "bg-emerald-50 text-emerald-700")}><ThumbsUp className="size-3.5" aria-hidden /></button>
      <button type="button" aria-label="Not helpful" aria-pressed={m.feedback === "down"} onClick={() => void vote(false)}
        className={cn("rounded p-1.5 hover:bg-muted", m.feedback === "down" && "bg-rose-50 text-rose-700")}><ThumbsDown className="size-3.5" aria-hidden /></button>
      {m.feedback && !failed && <span role="status">Thanks for the feedback.</span>}
      {failed && <span role="status" className="text-rose-700">Couldn’t save that. Try again.</span>}
      {m.feedback === "down" && <Link href={requestLink("")} className="ml-1 font-medium text-primary underline">Ask our team instead</Link>}
    </div>
  );
}

/** Clickable questions: follow-ups after an answer, or the organisation's suggested questions. */
function Suggestions({ items, onPick, disabled, label = "Suggested questions" }: { items: string[]; onPick: (q: string) => void; disabled: boolean; label?: string }) {
  if (items.length === 0) return null;
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-2">
      {items.map((q) => (
        <button key={q} type="button" disabled={disabled} onClick={() => onPick(q)}
          className="rounded-full border border-primary/25 bg-card px-3 py-1.5 text-left text-xs font-medium text-primary transition-colors hover:border-primary/50 hover:bg-primary/5 disabled:opacity-50">
          {q}
        </button>
      ))}
    </div>
  );
}

/** The confirmation card. Nothing happens until the customer presses the button; the draft is theirs to edit. */
function ActionCard({ action, onResolved }: { action: ActionView; onResolved: (r: ConfirmResult) => void }) {
  const isTicket = action.tool === "create_support_ticket";
  const [subject, setSubject] = useState(action.args.subject ?? "");
  const [description, setDescription] = useState(action.args.description ?? "");
  const [busy, setBusy] = useState<"confirm" | "cancel" | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (action.status !== "PENDING") {
    const text = action.status === "CONFIRMED" ? `Sent to our team${action.result ? ` as ${action.result.ref}` : ""}.` : action.status === "CANCELLED" ? "You chose not to send this." : "This confirmation expired. Ask again if you still need it.";
    return <p className="mt-3 rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">{text}</p>;
  }

  async function run(kind: "confirm" | "cancel") {
    setBusy(kind); setError(null);
    try {
      const res = await api<ConfirmResult>(`/assistant/actions/${action.id}/${kind}`, { method: "POST", body: kind === "confirm" && isTicket ? { subject, description } : {} });
      onResolved(res);
    } catch (e) {
      if (e instanceof ApiError && (e.status === 410 || e.status === 409)) onResolved({ action: { ...action, status: e.status === 410 ? "EXPIRED" : "CANCELLED" }, message: null });
      setError(errorMessage(e));
    } finally { setBusy(null); }
  }

  return (
    <div className="mt-3 rounded-md border border-primary/30 bg-card p-3" role="group" aria-label={isTicket ? "Confirm support request" : "Confirm talking to a person"}>
      {isTicket ? (
        <div className="space-y-2">
          <div><Label htmlFor={`s-${action.id}`} className="text-xs">Subject</Label><Input id={`s-${action.id}`} value={subject} maxLength={200} onChange={(e) => setSubject(e.target.value)} className="h-9" /></div>
          <div><Label htmlFor={`d-${action.id}`} className="text-xs">Details</Label><Textarea id={`d-${action.id}`} value={description} maxLength={2000} rows={3} onChange={(e) => setDescription(e.target.value)} /></div>
        </div>
      ) : (
        <p className="text-sm"><span className="text-xs font-medium text-muted-foreground">Your message to the team: </span>{action.args.reason}</p>
      )}
      <p className="mt-2 text-xs text-muted-foreground">Nothing is sent until you confirm. If you do, our team will be able to read this conversation.</p>
      {error && <Alert className="mt-2">{error}</Alert>}
      <div className="mt-2 flex flex-wrap gap-2">
        <Button size="sm" disabled={busy !== null || (isTicket && (subject.trim().length < 3 || description.trim().length < 1))} onClick={() => void run("confirm")}>
          {busy === "confirm" ? "Sending…" : isTicket ? "Create request" : "Yes, connect me with a person"}
        </Button>
        <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void run("cancel")}>{busy === "cancel" ? "Cancelling…" : "Not now"}</Button>
      </div>
    </div>
  );
}

function Bubble({ m, question, isLast, busy, onResolved, onPick, onVote }: {
  m: ChatMessage; question?: string; isLast: boolean; busy: boolean;
  onResolved: (messageId: string, r: ConfirmResult) => void; onPick: (q: string) => void; onVote: (messageId: string, helpful: boolean | null) => Promise<void>;
}) {
  const [openSource, setOpenSource] = useState<number | null>(null);
  if (m.role === "CUSTOMER") {
    return <li className="ml-auto max-w-[85%] rounded-2xl rounded-br-md bg-primary px-4 py-2.5 text-sm whitespace-pre-wrap break-words text-primary-foreground shadow-sm"><span className="sr-only">You: </span>{m.content}</li>;
  }
  const abstain = m.kind === "ABSTAIN";
  const cite = (n: number) => {
    setOpenSource(n);
    requestAnimationFrame(() => document.getElementById(`${m.id}-src-${n}`)?.scrollIntoView({ behavior: "smooth", block: "nearest" }));
  };
  return (
    <li className="flex max-w-full gap-3 sm:max-w-[92%]">
      <span aria-hidden className="mt-1 hidden size-7 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary sm:inline-flex"><Sparkles className="size-4" /></span>
      <div className="min-w-0 flex-1 space-y-3">
        <div className={cn("rounded-2xl rounded-tl-md border px-4 py-3 text-sm break-words shadow-sm", abstain ? "border-amber-300 bg-amber-50" : m.kind === "PROPOSAL" ? "border-primary/30 bg-indigo-50/40" : "border-border bg-card")}>
          <span className="sr-only">Assistant: </span>
          <RichAnswer text={m.content} onCite={cite} />
          {m.citations && m.citations.length > 0 && <Sources citations={m.citations} open={openSource} setOpen={setOpenSource} idPrefix={m.id} />}
          {m.kind === "ANSWER" && m.id !== "pending" && <AnswerActions m={m} onVote={(h) => onVote(m.id, h)} />}
          {m.action && <ActionCard action={m.action} onResolved={(r) => onResolved(m.id, r)} />}
          {m.tickets && m.tickets.length > 0 && (
            <ul className="mt-2 space-y-1">{m.tickets.map((t) => <li key={t.ticketId}><Link href={`/app/tickets/${t.ticketId}`} className="text-xs font-medium text-primary underline">View {t.ref}: {t.subject}</Link></li>)}</ul>
          )}
          {m.offerHuman && question && (m.kind === "CLARIFY" ? (
            <p className="mt-2 text-xs text-muted-foreground">Or <Link href={requestLink(question)} className="font-medium text-primary underline">send this to our support team</Link> instead.</p>
          ) : (
            <div className="mt-3">
              <Link href={requestLink(question)} className={buttonVariants({ size: "sm" })}>Send this to our support team</Link>
              <p className="mt-1 text-xs text-muted-foreground">We’ll pre-fill a request with your question. You can edit it before sending.</p>
            </div>
          ))}
        </div>
        {isLast && m.suggestions && m.suggestions.length > 0 && <Suggestions items={m.suggestions} onPick={onPick} disabled={busy} label={m.kind === "GREETING" ? "Suggested questions" : "Related questions"} />}
      </div>
    </li>
  );
}

/** Past conversations: a sidebar on wide screens (a dropdown on phones lives in the chat header). */
function History({ items, current, onOpen, onNew }: { items: ConversationSummary[]; current: string | null; onOpen: (id: string) => void; onNew: () => void }) {
  return (
    <aside aria-label="Your conversations" className="hidden flex-col rounded-lg border border-border bg-card lg:flex">
      <div className="border-b border-border p-3">
        <Button variant="outline" size="sm" className="w-full justify-center gap-2" onClick={onNew}><MessageSquarePlus className="size-4" aria-hidden /> New conversation</Button>
      </div>
      <ul className="flex-1 space-y-0.5 overflow-y-auto p-2">
        {items.length === 0 && <li className="px-2 py-3 text-xs text-muted-foreground">Your conversations will appear here.</li>}
        {items.map((c) => (
          <li key={c.id}>
            <button type="button" onClick={() => onOpen(c.id)} aria-current={c.id === current ? "true" : undefined}
              className={cn("w-full rounded-md px-2.5 py-2 text-left hover:bg-muted", c.id === current && "bg-primary/10 text-primary")}>
              <span className="block truncate text-sm">{c.title}</span>
              <span className="block text-[11px] text-muted-foreground">{timeAgo(c.updatedAt)}</span>
            </button>
          </li>
        ))}
      </ul>
    </aside>
  );
}

export function AssistantChat({ orgName }: { orgName: string }) {
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [history, setHistory] = useState<ConversationSummary[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<{ text: string; offerRequest: boolean } | null>(null);
  const [booting, setBooting] = useState(true);
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const starters = useFetch<{ starterQuestions?: string[] }>("/org").data?.starterQuestions ?? [];

  const open = useCallback(async (id: string) => {
    const c = await api<{ messages: ChatMessage[] }>(`/assistant/conversations/${id}`);
    setConversationId(id);
    setMessages(c.messages);
    setError(null);
  }, []);
  const openSafely = (id: string) => { open(id).catch((err) => setError({ text: errorMessage(err), offerRequest: false })); };
  const startNew = () => { setConversationId(null); setMessages([]); setError(null); inputRef.current?.focus(); };

  // Continue where the customer left off: load the most recent conversation, if any.
  useEffect(() => {
    (async () => {
      try {
        const list = await api<{ conversations: ConversationSummary[] }>("/assistant/conversations");
        setHistory(list.conversations);
        if (list.conversations[0]) await open(list.conversations[0].id);
      } catch (e) { setError({ text: errorMessage(e), offerRequest: false }); } finally { setBooting(false); }
    })();
  }, [open]);

  useEffect(() => { endRef.current?.scrollIntoView({ block: "end" }); }, [messages, sending]);

  // The box grows with the text, up to about six lines.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [input]);

  async function send(override?: string) {
    const text = (override ?? input).trim();
    if (text.length < 2 || sending || booting) return; // while booting, the conversation to continue is not known yet
    setSending(true); setError(null);
    const pending: ChatMessage = { id: "pending", role: "CUSTOMER", content: text, createdAt: new Date().toISOString() };
    setMessages((m) => [...m, pending]);
    if (override === undefined) setInput("");
    try {
      const res = await api<SendResult>("/assistant/messages", { method: "POST", body: { text, ...(conversationId ? { conversationId } : {}) } });
      setConversationId(res.conversationId);
      setMessages((m) => [...m.filter((x) => x.id !== "pending"), res.userMessage, res.assistantMessage]);
      // Best effort and separate: the turn is already saved, so a failure here must not undo it (a retry would duplicate it).
      try { setHistory((await api<{ conversations: ConversationSummary[] }>("/assistant/conversations")).conversations); } catch { /* refreshes next time */ }
    } catch (e) {
      setMessages((m) => m.filter((x) => x.id !== "pending"));
      if (override === undefined) setInput(text); // never lose what the customer typed
      const unavailable = e instanceof ApiError && e.status === 503;
      setError({ text: errorMessage(e), offerRequest: unavailable });
    } finally { setSending(false); }
  }

  /** A card was confirmed/cancelled/expired: update that card in place and append the backend's own message, if any. */
  const resolveAction = (messageId: string, r: ConfirmResult) =>
    setMessages((all) => {
      const next = all.map((x) => (x.id === messageId ? { ...x, action: r.action } : x));
      return r.message && !next.some((x) => x.id === r.message!.id) ? [...next, r.message] : next;
    });

  /** Optimistic vote; the caller shows an error if saving fails (and the vote is rolled back). */
  const vote = async (messageId: string, helpful: boolean | null) => {
    const before = messages.find((x) => x.id === messageId)?.feedback ?? null;
    const set = (f: ChatMessage["feedback"]) => setMessages((all) => all.map((x) => (x.id === messageId ? { ...x, feedback: f } : x)));
    set(helpful === null ? null : helpful ? "up" : "down");
    try {
      const r = await api<{ feedback: "up" | "down" | null }>(`/assistant/messages/${messageId}/feedback`, { method: "POST", body: { helpful } });
      set(r.feedback);
    } catch (e) { set(before); throw e; }
  };

  const questionFor = (i: number) => messages.slice(0, i).reverse().find((m) => m.role === "CUSTOMER")?.content;

  return (
    <>
      <PageHeader title="Ask a question" description={`Answers come only from ${orgName}'s documentation, with sources. If I can't find a reliable answer, I'll say so and offer to ask a person.`} />

      <div className="grid gap-4 lg:h-[calc(100dvh-15rem)] lg:min-h-[32rem] lg:grid-cols-[15rem_1fr]">
        <History items={history} current={conversationId} onOpen={openSafely} onNew={startNew} />

        <section aria-label="Chat" className="flex h-[calc(100dvh-13rem)] min-h-[28rem] flex-col overflow-hidden rounded-lg border border-border bg-muted/40 lg:h-auto">
          {history.length > 0 && (
            <div className="flex items-center gap-2 border-b border-border bg-card p-2 lg:hidden">
              <Select aria-label="Conversation" className="h-9 min-w-0 flex-1 text-xs" value={conversationId ?? ""} onChange={(e) => { if (e.target.value) openSafely(e.target.value); }}>
                {!conversationId && <option value="">New conversation</option>}
                {history.map((c) => <option key={c.id} value={c.id}>{c.title}</option>)}
              </Select>
              <Button variant="outline" size="sm" onClick={startNew} aria-label="New conversation"><MessageSquarePlus className="size-4" aria-hidden /></Button>
            </div>
          )}

          <ol role="log" aria-live="polite" aria-label="Conversation" className="flex flex-1 flex-col gap-4 overflow-y-auto p-4">
            {booting ? <li className="m-auto"><Spinner /></li> : messages.length === 0 ? (
              <li className="m-auto max-w-md space-y-4 text-center text-sm text-muted-foreground">
                <span aria-hidden className="mx-auto inline-flex size-10 items-center justify-center rounded-full bg-primary/10 text-primary"><Sparkles className="size-5" /></span>
                <div>
                  <p className="text-base font-medium text-foreground">How can I help?</p>
                  <p className="mt-1">Ask anything covered by {orgName}’s documentation. I’ll show the sources I used.</p>
                </div>
                {starters.length > 0 && <div className="flex justify-center"><Suggestions items={starters} onPick={(q) => void send(q)} disabled={sending} /></div>}
              </li>
            ) : messages.map((m, i) => (
              <Bubble key={m.id} m={m} isLast={i === messages.length - 1} busy={sending} onResolved={resolveAction} onPick={(q) => void send(q)} onVote={vote}
                {...(m.role === "ASSISTANT" ? { question: questionFor(i) } : {})} />
            ))}
            {sending && (
              <li className="flex items-center gap-3 text-sm text-muted-foreground" aria-live="polite">
                <span aria-hidden className="inline-flex gap-1">{[0, 150, 300].map((d) => <span key={d} className="size-1.5 animate-bounce rounded-full bg-primary/60" style={{ animationDelay: `${d}ms` }} />)}</span>
                Looking through the documentation…
              </li>
            )}
            <div ref={endRef} />
          </ol>

          {error && (
            <div className="px-4 pb-2">
              <Alert>{error.text}{error.offerRequest && <> <Link className="font-medium underline" href="/app/tickets/new">Send a request instead</Link>.</>}</Alert>
            </div>
          )}
          <form className="border-t border-border bg-card p-3" onSubmit={(e) => { e.preventDefault(); void send(); }}>
            <div className="flex items-end gap-2 rounded-lg border border-input bg-background p-1.5 focus-within:border-primary/50 focus-within:ring-2 focus-within:ring-primary/15">
              <label htmlFor="question" className="sr-only">Your question</label>
              <Textarea id="question" ref={inputRef} rows={1} maxLength={1000} className="max-h-40 min-h-0 flex-1 resize-none border-0 bg-transparent px-2 py-1.5 shadow-none focus-visible:ring-0" placeholder={booting ? "Loading your conversation…" : "Type your question…"} value={input} disabled={sending || booting}
                onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); } }} />
              <Button type="submit" size="sm" className="gap-1.5" disabled={sending || booting || input.trim().length < 2}><Send className="size-3.5" aria-hidden />{sending ? "Asking…" : "Ask"}</Button>
            </div>
            <p className="mt-1.5 flex justify-between px-1 text-[11px] text-muted-foreground">
              <span className="hidden sm:inline">Enter to send · Shift+Enter for a new line</span>
              {input.length > 800 && <span className="ml-auto">{input.length}/1000</span>}
            </p>
          </form>
        </section>
      </div>
      <p className="mt-2 text-xs text-muted-foreground">Answers are generated from documentation and can still be wrong. Check the sources, or <Link className="underline" href="/app/tickets/new">contact our team</Link> for anything important.</p>
    </>
  );
}
