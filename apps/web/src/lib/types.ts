import type { ActionView, AssistantKind, Citation, DocumentSource, DocumentStatus, RoleName, TicketPriority, TicketStatus } from "@supportflow/shared";

export type Role = RoleName;
export interface Person { id: string; name: string; email: string }
export interface Me {
  user: { id: string; email: string; name: string; emailNotifications: boolean };
  activeOrganisationId: string | null;
  role: Role | null;
  memberships: { organisation: { id: string; name: string; slug: string }; role: Role }[];
}
export interface TicketListItem {
  id: string; ref: string; subject: string; status: TicketStatus; priority: TicketPriority; category: string | null;
  createdAt: string; updatedAt: string; customer: Person | null; assignee: Person | null;
}
export interface TicketList { total: number; page: number; pageSize: number; items: TicketListItem[] }
export interface TicketComment { id: string; body: string; isInternal: boolean; createdAt: string; author: { id: string; name: string; role: Role } }
export interface TicketEvent { id: string; type: string; fromValue: string | null; toValue: string | null; createdAt: string; actor: { id: string; name: string } | null }
export interface TicketDetail {
  id: string; ref: string; subject: string; description: string; status: TicketStatus; priority: TicketPriority; category: string | null;
  createdAt: string; updatedAt: string; resolvedAt: string | null; customer: Person | null; assignee: Person | null;
  comments: TicketComment[]; events: TicketEvent[];
  /** Staff only: the AI conversation that led to this ticket (null for customers or tickets not made via the assistant). */
  conversation: { role: "CUSTOMER" | "ASSISTANT" | "SYSTEM"; content: string; createdAt: string }[] | null;
}
export interface Member { userId: string; name: string; email: string; role: Role; joinedAt: string }
export interface Invitation { id: string; email: string; role: Role; expiresAt: string; createdAt: string }
export interface Workload { userId: string; name: string; role: Role; activeTickets: number }
export interface AgentDashboard {
  assignedToMe: Record<TicketStatus, number> & { active: number };
  myActiveByPriority: Record<TicketPriority, number>;
  unassigned: number; openTotal: number;
  recentlyUpdated: { id: string; subject: string; status: TicketStatus; priority: TicketPriority; updatedAt: string; customer: string; assignee: { id: string; name: string } | null }[];
  workload: Workload[];
}
export interface AdminDashboard {
  totals: { total: number; open: number; pending: number; resolved: number };
  byStatus: Record<TicketStatus, number>;
  byPriority: Record<TicketPriority, number>;
  byCategory: { category: string; count: number }[];
  agentWorkload: Workload[];
  customerActivity: { totalCustomers: number; newCustomersLast30Days: number; ticketsLast30Days: number; topCustomers: { name: string; tickets: number }[] };
}

export interface KnowledgeDoc {
  id: string; title: string; originalFilename: string; category: string | null; sourceType: DocumentSource; sourceUrl: string | null; status: DocumentStatus; errorMessage: string | null;
  pageCount: number | null; sizeBytes: number; version: number; embeddingModel: string | null; chunkCount: number;
  uploadedBy: string; createdAt: string; updatedAt: string; processedAt: string | null;
}
export interface KnowledgeList { total: number; page: number; pageSize: number; items: KnowledgeDoc[] }

export interface ChatMessage {
  id: string; role: "CUSTOMER" | "ASSISTANT" | "SYSTEM"; content: string; createdAt: string;
  kind?: AssistantKind; citations?: Citation[]; offerHuman?: boolean;
  /** A confirmation card (PROPOSAL messages). */
  action?: ActionView;
  /** Tickets the BACKEND refers to (status lookups, confirmations). */
  tickets?: { ref: string; ticketId: string; subject: string }[];
  /** Clickable next questions (follow-ups after an answer; the organisation's suggested questions after a greeting). */
  suggestions?: string[];
  /** The customer's own vote on an answer. */
  feedback?: "up" | "down" | null;
}
export interface ConfirmResult { action: ActionView; message: ChatMessage | null }
export interface ConversationSummary { id: string; title: string; updatedAt: string }
export interface SendResult { conversationId: string; userMessage: ChatMessage; assistantMessage: ChatMessage }

export interface NotificationItem {
  id: string; type: "TICKET_ASSIGNED" | "CUSTOMER_REPLY" | "AGENT_REPLY" | "STATUS_CHANGED" | "HUMAN_HANDOFF";
  title: string; body: string | null; data: { ticketId?: string; ref?: string } | null; readAt: string | null; createdAt: string;
}
export interface NotificationList { notifications: NotificationItem[]; unread: number }

export interface AnalyticsOverview {
  range: { days: 7 | 30 | 90; since: string; until: string };
  tickets: {
    created: number; createdPerDay: { date: string; count: number }[]; createdViaAssistant: number; createdDirectly: number; handoffsRequested: number;
    medianFirstResponseMinutes: number | null; firstResponseSample: number; medianResolutionMinutes: number | null; resolutionSample: number;
  };
  assistant: {
    turns: number; questions: number; widgetQuestions: number; byKind: Record<"ANSWER" | "CLARIFY" | "ABSTAIN" | "PROPOSAL" | "ACTION_RESULT" | "GREETING", number>;
    feedback: { helpful: number; notHelpful: number; helpfulRate: number | null };
    rates: { answered: number | null; refused: number | null; clarified: number | null; escalated: number | null };
    turnsPerDay: { date: string; count: number }[]; unansweredReasons: { reason: string; n: number }[];
    proposals: { PENDING: number; CONFIRMED: number; CANCELLED: number; EXPIRED: number; total: number; confirmRate: number | null };
  };
  usage: {
    byModel: { model: string; kind: string; requests: number; tokensIn: number; tokensOut: number; avgLatencyMs: number; p95LatencyMs: number; tokensAreEstimates: boolean; estimatedCostUsd: number | null }[];
    totals: { requests: number; tokensIn: number; tokensOut: number }; pricingConfigured: boolean; estimatedCostUsd: number | null; costNote: string;
  };
}

export interface GapGroup {
  id: string; title: string; count: number; refused: number; notHelpful: number; examples: string[];
  reasons: { reason: string; n: number }[]; firstAsked: string; lastAsked: string; resolvedAt: string | null; previouslyResolvedAt: string | null; ids: string[];
}
export interface GapsReport {
  range: { days: number; since: string }; status: "open" | "resolved";
  totals: { signals: number; groups: number; truncated: boolean }; groups: GapGroup[];
}
export interface GapCheck { kind: AssistantKind; text: string; citations: Citation[]; reason: string | null }
