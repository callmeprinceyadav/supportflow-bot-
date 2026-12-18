"use client";
import Link from "next/link";
import { Check, Copy, Sparkles, ThumbsDown, ThumbsUp } from "lucide-react";
import { useState } from "react";
import type { Citation } from "@supportflow/shared";
import type { ChatMessage } from "@/lib/types";
import { cn } from "@/lib/utils";
import { buttonVariants } from "@/components/ui/button";
import { RichAnswer } from "@/components/rich-answer";
import { copyText } from "@/lib/clipboard";
import { plainAnswer } from "@/lib/rich-text";

/**
 * The pieces of a chat that the signed-in assistant page and the website widget share: sources, copy/rate buttons, suggestion chips and
 * the message bubble. Where "contact our team" leads (a prefilled request, or the support portal in a new tab) is the caller's choice.
 */
export interface SupportLink {
  href: (question: string) => string;
  /** Opens in a new tab (the widget lives in an iframe on someone else's website). */
  external?: boolean;
  /** Button text, a sentence under it, and the same thing worded for the middle of a sentence. */
  label: string; hint: string; inline: string;
}

function SupportAnchor({ link, question, className, children }: { link: SupportLink; question: string; className?: string; children: React.ReactNode }) {
  const href = link.href(question);
  return link.external
    ? <a href={href} target="_blank" rel="noopener noreferrer" className={className}>{children}</a>
    : <Link href={href} className={className}>{children}</Link>;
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
function AnswerActions({ m, question, support, onVote }: { m: ChatMessage; question: string; support: SupportLink; onVote: (helpful: boolean | null) => Promise<void> }) {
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
      {m.feedback === "down" && <SupportAnchor link={support} question={question} className="ml-1 font-medium text-primary underline">Ask our team instead</SupportAnchor>}
    </div>
  );
}

/** Clickable questions: follow-ups after an answer, or the organisation's suggested questions. */
export function Suggestions({ items, onPick, disabled, label = "Suggested questions" }: { items: string[]; onPick: (q: string) => void; disabled: boolean; label?: string }) {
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

export function Bubble({ m, question = "", isLast, busy, support, extras, onPick, onVote }: {
  m: ChatMessage; question?: string | undefined; isLast: boolean; busy: boolean; support: SupportLink;
  /** Rendered inside an assistant bubble after the answer's own buttons (the signed-in page puts confirmation cards and ticket links here). */
  extras?: React.ReactNode;
  onPick: (q: string) => void; onVote: (messageId: string, helpful: boolean | null) => Promise<void>;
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
          {m.kind === "ANSWER" && m.id !== "pending" && <AnswerActions m={m} question={question} support={support} onVote={(h) => onVote(m.id, h)} />}
          {extras}
          {m.offerHuman && (m.kind === "CLARIFY" ? (
            <p className="mt-2 text-xs text-muted-foreground">Or <SupportAnchor link={support} question={question} className="font-medium text-primary underline">{support.inline}</SupportAnchor> instead.</p>
          ) : (
            <div className="mt-3">
              <SupportAnchor link={support} question={question} className={buttonVariants({ size: "sm" })}>{support.label}</SupportAnchor>
              <p className="mt-1 text-xs text-muted-foreground">{support.hint}</p>
            </div>
          ))}
        </div>
        {isLast && m.suggestions && m.suggestions.length > 0 && <Suggestions items={m.suggestions} onPick={onPick} disabled={busy} label={m.kind === "GREETING" ? "Suggested questions" : "Related questions"} />}
      </div>
    </li>
  );
}
