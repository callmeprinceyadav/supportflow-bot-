import { Fragment } from "react";
import { parseBlocks } from "@/lib/rich-text";

/**
 * Renders the assistant's answer (parsed by lib/rich-text.ts). Everything becomes React text nodes, never HTML, so text from a
 * document or a model cannot inject markup; anything we don't recognise is simply shown as written.
 */

/** **bold** and [n] markers inside one line. A marker is a button that opens source n. */
function Inline({ text, onCite }: { text: string; onCite?: (n: number) => void }) {
  return (
    <>
      {text.split(/(\*\*[^*]+\*\*|\[\d+\])/g).map((part, i) => {
        if (/^\*\*[^*]+\*\*$/.test(part)) return <strong key={i} className="font-semibold">{part.slice(2, -2)}</strong>;
        const m = /^\[(\d+)\]$/.exec(part);
        if (m) {
          const n = Number(m[1]);
          return (
            <button key={i} type="button" onClick={() => onCite?.(n)} aria-label={`source ${n}`}
              className="mx-0.5 inline-flex h-4 min-w-4 -translate-y-1 items-center justify-center rounded bg-primary/10 px-1 align-baseline text-[10px] font-semibold leading-none text-primary hover:bg-primary/20 focus-visible:outline-2">
              {n}
            </button>
          );
        }
        return <Fragment key={i}>{part}</Fragment>;
      })}
    </>
  );
}

export function RichAnswer({ text, onCite }: { text: string; onCite?: (n: number) => void }) {
  return (
    <div className="space-y-2 leading-relaxed">
      {parseBlocks(text).map((b, i) => {
        switch (b.type) {
          case "label": return <p key={i} className="pt-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground"><Inline text={b.text} onCite={onCite} /></p>;
          case "ul": return <ul key={i} className="list-disc space-y-1 pl-5 marker:text-primary/60">{b.items.map((t, j) => <li key={j}><Inline text={t} onCite={onCite} /></li>)}</ul>;
          case "ol": return <ol key={i} start={b.start} className="list-decimal space-y-1 pl-5 marker:font-semibold marker:text-primary/70">{b.items.map((t, j) => <li key={j}><Inline text={t} onCite={onCite} /></li>)}</ol>;
          default: return <p key={i}>{b.lines.map((t, j) => <Fragment key={j}>{j > 0 && <br />}<Inline text={t} onCite={onCite} /></Fragment>)}</p>;
        }
      })}
    </div>
  );
}
