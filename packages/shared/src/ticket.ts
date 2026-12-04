import { z } from "zod";

export const ticketStatusSchema = z.enum(["OPEN", "IN_PROGRESS", "WAITING_FOR_CUSTOMER", "RESOLVED", "CLOSED"]);
export const ticketPrioritySchema = z.enum(["LOW", "MEDIUM", "HIGH", "URGENT"]);
export type TicketStatus = z.infer<typeof ticketStatusSchema>;
export type TicketPriority = z.infer<typeof ticketPrioritySchema>;

/**
 * The status workflow, as data. The API enforces it; the UI reads the same map to
 * show only the buttons that can work. CLOSED is final for agents (admins may reopen).
 */
export const TICKET_TRANSITIONS: Record<TicketStatus, readonly TicketStatus[]> = {
  OPEN: ["IN_PROGRESS", "WAITING_FOR_CUSTOMER", "RESOLVED", "CLOSED"],
  IN_PROGRESS: ["OPEN", "WAITING_FOR_CUSTOMER", "RESOLVED", "CLOSED"],
  WAITING_FOR_CUSTOMER: ["OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED"],
  RESOLVED: ["OPEN", "IN_PROGRESS", "CLOSED"],
  CLOSED: [],
};
export const ADMIN_ONLY_TRANSITIONS: Partial<Record<TicketStatus, readonly TicketStatus[]>> = { CLOSED: ["OPEN"] };

export const FINISHED_STATUSES: readonly TicketStatus[] = ["RESOLVED", "CLOSED"];
export const ACTIVE_STATUSES: readonly TicketStatus[] = ["OPEN", "IN_PROGRESS", "WAITING_FOR_CUSTOMER"];

const categorySchema = z.string().trim().min(1).max(50);

export const createTicketSchema = z.object({
  subject: z.string().trim().min(3).max(200),
  description: z.string().trim().min(1).max(5000),
  category: categorySchema.optional(),
});

export const listTicketsQuerySchema = z.object({
  status: ticketStatusSchema.optional(),
  priority: ticketPrioritySchema.optional(),
  category: categorySchema.optional(),
  assignee: z.union([z.literal("me"), z.literal("unassigned"), z.uuid()]).optional(),
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).max(10000).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
  sort: z.enum(["updated", "created", "priority"]).default("updated"),
});

export const changeStatusSchema = z.object({ status: ticketStatusSchema });
export const assignTicketSchema = z.object({ assigneeId: z.uuid().nullable() });
export const updateTicketSchema = z
  .object({ priority: ticketPrioritySchema.optional(), category: categorySchema.nullable().optional() })
  .refine((v) => v.priority !== undefined || v.category !== undefined, { message: "Nothing to update" });
export const addCommentSchema = z.object({
  body: z.string().trim().min(1).max(5000),
  isInternal: z.boolean().default(false),
});

export type CreateTicketInput = z.infer<typeof createTicketSchema>;
export type ListTicketsQuery = z.infer<typeof listTicketsQuerySchema>;
export type AddCommentInput = z.infer<typeof addCommentSchema>;

/**
 * A short reference customers can read out or paste ("SF-9A1B2C3D"). It uses the LAST 8 hex digits of the ticket id: in a
 * UUIDv7 the first digits are a timestamp (every ticket in the same ~50 days shares them), the last ones are random.
 * A reference is only ever resolved against the asking customer's OWN tickets, so it grants nothing by itself.
 */
export const ticketRef = (id: string): string => `SF-${id.replace(/-/g, "").slice(-8).toUpperCase()}`;
export const TICKET_REF_RE = /^(?:SF-)?([0-9A-F]{8})$/i;
