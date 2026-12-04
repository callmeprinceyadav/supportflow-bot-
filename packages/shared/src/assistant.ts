import { z } from "zod";

export const askQuestionSchema = z.object({
  conversationId: z.uuid().optional(),
  text: z.string().trim().min(2, "Please type a question").max(1000, "Please keep questions under 1000 characters"),
});
export type AskQuestionInput = z.infer<typeof askQuestionSchema>;

/**
 * ANSWER = grounded answer with citations; CLARIFY = a short question back; ABSTAIN = "I can't answer this reliably";
 * PROPOSAL = the assistant proposes an action and waits for the customer's confirmation;
 * ACTION_RESULT = something the BACKEND did (or looked up), described in text the backend wrote;
 * GREETING = a fixed, friendly reply to small talk ("hi", "thanks"): no search and no model call.
 */
export type AssistantKind = "ANSWER" | "CLARIFY" | "ABSTAIN" | "PROPOSAL" | "ACTION_RESULT" | "GREETING";

/** Thumbs up / down on one assistant answer. `null` takes the vote back. */
export const answerFeedbackSchema = z.object({ helpful: z.boolean().nullable() });
export type AnswerFeedbackInput = z.infer<typeof answerFeedbackSchema>;

export interface Citation {
  /** 1-based number shown in the answer as [n] */
  n: number;
  documentId: string;
  title: string;
  page: number | null;
  chunkId: string;
  /** Start of the cited passage, so the customer can see what supports the answer. */
  snippet: string;
}

export type ActionToolName = "create_support_ticket" | "request_human_handoff";
export type ActionStatus = "PENDING" | "CONFIRMED" | "CANCELLED" | "EXPIRED";

/** What the customer sees on the confirmation card. `status` is computed (a PENDING action past its expiry reads EXPIRED). */
export interface ActionView {
  id: string;
  tool: ActionToolName;
  status: ActionStatus;
  expiresAt: string;
  /** create_support_ticket: subject/description/category (editable before confirming). request_human_handoff: reason. */
  args: { subject?: string; description?: string; category?: string; reason?: string };
  result: { ticketId: string; ref: string } | null;
}

/** Fields a customer may change on the confirmation card. Nothing else is accepted from the browser. */
export const confirmActionSchema = z.object({
  subject: z.string().trim().min(3).max(200).optional(),
  description: z.string().trim().min(1).max(2000).optional(),
});
export type ConfirmActionInput = z.infer<typeof confirmActionSchema>;
