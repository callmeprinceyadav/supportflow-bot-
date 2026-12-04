import { describe, expect, it } from "vitest";
import { ExtractiveGenerationProvider, GeminiGenerationProvider, ruleBasedToolCalls, ProviderError, createGenerationProvider, type GeminiGenerateClientLike } from "../src/index.ts";
import { ScriptedGenerationProvider } from "../src/testing/index.ts";
import type { ToolCallRequest } from "../src/index.ts";

const req = { system: "SYS", user: "USER", schema: { type: "object" }, maxOutputTokens: 500 };
function stub(res: Awaited<ReturnType<GeminiGenerateClientLike["models"]["generateContent"]>> | Error) {
  const calls: any[] = [];
  const client: GeminiGenerateClientLike = { models: { async generateContent(p) { calls.push(p); if (res instanceof Error) throw res; return res; } } };
  return { client, calls };
}

describe("GeminiGenerationProvider request/response shape (per SDK types + docs)", () => {
  it("sends instructions as systemInstruction, user text as contents, JSON mime + schema, and NO temperature", async () => {
    const { client, calls } = stub({ text: '{"ok":true}', usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 30, thoughtsTokenCount: 10 }, candidates: [{ finishReason: "STOP" }] });
    const p = new GeminiGenerationProvider({ model: "gemini-3.8-flash", client });
    const out = await p.generateJson(req);
    expect(calls[0].model).toBe("gemini-3.8-flash");
    expect(calls[0].contents).toEqual([{ role: "user", parts: [{ text: "USER" }] }]);
    expect(calls[0].config).toMatchObject({ systemInstruction: "SYS", responseMimeType: "application/json", responseJsonSchema: { type: "object" }, maxOutputTokens: 500 });
    expect(calls[0].config).not.toHaveProperty("temperature");
    expect(out).toEqual({ text: '{"ok":true}', inputTokens: 120, outputTokens: 40, finishReason: "STOP", blocked: false }); // thinking tokens count as output
    expect(p.id).toBe("gemini:gemini-3.8-flash");
  });
  it("reports a blocked prompt / safety stop as blocked with empty text", async () => {
    const a = await new GeminiGenerationProvider({ model: "m", client: stub({ promptFeedback: { blockReason: "SAFETY" } }).client }).generateJson(req);
    const b = await new GeminiGenerationProvider({ model: "m", client: stub({ text: "partial", candidates: [{ finishReason: "SAFETY" }] }).client }).generateJson(req);
    expect([a.blocked, a.text, b.blocked, b.text]).toEqual([true, "", true, ""]);
  });
  it("classifies failures: 429/5xx transient, 4xx permanent, timeouts transient", async () => {
    const run = async (e: Error) => (await new GeminiGenerationProvider({ model: "m", client: stub(e).client }).generateJson(req).catch((x) => x)) as ProviderError;
    expect((await run(Object.assign(new Error("x"), { status: 429 }))).transient).toBe(true);
    expect((await run(Object.assign(new Error("x"), { status: 503 }))).transient).toBe(true);
    expect((await run(Object.assign(new Error("x"), { status: 400 }))).transient).toBe(false);
    expect((await run(Object.assign(new Error("x"), { status: 403 }))).transient).toBe(false);
  });
  it("times out with a transient error", async () => {
    const client: GeminiGenerateClientLike = { models: { generateContent: (p) => new Promise((_, rej) => p.config?.abortSignal?.addEventListener("abort", () => rej(new Error("aborted")))) } };
    const e = (await new GeminiGenerationProvider({ model: "m", client, timeoutMs: 30 }).generateJson(req).catch((x) => x)) as ProviderError;
    expect(e).toBeInstanceOf(ProviderError);
    expect(e.transient).toBe(true);
    expect(e.message).toMatch(/in time/);
  });
  it("requires a key without an injected client", () => {
    expect(() => new GeminiGenerationProvider({ model: "m" })).toThrow(/GEMINI_API_KEY/);
  });
});

describe("createGenerationProvider", () => {
  it("fake without a key; gemini with a primary + fallback chain; chain can be disabled; rejects unknown", () => {
    expect(createGenerationProvider({}).isFake).toBe(true);
    expect(createGenerationProvider({ GEMINI_API_KEY: "k" }).provider.id).toBe("gemini:gemini-3.5-flash-lite → gemini:gemini-3.1-flash-lite");
    expect(createGenerationProvider({ GEMINI_API_KEY: "k", GENERATION_FALLBACK_MODELS: "" }).provider.id).toBe("gemini:gemini-3.5-flash-lite");
    expect(createGenerationProvider({ GEMINI_API_KEY: "k", GENERATION_MODEL: "gemini-3.8-flash" }).provider.id).toBe("gemini:gemini-3.8-flash → gemini:gemini-3.1-flash-lite"); // opt-in
    expect(createGenerationProvider({ GEMINI_API_KEY: "k", GENERATION_MODEL: "gemini-3.5-flash-lite", GENERATION_FALLBACK_MODELS: "gemini-3.5-flash-lite, gemini-3.1-flash-lite" }).provider.id).toBe("gemini:gemini-3.5-flash-lite → gemini:gemini-3.1-flash-lite"); // duplicates removed
    expect(() => createGenerationProvider({ GENERATION_PROVIDER: "x" })).toThrow(/Unknown GENERATION_PROVIDER/);
  });
});

describe("ExtractiveGenerationProvider (offline stand-in)", () => {
  const user = (q: string) => `<sources>\n<source id="1" title="Refunds" page="2">Customers may request a full refund within thirty days of purchase. Shipping is free.</source>\n<source id="2" title="Shipping" page="1">Orders are dispatched by courier within two business days.</source>\n</sources>\n<question>${q}</question>`;
  const run = async (q: string) => JSON.parse((await new ExtractiveGenerationProvider().generateJson({ ...req, user: user(q) })).text);
  it("quotes the best-matching sentence and cites its source", async () => {
    expect(await run("Can I request a refund after purchase?")).toMatchObject({ answerable: true, used_sources: [1] });
    expect((await run("When are orders dispatched by courier?")).used_sources).toEqual([2]);
  });
  it("declines when nothing overlaps", async () => {
    expect((await run("What is the capital of France?")).answerable).toBe(false);
  });
});

describe("ScriptedGenerationProvider", () => {
  it("returns steps in order, repeats the last, throws Errors, and records requests", async () => {
    const p = new ScriptedGenerationProvider([{ a: 1 }, new Error("boom"), "raw"]);
    expect((await p.generateJson(req)).text).toBe('{"a":1}');
    await expect(p.generateJson(req)).rejects.toThrow("boom");
    expect((await p.generateJson(req)).text).toBe("raw");
    expect((await p.generateJson(req)).text).toBe("raw");
    expect(p.requests).toHaveLength(4);
  });
});

describe("GeminiGenerationProvider.callTools (native function calling)", () => {
  const tools = [{ name: "create_support_ticket", description: "d", parameters: { type: "object", properties: { subject: { type: "string" } } } }];
  const treq: ToolCallRequest = { system: "SYS", user: "<message>hi</message>", tools, maxOutputTokens: 300 };

  it("declares functions with parametersJsonSchema, mode AUTO, system instruction, and no JSON mime type", async () => {
    const { client, calls } = stub({ functionCalls: [{ name: "create_support_ticket", args: { subject: "x" } }], usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 12 }, candidates: [{ finishReason: "STOP" }] });
    const out = await new GeminiGenerationProvider({ model: "m", client }).callTools(treq);
    expect(calls[0].config.tools).toEqual([{ functionDeclarations: [{ name: "create_support_ticket", description: "d", parametersJsonSchema: tools[0]!.parameters }] }]);
    expect(calls[0].config.toolConfig).toEqual({ functionCallingConfig: { mode: "AUTO" } });
    expect(calls[0].config.systemInstruction).toBe("SYS");
    expect(calls[0].config).not.toHaveProperty("responseMimeType"); // function calling and JSON mode are not mixed
    expect(out).toMatchObject({ calls: [{ name: "create_support_ticket", args: { subject: "x" } }], inputTokens: 80, outputTokens: 12, blocked: false });
  });
  it("mode ANY forces a function call (used with an explicit no-action function)", async () => {
    const { client, calls } = stub({ functionCalls: [{ name: "no_action", args: {} }], candidates: [{ finishReason: "STOP" }] });
    await new GeminiGenerationProvider({ model: "m", client }).callTools({ ...treq, mode: "ANY" });
    expect(calls[0].config.toolConfig).toEqual({ functionCallingConfig: { mode: "ANY" } });
  });
  it("returns NO text at all, even when the model wrote prose alongside (or instead of) a call", async () => {
    const { client } = stub({ text: "I have created ticket SF-12345678 for you!", functionCalls: [{ name: "create_support_ticket", args: {} }], candidates: [{ finishReason: "STOP" }] });
    const out = await new GeminiGenerationProvider({ model: "m", client }).callTools(treq);
    expect(Object.keys(out)).not.toContain("text");
    expect(JSON.stringify(out)).not.toMatch(/created ticket/);
  });
  it("falls back to reading functionCall parts when the accessor is absent; ignores nameless calls; no call = empty list", async () => {
    const parts = stub({ candidates: [{ finishReason: "STOP", content: { parts: [{ functionCall: { name: "get_ticket_status", args: { ticket_ref: "SF-1" } } }, { functionCall: {} }] } }] });
    expect((await new GeminiGenerationProvider({ model: "m", client: parts.client }).callTools(treq)).calls).toEqual([{ name: "get_ticket_status", args: { ticket_ref: "SF-1" } }]);
    const none = stub({ text: "Here is some general advice", candidates: [{ finishReason: "STOP" }] });
    expect((await new GeminiGenerationProvider({ model: "m", client: none.client }).callTools(treq)).calls).toEqual([]);
  });
  it("a blocked response yields no calls; failures are classified like generateJson", async () => {
    const blocked = stub({ promptFeedback: { blockReason: "SAFETY" }, functionCalls: [{ name: "create_support_ticket", args: {} }] });
    expect(await new GeminiGenerationProvider({ model: "m", client: blocked.client }).callTools(treq)).toMatchObject({ calls: [], blocked: true });
    const e = (await new GeminiGenerationProvider({ model: "m", client: stub(Object.assign(new Error("x"), { status: 503 })).client }).callTools(treq).catch((x) => x)) as ProviderError;
    expect([e.transient, e.status]).toEqual([true, 503]);
  });
});

describe("ruleBasedToolCalls (offline stand-in)", () => {
  const call = (message: string, system = "rules") => ruleBasedToolCalls({ system, user: `<message>${message}</message>`, tools: [], maxOutputTokens: 1 }).calls[0] ?? null;
  it("recognises the three intents and otherwise proposes nothing", () => {
    expect(call("Please create a ticket about my invoice")).toMatchObject({ name: "create_support_ticket" });
    expect(call("What is the status of ticket SF-9A1B2C3D?")).toEqual({ name: "get_ticket_status", args: { ticket_ref: "SF-9A1B2C3D" } });
    expect(call("I want to talk to a real person")).toMatchObject({ name: "request_human_handoff" });
    expect(call("How do I reset my password?")).toBeNull();
  });
  it("after a documentation miss, proposes a ticket for a customer problem", () => {
    expect(call("My account shows Free", "…found no reliable answer…")).toMatchObject({ name: "create_support_ticket" });
  });
  it("unescapes the message it was given", () => {
    expect(call("create a ticket for &lt;b&gt;x&lt;/b&gt;")).toMatchObject({ args: { subject: "create a ticket for <b>x</b>" } });
  });
});
