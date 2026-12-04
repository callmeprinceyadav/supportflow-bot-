import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ScriptedGenerationProvider } from "@supportflow/integrations/testing";
import { detectSmallTalk } from "../src/modules/assistant/small-talk.ts";
import { Client, CORPUS_A, newCustomer, newOrg, seedKnowledge, startTestApp, type TestApp } from "./helpers.ts";

// Phase 10: structured answers with follow-up suggestions, small talk, answer feedback, and the organisation's suggested questions.
const gen = new ScriptedGenerationProvider([]);
let app: TestApp, org: Awaited<ReturnType<typeof newOrg>>, slug: string;
const REFUND_Q = "Can I get a refund after 30 days?";
const reply = (o: Record<string, unknown> = {}) => ({
  answerable: true, used_sources: [1], clarifying_question: "",
  answer: "Yes, within 30 days of purchase [1].\n\n**How to ask**\n1. Open your order [1].\n2. Choose a refund [1].",
  follow_up_questions: ["How long does a refund take?", "Visit http://x.example?", "How long does a refund take?"], ...o,
});
const ask = (c: Client, text: string, conversationId?: string) => c.post("/assistant/messages", { text, ...(conversationId ? { conversationId } : {}) });

beforeAll(async () => {
  app = await startTestApp({ generator: gen, rag: { minScore: 0.25 } });
  org = await newOrg(app, "Acme Support");
  slug = (await org.client.get("/org")).body.slug;
  await seedKnowledge(app, org, CORPUS_A);
});
afterAll(async () => { await app.close(); });
beforeEach(() => gen.reset(reply()));

describe("structured answers", () => {
  it("keep their bullets/steps, return cleaned follow-up suggestions, and the suggestions survive a reload of the conversation", async () => {
    const cust = await newCustomer(app, slug);
    const res = await ask(cust.client, REFUND_Q);
    const a = res.body.assistantMessage;
    expect(a.kind).toBe("ANSWER");
    expect(a.content).toContain("\n1. Open your order [1].\n2. Choose a refund [1].");
    expect(a.suggestions).toEqual(["How long does a refund take?"]); // the link and the duplicate were dropped
    expect(a.feedback).toBeNull();
    const reloaded = (await cust.client.get(`/assistant/conversations/${res.body.conversationId}`)).body.messages[1];
    expect(reloaded.suggestions).toEqual(["How long does a refund take?"]);
    // the prompt asks for structure and suggestions (and no longer for "plain text, no headings")
    const system = gen.requests[0]!.system;
    expect(system).toMatch(/follow_up_questions/);
    expect(system).toMatch(/numbered steps/);
    expect(system).not.toMatch(/Plain text, no headings/);
  });
});

describe("small talk", () => {
  it.each([["hi", "greeting"], ["Hello there!", "greeting"], ["good morning", "greeting"], ["thanks!", "thanks"], ["Thank you so much", "thanks"], ["bye", "goodbye"]])("%j is small talk (%s)", (t, kind) => {
    expect(detectSmallTalk(t)).toBe(kind);
  });
  it.each(["hi, how do refunds work?", "hello can I change my plan", "thanks but what about shipping?", "high priority refund", "byebye policy for cancellations please explain"])("%j is a real question", (t) => {
    expect(detectSmallTalk(t)).toBeNull();
  });

  it("'hi' gets a friendly reply with the organisation's suggested questions, without a search or a model call", async () => {
    expect((await org.client.patch("/org", { starterQuestions: ["How do refunds work?", "How long does delivery take?"] })).status).toBe(200);
    const cust = await newCustomer(app, slug);
    const res = await ask(cust.client, "hi");
    const a = res.body.assistantMessage;
    expect(a).toMatchObject({ kind: "GREETING", offerHuman: false, citations: [], suggestions: ["How do refunds work?", "How long does delivery take?"] });
    expect(a.content).toMatch(/Acme Support's assistant/);
    expect(a).not.toHaveProperty("feedback"); // votes are for answers only
    expect(gen.requests).toHaveLength(0);
    expect(gen.toolRequests).toHaveLength(0);
    expect(await app.ctx.prisma.aiUsageRecord.count({ where: { userId: cust.userId } })).toBe(0);
    // "thanks" gets no suggestions; and a real question afterwards is answered normally in the same conversation
    const thanks = await ask(cust.client, "thanks!", res.body.conversationId);
    expect(thanks.body.assistantMessage).toMatchObject({ kind: "GREETING" });
    expect(thanks.body.assistantMessage.suggestions).toBeUndefined();
    expect((await ask(cust.client, REFUND_Q, res.body.conversationId)).body.assistantMessage.kind).toBe("ANSWER");
  });

  it("greetings are not counted against the answer rate in analytics", async () => {
    const o = await newOrg(app, "Rate Co");
    const s = (await o.client.get("/org")).body.slug;
    await seedKnowledge(app, o, CORPUS_A);
    const c = await newCustomer(app, s);
    await ask(c.client, "hello");
    await ask(c.client, REFUND_Q);
    const a = (await o.client.get("/analytics/overview?days=7")).body.assistant;
    expect(a.byKind.GREETING).toBe(1);
    expect(a.questions).toBe(1);
    expect(a.rates.answered).toBe(1);
  });
});

describe("answer feedback", () => {
  it("the owner can vote, change and withdraw; it is stored and counted; others get 404", async () => {
    const cust = await newCustomer(app, slug);
    const res = await ask(cust.client, REFUND_Q);
    const id = res.body.assistantMessage.id;
    expect((await cust.client.post(`/assistant/messages/${id}/feedback`, { helpful: false })).body).toEqual({ feedback: "down" });
    expect((await cust.client.post(`/assistant/messages/${id}/feedback`, { helpful: true })).body).toEqual({ feedback: "up" });
    const reloaded = (await cust.client.get(`/assistant/conversations/${res.body.conversationId}`)).body.messages[1];
    expect(reloaded.feedback).toBe("up");
    const fb = (await org.client.get("/analytics/overview?days=7")).body.assistant.feedback;
    expect(fb.helpful).toBeGreaterThanOrEqual(1);

    expect((await cust.client.post(`/assistant/messages/${id}/feedback`, { helpful: null })).body).toEqual({ feedback: null });
    expect((await cust.client.post(`/assistant/messages/${id}/feedback`, { helpful: "yes" })).status).toBe(400);
    // another customer of the SAME organisation, and the customer's own (non-assistant) message: not found
    const other = await newCustomer(app, slug);
    expect((await other.client.post(`/assistant/messages/${id}/feedback`, { helpful: true })).status).toBe(404);
    expect((await cust.client.post(`/assistant/messages/${res.body.userMessage.id}/feedback`, { helpful: true })).status).toBe(404);
  });
});

describe("suggested questions (organisation setting)", () => {
  it("only admins set them; they are validated; customers see them on GET /org; the raw settings column is never returned", async () => {
    const cust = await newCustomer(app, slug);
    expect((await cust.client.patch("/org", { starterQuestions: ["Hacked question?"] })).status).toBe(403);
    expect((await org.client.patch("/org", { starterQuestions: Array.from({ length: 7 }, (_, i) => `Question number ${i}?`) })).status).toBe(400);
    expect((await org.client.patch("/org", { starterQuestions: ["hm"] })).status).toBe(400);
    expect((await org.client.patch("/org", {})).status).toBe(400);
    expect((await org.client.patch("/org", { starterQuestions: ["What are your opening hours?"] })).body.starterQuestions).toEqual(["What are your opening hours?"]);
    const seen = (await cust.client.get("/org")).body;
    expect(seen.starterQuestions).toEqual(["What are your opening hours?"]);
    expect(seen).not.toHaveProperty("settings");
    // renaming keeps the questions, and the assistant uses the NEW name right away (its cached name is invalidated)
    await org.client.patch("/org", { name: "Acme Renamed" });
    expect((await cust.client.get("/org")).body.starterQuestions).toEqual(["What are your opening hours?"]);
    expect((await ask(cust.client, "hello")).body.assistantMessage.content).toMatch(/Acme Renamed's assistant/);
    await org.client.patch("/org", { name: "Acme Support" });
  });
});
