"use client";
import Link from "next/link";
import { MessageSquarePlus, Send, Sparkles } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ActionView } from "@supportflow/shared";
import { api, ApiError, errorMessage } from "@/lib/api";
import type { ChatMessage, ConfirmResult, ConversationSummary, SendResult } from "@/lib/types";
import { useFetch } from "@/lib/use-fetch";
import { cn, timeAgo } from "@/lib/utils";
import { Alert, Spinner } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input, Label, Select, Textarea } from "@/components/ui/input";
import { PageHeader } from "@/components/page-header";
import { Bubble, Suggestions, type SupportLink } from "@/components/chat-parts";

/** The prefilled support request a customer can send when the assistant could not answer. */
function requestLink(question: string): string {
  const q = new URLSearchParams({ subject: question.slice(0, 120), description: `${question}\n\n(I asked the assistant, but it could not find an answer in the documentation.)` });
  return `/app/tickets/new?${q}`;
}

/** Where "contact our team" leads for a signed-in customer: a request form with the question already filled in. */
const SUPPORT: SupportLink = {
  href: requestLink, label: "Send this to our support team", inline: "send this to our support team",
  hint: "We’ll pre-fill a request with your question. You can edit it before sending.",
};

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
              <Bubble key={m.id} m={m} isLast={i === messages.length - 1} busy={sending} support={SUPPORT} onPick={(q) => void send(q)} onVote={vote}
                question={m.role === "ASSISTANT" ? questionFor(i) : undefined}
                extras={<>
                  {m.action && <ActionCard action={m.action} onResolved={(r) => resolveAction(m.id, r)} />}
                  {m.tickets && m.tickets.length > 0 && (
                    <ul className="mt-2 space-y-1">{m.tickets.map((t) => <li key={t.ticketId}><Link href={`/app/tickets/${t.ticketId}`} className="text-xs font-medium text-primary underline">View {t.ref}: {t.subject}</Link></li>)}</ul>
                  )}
                </>} />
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
