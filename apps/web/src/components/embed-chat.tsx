"use client";
import { MessageSquarePlus, Send, Sparkles, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { EmbedConfig } from "@supportflow/shared";
import { api, ApiError, errorMessage } from "@/lib/api";
import { isHexColor, readableOn } from "@/lib/color";
import { ensureGuestSession } from "@/lib/guest-session";
import type { ChatMessage, ConversationSummary, SendResult } from "@/lib/types";
import { Alert, Spinner } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { Bubble, Suggestions, type SupportLink } from "@/components/chat-parts";

/**
 * The chat inside the website widget's iframe. A visitor is an anonymous guest (token in this iframe's storage, sent as a bearer
 * header): they can ask, read their history and rate answers. There are no tickets here: "contact our team" opens the support portal.
 */
function tell(window_: Window, type: string) {
  if (window_.parent !== window_) window_.parent.postMessage({ type: `supportflow:${type}` }, "*"); // carries no data: the loader only needs to know "close"
}

export function EmbedChat({ slug, config }: { slug: string; config: EmbedConfig }) {
  const name = config.name ?? "us";
  const color = isHexColor(config.color) ? config.color : "#4338ca";
  const theme = { "--primary": color, "--primary-hover": `color-mix(in srgb, ${color} 85%, #000)`, "--primary-foreground": readableOn(color) } as React.CSSProperties;
  const support: SupportLink = {
    href: () => `/portal/${encodeURIComponent(slug)}`, external: true, label: "Contact our team", inline: "contact our team",
    hint: "Opens our support portal in a new tab, where you can sign in or create an account to write to us.",
  };

  const [conversationId, setConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [booting, setBooting] = useState(config.enabled);
  const [unavailable, setUnavailable] = useState(!config.enabled);
  const [error, setError] = useState<{ text: string; portal: boolean } | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const fail = useCallback((e: unknown) => {
    if (e instanceof ApiError && e.status === 403 && e.code === "WIDGET_UNAVAILABLE") { setUnavailable(true); return; }
    // limits and outages: say so plainly and point to the portal (the one place a person can be reached)
    setError({ text: errorMessage(e), portal: e instanceof ApiError && (e.status === 429 || e.status === 503) });
  }, []);

  // Continue the visitor's last conversation, if this browser has one.
  useEffect(() => {
    if (!config.enabled) return;
    (async () => {
      try {
        await ensureGuestSession(slug);
        const list = await api<{ conversations: ConversationSummary[] }>("/assistant/conversations");
        if (list.conversations[0]) {
          const c = await api<{ messages: ChatMessage[] }>(`/assistant/conversations/${list.conversations[0].id}`);
          setConversationId(list.conversations[0].id);
          setMessages(c.messages);
        }
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) { // the stored guest expired or was removed: start a new one
          try { await ensureGuestSession(slug, true); } catch (e2) { fail(e2); }
        } else fail(e);
      } finally { setBooting(false); }
    })();
  }, [slug, config.enabled, fail]);

  useEffect(() => { endRef.current?.scrollIntoView({ block: "end" }); }, [messages, sending]);
  useEffect(() => { // the box grows with the text, up to about four lines
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 112)}px`;
  }, [input]);
  useEffect(() => { // Esc closes the chat (the loader also listens on the host page)
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") tell(window, "close"); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  async function send(override?: string) {
    const text = (override ?? input).trim();
    if (text.length < 2 || sending || booting) return;
    setSending(true); setError(null);
    setMessages((m) => [...m, { id: "pending", role: "CUSTOMER", content: text, createdAt: new Date().toISOString() }]);
    if (override === undefined) setInput("");
    const post = (conv: string | null) => api<SendResult>("/assistant/messages", { method: "POST", body: { text, ...(conv ? { conversationId: conv } : {}) } });
    try {
      let res: SendResult;
      try { res = await post(conversationId); }
      catch (e) {
        if (!(e instanceof ApiError && e.status === 401)) throw e;
        await ensureGuestSession(slug, true); // the guest session ended: get a new one and ask again (the old conversation belonged to the old guest)
        res = await post(null);
      }
      setConversationId(res.conversationId);
      setMessages((m) => [...m.filter((x) => x.id !== "pending"), res.userMessage, res.assistantMessage]);
    } catch (e) {
      setMessages((m) => m.filter((x) => x.id !== "pending"));
      if (override === undefined) setInput(text); // never lose what the visitor typed
      fail(e);
    } finally { setSending(false); }
  }

  const vote = async (messageId: string, helpful: boolean | null) => {
    const before = messages.find((x) => x.id === messageId)?.feedback ?? null;
    const set = (f: ChatMessage["feedback"]) => setMessages((all) => all.map((x) => (x.id === messageId ? { ...x, feedback: f } : x)));
    set(helpful === null ? null : helpful ? "up" : "down");
    try { set((await api<{ feedback: "up" | "down" | null }>(`/assistant/messages/${messageId}/feedback`, { method: "POST", body: { helpful } })).feedback); }
    catch (e) { set(before); throw e; }
  };
  const questionFor = (i: number) => messages.slice(0, i).reverse().find((m) => m.role === "CUSTOMER")?.content;
  const startNew = () => { setConversationId(null); setMessages([]); setError(null); inputRef.current?.focus(); };

  if (unavailable) {
    return (
      <main style={theme} className="flex h-dvh items-center justify-center bg-card p-6 text-center">
        <div className="max-w-xs space-y-2 text-sm text-muted-foreground">
          <p className="text-base font-medium text-foreground">This chat isn’t available right now.</p>
          <p>Please use the website’s contact options instead.</p>
        </div>
      </main>
    );
  }

  return (
    <main style={theme} className="flex h-dvh flex-col bg-muted/40">
      <header className="flex items-center gap-2 bg-primary px-4 py-3 text-primary-foreground">
        <Sparkles className="size-4 shrink-0" aria-hidden />
        <h1 className="min-w-0 flex-1 truncate text-sm font-semibold">{config.title ?? name}</h1>
        <button type="button" onClick={startNew} aria-label="New conversation" title="New conversation" className="rounded p-1.5 hover:bg-white/15"><MessageSquarePlus className="size-4" aria-hidden /></button>
        <button type="button" onClick={() => tell(window, "close")} aria-label="Close chat" title="Close" className="rounded p-1.5 hover:bg-white/15"><X className="size-4" aria-hidden /></button>
      </header>

      <ol role="log" aria-live="polite" aria-label="Conversation" className="flex flex-1 flex-col gap-3 overflow-y-auto p-3">
        {booting ? <li className="m-auto"><Spinner /></li> : messages.length === 0 ? (
          <li className="m-auto max-w-xs space-y-3 text-center text-sm text-muted-foreground">
            <p className="text-base font-medium text-foreground">How can I help?</p>
            <p>Ask anything covered by {name}’s documentation. I’ll show the sources I used.</p>
            {(config.starterQuestions?.length ?? 0) > 0 && <div className="flex justify-center"><Suggestions items={config.starterQuestions!} onPick={(q) => void send(q)} disabled={sending} /></div>}
          </li>
        ) : messages.map((m, i) => (
          <Bubble key={m.id} m={m} isLast={i === messages.length - 1} busy={sending} support={support} onPick={(q) => void send(q)} onVote={vote}
            question={m.role === "ASSISTANT" ? questionFor(i) : undefined} />
        ))}
        {sending && (
          <li className="flex items-center gap-2 text-xs text-muted-foreground">
            <span aria-hidden className="inline-flex gap-1">{[0, 150, 300].map((d) => <span key={d} className="size-1.5 animate-bounce rounded-full bg-primary/60" style={{ animationDelay: `${d}ms` }} />)}</span>
            Looking through the documentation…
          </li>
        )}
        <div ref={endRef} />
      </ol>

      {error && (
        <div className="px-3 pb-2">
          <Alert>{error.text}{error.portal && <> <a className="font-medium underline" href={support.href("")} target="_blank" rel="noopener noreferrer">Contact our team</a>.</>}</Alert>
        </div>
      )}
      <form className="border-t border-border bg-card p-2.5" onSubmit={(e) => { e.preventDefault(); void send(); }}>
        <div className="flex items-end gap-2 rounded-lg border border-input bg-background p-1 focus-within:border-primary/50 focus-within:ring-2 focus-within:ring-primary/15">
          <label htmlFor="question" className="sr-only">Your question</label>
          <Textarea id="question" ref={inputRef} rows={1} maxLength={1000} className="max-h-28 min-h-0 flex-1 resize-none border-0 bg-transparent px-2 py-1.5 shadow-none focus-visible:ring-0"
            placeholder={booting ? "Loading…" : "Type your question…"} value={input} disabled={sending || booting}
            onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); } }} />
          <Button type="submit" size="sm" className="gap-1.5" disabled={sending || booting || input.trim().length < 2}><Send className="size-3.5" aria-hidden />{sending ? "Asking…" : "Ask"}</Button>
        </div>
        <p className="mt-1.5 px-1 text-[11px] leading-snug text-muted-foreground">
          Answers come from {name}’s documentation and can be wrong. Conversations are stored to improve answers.{" "}
          <a className="underline" href={support.href("")} target="_blank" rel="noopener noreferrer">Contact our team</a>
        </p>
      </form>
    </main>
  );
}
