import type { ToolCall, ToolCallRequest, ToolCallResult } from "./generation.ts";

const REF = /\bSF-[0-9A-F]{8}\b/i;

/**
 * OFFLINE STAND-IN for tool selection (no API key): plain keyword rules over the customer's <message>. It exists so the
 * propose → confirm → execute machinery runs and is demonstrable offline; it is NOT how a real model decides.
 */
export function ruleBasedToolCalls(req: ToolCallRequest): ToolCallResult {
  const message = /<message>([\s\S]*?)<\/message>/.exec(req.user)?.[1]?.trim() ?? "";
  const unescaped = message.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
  const afterAbstain = /found no reliable answer/i.test(req.system);
  const m = unescaped.toLowerCase();
  let call: ToolCall | null = null;
  if (/\b(status|progress|update)\b.*\b(ticket|request|case)\b|\bSF-[0-9A-F]{8}\b/i.test(unescaped)) {
    call = { name: "get_ticket_status", args: REF.test(unescaped) ? { ticket_ref: REF.exec(unescaped)![0].toUpperCase() } : {} };
  } else if (/\b(human|real person|representative|live agent|someone)\b/.test(m) && /\b(talk|speak|want|need|connect|chat)\b/.test(m)) {
    call = { name: "request_human_handoff", args: { reason: unescaped.slice(0, 300) } };
  } else if (/\b(create|open|raise|file|submit|make|log)\b.*\b(ticket|request|case)\b/.test(m) || afterAbstain) {
    call = { name: "create_support_ticket", args: { subject: unescaped.slice(0, 80), description: unescaped.slice(0, 1000) } };
  }
  const text = JSON.stringify(call);
  return { calls: call ? [call] : [], inputTokens: Math.ceil((req.system.length + req.user.length) / 4), outputTokens: Math.ceil(text.length / 4), finishReason: "STOP", blocked: false };
}
