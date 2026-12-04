import { type ActionView, type AssistantKind, type Citation } from "@supportflow/shared";
import type { TicketLink } from "./status.ts";

/** One shape for an assistant message, used by the send response, the history endpoint and the confirm/cancel responses. */
export interface AssistantMessageDto {
  id: string;
  role: "ASSISTANT";
  content: string;
  createdAt: Date;
  kind: AssistantKind;
  citations: Citation[];
  offerHuman: boolean;
  action?: ActionView;
  tickets?: TicketLink[];
  /** Clickable next questions: follow-ups after an ANSWER, or the organisation's suggested questions after a greeting. */
  suggestions?: string[];
  /** The customer's own vote on an ANSWER (null = not voted). Absent on other kinds. */
  feedback?: "up" | "down" | null;
}

export interface StoredMeta { kind?: AssistantKind; tool?: string; actionId?: string; ticketLinks?: TicketLink[]; suggestions?: string[]; feedback?: "up" | "down" }

export function assistantMessageDto(
  m: { id: string; content: string; createdAt: Date; citations: unknown; meta: unknown },
  extras: { action?: ActionView | undefined } = {},
): AssistantMessageDto {
  const meta = (m.meta ?? {}) as StoredMeta;
  const kind: AssistantKind = meta.kind ?? "ANSWER";
  return {
    id: m.id, role: "ASSISTANT", content: m.content, createdAt: m.createdAt, kind,
    citations: (m.citations as Citation[] | null) ?? [],
    // a clarifying question or a refusal always has an escape hatch to a person; proposals and results do not need one
    offerHuman: kind === "ABSTAIN" || kind === "CLARIFY",
    ...(extras.action ? { action: extras.action } : {}),
    ...(meta.ticketLinks?.length ? { tickets: meta.ticketLinks } : {}),
    ...((kind === "ANSWER" || kind === "GREETING") && meta.suggestions?.length ? { suggestions: meta.suggestions } : {}),
    ...(kind === "ANSWER" ? { feedback: meta.feedback ?? null } : {}),
  };
}

